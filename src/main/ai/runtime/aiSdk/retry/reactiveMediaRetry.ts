import type { LanguageModelV3DataContent, LanguageModelV3Prompt } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import {
  computeShortSha256,
  formatBudgetOmittedMediaPlaceholder,
  formatRejectedMediaPlaceholder,
  createProtectedMessageMatcher
} from '@main/ai/messages/outboundMediaBudget'
import { type CompatibleImage, reencodeImageToCompatibleFormat } from '@main/utils/image'
import { parseDataUrl } from '@shared/utils/dataUrl'

import { getTerminalModelError } from '../../../utils/retryError'
import { isCloudGenerationConflict } from '../params/features/providerErrorBoundary'

export const MAX_REACTIVE_MEDIA_RETRIES = 2

const MAX_ERROR_LENGTH = 16 * 1024

const PAYLOAD_BUDGET_REJECTION_RE =
  /(?:payload too large|request (?:body|entity|payload)(?: size)? (?:is )?too large|over the \d+ byte limit|entity too large)/i

const IMAGE_BUDGET_REJECTION_RE =
  /(?:too many images|at most \d+ image|maximum (?:of )?\d+ images|max(?:imum)? image count|exceeds? .* images|image (?:size|file) (?:is )?too large|image exceeds .* (?:mb|mib|kb|bytes))/i

const BAD_IMAGE_REJECTION_RE =
  /(?:could not process image|invalid image|corrupt(?:ed)? image|unsupported image|unable to decode image|image dimensions? .* (?:invalid|exceed|too large)|aspect ratio)/i

type MediaRejectionKind = 'payload-budget' | 'image-budget' | 'bad-image'

function classifyMediaRejection(error: unknown): MediaRejectionKind | undefined {
  if (isCloudGenerationConflict(error)) return undefined
  if (!APICallError.isInstance(error)) return undefined
  if (error.statusCode === 413) return 'payload-budget'
  if (error.statusCode !== 400) return undefined

  const haystack = `${error.message}\n${(error.responseBody ?? '').slice(0, MAX_ERROR_LENGTH)}`
  if (IMAGE_BUDGET_REJECTION_RE.test(haystack)) return 'image-budget'
  if (PAYLOAD_BUDGET_REJECTION_RE.test(haystack)) return 'payload-budget'
  if (BAD_IMAGE_REJECTION_RE.test(haystack)) return 'bad-image'
  return undefined
}

function isInlineDataContent(data: LanguageModelV3DataContent): boolean {
  if (data instanceof URL) return false
  if (typeof data === 'string') return !/^https?:\/\//i.test(data)
  return true
}

function digestData(data: LanguageModelV3DataContent): string {
  if (typeof data === 'string' || data instanceof Uint8Array) return computeShortSha256(data)
  return computeShortSha256(String(data))
}

interface MediaLocation {
  id: string
  messageIndex: number
  mediaType: string
  filename?: string
  sha256: string
  data: LanguageModelV3DataContent
}

function collectPromptMediaLocations(prompt: LanguageModelV3Prompt): MediaLocation[] {
  const locations: MediaLocation[] = []

  prompt.forEach((message, messageIndex) => {
    if (message.role === 'user') {
      message.content.forEach((part, partIndex) => {
        if (part.type !== 'file' || !isInlineDataContent(part.data)) return
        locations.push({
          id: `u:${messageIndex}:${partIndex}`,
          messageIndex,
          mediaType: part.mediaType,
          filename: part.filename,
          sha256: digestData(part.data),
          data: part.data
        })
      })
    } else if (message.role === 'tool') {
      message.content.forEach((part, partIndex) => {
        if (part.type !== 'tool-result' || part.output.type !== 'content') return
        part.output.value.forEach((item, valueIndex) => {
          if (item.type !== 'image-data' && item.type !== 'file-data') return
          if (!isInlineDataContent(item.data)) return
          locations.push({
            id: `t:${messageIndex}:${partIndex}:${valueIndex}`,
            messageIndex,
            mediaType: item.mediaType,
            filename: item.type === 'file-data' ? item.filename : undefined,
            sha256: digestData(item.data),
            data: item.data
          })
        })
      })
    }
  })

  return locations
}

async function repairImage({ data, mediaType }: MediaLocation): Promise<CompatibleImage | null | undefined> {
  if (mediaType === 'image/jpeg' || mediaType === 'image/png' || data instanceof URL) return
  const parsed = typeof data === 'string' ? parseDataUrl(data) : null
  if (parsed && !parsed.isBase64) return
  const bytes = typeof data === 'string' ? Buffer.from(parsed?.data ?? data, 'base64') : data
  return reencodeImageToCompatibleFormat(bytes).catch(() => null)
}

