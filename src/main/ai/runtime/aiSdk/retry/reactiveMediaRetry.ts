import type { LanguageModelV3DataContent, LanguageModelV3Prompt } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import {
  computeShortSha256,
  formatBudgetOmittedMediaPlaceholder,
  formatRejectedMediaPlaceholder,
  resolveProtectedMessageIndex
} from '@main/ai/messages/outboundMediaBudget'
import { isEncodedMediaBudgetError } from '@shared/utils/errorCategory'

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

type MediaRejectionKind = 'encoded-media-budget' | 'payload-budget' | 'image-budget' | 'bad-image'

function classifyMediaRejection(error: unknown): MediaRejectionKind | undefined {
  if (isCloudGenerationConflict(error)) return undefined
  if (!APICallError.isInstance(error)) return undefined
  if (error.statusCode === 413) return 'payload-budget'
  if (error.statusCode !== 400) return undefined

  const haystack = `${error.message}\n${(error.responseBody ?? '').slice(0, MAX_ERROR_LENGTH)}`
  if (isEncodedMediaBudgetError(haystack)) return 'encoded-media-budget'
  if (IMAGE_BUDGET_REJECTION_RE.test(haystack)) return 'image-budget'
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

function inlineDataSize(data: LanguageModelV3DataContent): number {
  if (typeof data === 'string') return data.length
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
  wireBytes: number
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
          wireBytes: inlineDataSize(part.data)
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
            wireBytes: inlineDataSize(item.data)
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

function resolveEffectiveProtectedIndex(prompt: LanguageModelV3Prompt, hasSyntheticContinuation = false): number {
  const last = prompt.at(-1)
  // An empty assistant can disappear during conversion, merging the continuation into the real user turn.
  const hasStandaloneSyntheticTail =
    hasSyntheticContinuation &&
    last?.role === 'user' &&
    prompt.at(-2)?.role === 'assistant' &&
    last.content.length === 1 &&
    last.content[0].type === 'text'
  return resolveProtectedMessageIndex(hasStandaloneSyntheticTail ? prompt.slice(0, -1) : prompt)
}

export function reactiveMediaRetry(
  maxRetries: number,
  options?: { hasSyntheticContinuation?: boolean }
): Retryable<LanguageModel> {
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

    const locations = collectPromptMediaLocations(current.options.prompt)
    const candidates =
      rejectionKind === 'payload-budget' || rejectionKind === 'encoded-media-budget'
        ? locations
        : locations.filter((loc) => loc.mediaType.startsWith('image/'))
    if (candidates.length === 0) return

    const protectedIndex = resolveEffectiveProtectedIndex(current.options.prompt, options?.hasSyntheticContinuation)
    const replacements = new Map<string, string>()

    if (rejectionKind !== 'bad-image') {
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
        // Surface the gateway rejection instead of silently removing a current attachment.
        if (rejectionKind === 'encoded-media-budget') return
        const largest = [...candidates].sort((a, b) => b.wireBytes - a.wireBytes)[0]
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
      const newest = candidates.at(-1)!
      replacements.set(
        newest.id,
        formatRejectedMediaPlaceholder({
          modality: modalityOf(newest.mediaType),
          reason: 'rejected by provider media validation',
          name: newest.filename,
          mimeType: newest.mediaType,
          sha256: newest.sha256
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
