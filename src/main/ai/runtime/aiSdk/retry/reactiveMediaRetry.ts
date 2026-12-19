import type { LanguageModelV3DataContent, LanguageModelV3Prompt } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import {
  computeShortSha256,
  formatBudgetOmittedMediaPlaceholder,
  formatRejectedMediaPlaceholder,
  resolveProtectedMessageIndex
} from '@main/ai/messages/outboundMediaBudget'

import { getTerminalModelError } from '../../../utils/retryError'
import { isCloudGenerationConflict } from '../params/features/providerErrorBoundary'

export const MAX_REACTIVE_MEDIA_RETRIES = 2

const MAX_ERROR_LENGTH = 16 * 1024

const PAYLOAD_BUDGET_REJECTION_RE =
  /(?:payload too large|request (?:body|entity|payload)(?: size)? (?:is )?too large|over the \d+ byte limit|entity too large)/i

const IMAGE_SIZE_LIMIT_RE_SOURCE =
  '(?:(?:is |was )?too large|exceeds [^\\n]{0,120}\\d *(?:[kmg]i?b|bytes?)\\b|(?:is )?over the \\d+[- ]byte limit)'

const IMAGE_BUDGET_REJECTION_RE = new RegExp(
  `(?:too many images|at most \\d+ image|maximum (?:of )?\\d+ images|max(?:imum)? image count|exceeds? .* images|\\b(?:total|combined|aggregate|cumulative|overall) images?(?: (?:size|file))? (?:exceeds|${IMAGE_SIZE_LIMIT_RE_SOURCE}))`,
  'i'
)

const IMAGE_SIZE_REJECTION_RE = new RegExp(`\\bimage(?: (?:size|file))? ${IMAGE_SIZE_LIMIT_RE_SOURCE}`, 'i')

const BAD_IMAGE_REJECTION_RE =
  /(?:could not process image|invalid image|corrupt(?:ed)? image|unsupported image|unable to decode image|image dimensions? .* (?:invalid|exceed|too large)|aspect ratio)/i

type MediaRejectionKind = 'payload-budget' | 'image-budget' | 'image-size' | 'bad-image'

function classifyMediaRejection(error: unknown): MediaRejectionKind | undefined {
  if (isCloudGenerationConflict(error)) return undefined
  if (!APICallError.isInstance(error)) return undefined
  if (error.statusCode === 413) return 'payload-budget'
  if (error.statusCode !== 400) return undefined

  const haystack = `${error.message}\n${(error.responseBody ?? '').slice(0, MAX_ERROR_LENGTH)}`
  if (IMAGE_BUDGET_REJECTION_RE.test(haystack)) return 'image-budget'
  if (IMAGE_SIZE_REJECTION_RE.test(haystack)) return 'image-size'
  if (PAYLOAD_BUDGET_REJECTION_RE.test(haystack)) return 'payload-budget'
  if (BAD_IMAGE_REJECTION_RE.test(haystack)) return 'bad-image'
  return undefined
}

function modalityOf(mediaType: string): 'image' | 'pdf' | 'video' | 'audio' | 'media' {
  if (mediaType.startsWith('image/')) return 'image'
  if (mediaType === 'application/pdf') return 'pdf'
  if (mediaType.startsWith('video/')) return 'video'
  if (mediaType.startsWith('audio/')) return 'audio'
  return 'media'
}

function isInlineDataContent(data: LanguageModelV3DataContent): boolean {
  if (data instanceof URL) return false
  if (typeof data === 'string') return !/^https?:\/\//i.test(data)
  return true
}

function inlineDataSize(data: LanguageModelV3DataContent, kind: MediaRejectionKind): number {
  // Decode base64 so padding and permitted whitespace cannot skew per-image size comparisons.
  if (typeof data === 'string') return kind === 'image-size' ? Buffer.from(data, 'base64').byteLength : data.length
  if (data instanceof Uint8Array) return data.byteLength
  return 0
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
  sizeBytes: number
}

function collectPromptMediaLocations(prompt: LanguageModelV3Prompt, kind: MediaRejectionKind): MediaLocation[] {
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
          sizeBytes: inlineDataSize(part.data, kind)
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
            sizeBytes: inlineDataSize(item.data, kind)
          })
        })
      })
    }
  })

  return locations
}

function rewritePromptWithPlaceholders(
  prompt: LanguageModelV3Prompt,
  replacements: ReadonlyMap<string, string>
): LanguageModelV3Prompt {
  return prompt.map((message, messageIndex) => {
    if (message.role === 'user') {
      let changed = false
      const content = message.content.map((part, partIndex) => {
        const text = replacements.get(`u:${messageIndex}:${partIndex}`)
        if (text === undefined) return part
        changed = true
        return { type: 'text' as const, text }
      })
      return changed ? { ...message, content } : message
    }

    if (message.role === 'tool') {
      let msgChanged = false
      const content = message.content.map((part, partIndex) => {
        if (part.type !== 'tool-result' || part.output.type !== 'content') return part
        let valueChanged = false
        const value = part.output.value.map((item, valueIndex) => {
          const text = replacements.get(`t:${messageIndex}:${partIndex}:${valueIndex}`)
          if (text === undefined) return item
          valueChanged = true
          return { type: 'text' as const, text }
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

  return ({ current, attempts }) => {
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

    const locations = collectPromptMediaLocations(current.options.prompt, rejectionKind)
    const candidates =
      rejectionKind === 'payload-budget' ? locations : locations.filter((loc) => loc.mediaType.startsWith('image/'))
    if (candidates.length === 0) return

    const replacements = new Map<string, string>()

    if (rejectionKind === 'payload-budget' || rejectionKind === 'image-budget') {
      const protectedIndex = resolveProtectedMessageIndex(current.options.prompt)
      const historical = candidates.filter((loc) => loc.messageIndex < protectedIndex)
      if (historical.length > 0) {
        const removeCount = Math.max(1, Math.ceil(historical.length / 2))
        for (const loc of historical.slice(0, removeCount)) {
          replacements.set(
            loc.id,
            formatBudgetOmittedMediaPlaceholder({
              name: loc.filename,
              mimeType: loc.mediaType,
              sha256: loc.sha256
            })
          )
        }
      } else {
        const largest = [...candidates].sort((a, b) => b.sizeBytes - a.sizeBytes)[0]
        replacements.set(
          largest.id,
          formatRejectedMediaPlaceholder({
            modality: modalityOf(largest.mediaType),
            reason:
              rejectionKind === 'image-budget' ? 'exceeds provider image limit' : 'exceeds provider payload limit',
            name: largest.filename,
            mimeType: largest.mediaType,
            sha256: largest.sha256
          })
        )
      }
    } else {
      const target =
        rejectionKind === 'image-size'
          ? candidates.reduce((largest, loc) => (loc.sizeBytes >= largest.sizeBytes ? loc : largest))
          : candidates.at(-1)!
      replacements.set(
        target.id,
        formatRejectedMediaPlaceholder({
          modality: modalityOf(target.mediaType),
          reason:
            rejectionKind === 'image-size'
              ? 'exceeds provider image size limit'
              : 'rejected by provider media validation',
          name: target.filename,
          mimeType: target.mediaType,
          sha256: target.sha256
        })
      )
    }

    if (replacements.size === 0) return

    return {
      model: current.model,
      options: {
        ...current.options,
        prompt: rewritePromptWithPlaceholders(current.options.prompt, replacements)
      },
      maxAttempts: retryCap + 1
    }
  }
}