function encodeReplacement(original: string, image: CompatibleImage): string {
  const base64 = image.data.toString('base64')
  return parseDataUrl(original) ? `data:${image.mimeType};base64,${base64}` : base64
}

function rewritePrompt(
  prompt: LanguageModelV3Prompt,
  replacements: ReadonlyMap<string, string | CompatibleImage>
): LanguageModelV3Prompt {
  return prompt.map((message, messageIndex) => {
    if (message.role === 'user') {
      let changed = false
      const content = message.content.map((part, partIndex) => {
        const replacement = replacements.get(`u:${messageIndex}:${partIndex}`)
        if (replacement === undefined || part.type !== 'file') return part
        changed = true
        if (typeof replacement !== 'string')
          return {
            ...part,
            mediaType: replacement.mimeType,
            data: typeof part.data === 'string' ? encodeReplacement(part.data, replacement) : replacement.data
          }
        return { type: 'text' as const, text: replacement }
      })
      return changed ? { ...message, content } : message
    }

    if (message.role === 'tool') {
      let msgChanged = false
      const content = message.content.map((part, partIndex) => {
        if (part.type !== 'tool-result' || part.output.type !== 'content') return part
        let valueChanged = false
        const value = part.output.value.map((item, valueIndex) => {
          const replacement = replacements.get(`t:${messageIndex}:${partIndex}:${valueIndex}`)
          if (replacement === undefined || (item.type !== 'image-data' && item.type !== 'file-data')) return item
          valueChanged = true
          if (typeof replacement !== 'string')
            return { ...item, mediaType: replacement.mimeType, data: encodeReplacement(item.data, replacement) }
          return { type: 'text' as const, text: replacement }
        })
        if (!valueChanged) return part
        msgChanged = true
        return { ...part, output: { ...part.output, value } }
      })
      return msgChanged ? { ...message, content } : message
    }

    return message
  })
}

export function reactiveMediaRetry(maxRetries: number): Retryable<LanguageModel> {
  const retryCap = Math.min(maxRetries, MAX_REACTIVE_MEDIA_RETRIES)

  return async ({ current, attempts }) => {
    if (retryCap <= 0 || !isErrorAttempt(current) || current.options.abortSignal?.aborted) return

    const terminalError = getTerminalModelError(current.error)
    const rejectionKind = classifyMediaRejection(terminalError)
    if (!rejectionKind) return

    const priorReactiveAttempts = attempts.filter(
      (attempt) =>
        attempt !== current &&
        attempt.model === current.model &&
        isErrorAttempt(attempt) &&
        classifyMediaRejection(getTerminalModelError(attempt.error)) !== undefined
    ).length
    if (priorReactiveAttempts >= retryCap) return

    const locations = collectPromptMediaLocations(current.options.prompt)
    const candidates =
      rejectionKind === 'payload-budget' ? locations : locations.filter((loc) => loc.mediaType.startsWith('image/'))
    if (candidates.length === 0) return

    const isProtectedMessage = createProtectedMessageMatcher(current.options.prompt)
    const historical = candidates.filter((loc) => !isProtectedMessage(loc.messageIndex))
    const replacements = new Map<string, string | CompatibleImage>()

    if (rejectionKind === 'bad-image') {
      for (const loc of candidates) {
        if (current.options.abortSignal?.aborted) return
        const image = await repairImage(loc)
        if (image) replacements.set(loc.id, image)
      }
      const newest = historical.at(-1)
      if (!replacements.size && newest) {
        replacements.set(
          newest.id,
          formatRejectedMediaPlaceholder({
            modality: 'image',
            reason: 'rejected by provider media validation',
            name: newest.filename,
            mimeType: newest.mediaType,
            sha256: newest.sha256
          })
        )
      }
    } else {
      for (const loc of historical.slice(0, Math.ceil(historical.length / 2))) {
        replacements.set(
          loc.id,
          formatBudgetOmittedMediaPlaceholder({
            name: loc.filename,
            mimeType: loc.mediaType,
            sha256: loc.sha256
          })
        )
      }
    }

    if (replacements.size === 0 || current.options.abortSignal?.aborted) return

    return {
      model: current.model,
      options: {
        ...current.options,
        prompt: rewritePrompt(current.options.prompt, replacements)
      },
      maxAttempts: retryCap + 1
    }
  }
}
