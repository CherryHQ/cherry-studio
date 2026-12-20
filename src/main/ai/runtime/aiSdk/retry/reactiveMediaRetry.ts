import type { LanguageModelV3DataContent, LanguageModelV3Prompt } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'
import { isPlainObject } from 'es-toolkit'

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

const IMAGE_BUDGET_REJECTION_RE =
  /(?:too many images|at most \d+ image|maximum (?:of )?\d+ images|max(?:imum)? image count|exceeds? .* images|image (?:size|file) (?:is )?too large|image exceeds .* (?:mb|mib|kb|bytes))/i

const BAD_IMAGE_REJECTION_RE =
  /(?:could not process image|invalid image(?!\s+url\b)|corrupt(?:ed)? image|unsupported image(?!\s+url\b)|unable to decode image|image dimensions? .* (?:invalid|exceed|too large)|aspect ratio)/i

const BAD_IMAGE_ERROR_CODES = new Set([
  'invalid_image_format',
  'invalid_image',
  'invalid_image_mode',
  'image_parse_error',
  'unsupported_image',
  'unsupported_image_format',
  'unsupported_image_type',
  'unsupported_image_media_type',
  'unsupported_image_mime_type'
])
const GENERIC_MEDIA_FORMAT_ERROR_CODES = new Set([
  'unsupported_media_type',
  'unsupported_mime_type',
  'invalid_mime_type',
  'invalid_media_type',
  'unsupported_file_type',
  'unsupported_file_format',
  'invalid_file_format',
  'invalid_file_type'
])
const IMAGE_PARAM_RE = /(?:^|[.[/])(?:image_url|input_image|image_data|image)(?:[\]./]|$)/i
const GENERIC_MEDIA_FORMAT_RE =
  /\b(?:(?:unsupported|invalid|unrecognized)\s+(?:mime|media|file|image)\s+(?:type|format)|mime\s+type\s+(?:is\s+)?(?:not\s+supported|unsupported|invalid))\b/i
const NON_FORMAT_IMAGE_URL_CODES = new Set([
  'invalid_image_url',
  'invalid_url',
  'url_invalid',
  'image_url_invalid',
  'invalid_url_scheme',
  'unsupported_url_scheme'
])
const NON_FORMAT_URL_ERROR_RE = new RegExp(
  [
    /\b(?:invalid|malformed|unsupported|unrecognized)\s+(?:image\s+)?url(?:\s+(?:syntax|format|scheme|protocol|host))?\b/,
    /\burl\s+(?:has\s+an?\s+|is\s+in\s+an?\s+)(?:invalid|malformed|unsupported|unrecognized)\s+(?:syntax|format|scheme|protocol|host)\b/,
    /\burl(?:\s+(?:syntax|format|scheme|protocol|host))?\s+is\s+(?:not\s+supported|invalid|malformed|unsupported|unrecognized)\b/,
    /\b(?:invalid|malformed|unsupported|unrecognized)\s+(?:url\s+)?(?:scheme|protocol|host)\b/,
    /\b(?:failed|unable|could\s+not|cannot|can't)\s+(?:to\s+)?(?:download|fetch|retrieve|access|reach|resolve)\b[^.\n]{0,60}\burl\b/
  ]
    .map((pattern) => pattern.source)
    .join('|'),
  'i'
)

const MAX_STRUCTURED_ERROR_DEPTH = 4
const ERROR_WRAPPER_KEYS = ['error', 'errors', 'detail', 'details', 'data', 'metadata', 'raw', 'cause']

function parseJsonWithinLimit(value: string): unknown {
  if (value.length > MAX_ERROR_LENGTH || !/^\s*[{[]/.test(value)) return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function extractRecordMessage(record: Record<string, unknown>) {
  return typeof record.message === 'string' ? record.message.trim() || undefined : undefined
}

function extractPlainErrorTexts(record: Record<string, unknown>) {
  return [record.message, record.detail, record.reason, record.error].filter(
    (value): value is string => typeof value === 'string' && !!value.trim() && !parseJsonWithinLimit(value)
  )
}

function collectStructuredErrorRecords(error: APICallError) {
  const records: { record: Record<string, unknown>; messages: string[] }[] = []
  const seen = new Set<object>()
  let hasArray = false

  function visit(value: unknown, depth: number, ancestorMessages: string[] = []) {
    if (depth > MAX_STRUCTURED_ERROR_DEPTH) return
    const node = typeof value === 'string' ? parseJsonWithinLimit(value) : value
    if (!node || typeof node !== 'object' || seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      hasArray = true
      for (const item of node.slice(0, 8)) visit(item, depth + 1, ancestorMessages)
    } else if (isPlainObject(node)) {
      const messages = [...ancestorMessages, ...extractPlainErrorTexts(node)]
      records.push({ record: node, messages })
      for (const key of ERROR_WRAPPER_KEYS) visit(node[key], depth + 1, messages)
    }
  }

  // Gateways may wrap the original JSON in metadata.raw or bypass the SDK's error schema.
  visit(error.data, 0)
  visit(error.responseBody, 0)
  return { records, hasArray }
}

function extractParamPath(record: Record<string, unknown>) {
  const param = record.param ?? record.parameter ?? record.field
  if (Array.isArray(param) && param.every((part) => typeof part === 'string' || typeof part === 'number')) {
    return param.join('.')
  }
  return typeof param === 'string' ? param.replace(/\[(\d+)\]/g, '.$1') : undefined
}

function isStructuredBadImageRejection(error: APICallError): boolean {
  const { records, hasArray } = collectStructuredErrorRecords(error)
  const paths = records.map(({ record }) => extractParamPath(record))
  // SDK data and the raw body may describe the same parameter, but the SDK message can belong to another error.
  const canFallbackToErrorMessage =
    !hasArray &&
    !records.some(({ record }) => extractRecordMessage(record)) &&
    new Set(paths.filter(Boolean)).size === 1

  return records.some(({ record, messages }, index) => {
    const codes = [record.code, record.type].flatMap((v) => (typeof v === 'string' ? [v.trim().toLowerCase()] : []))
    if (codes.some((code) => NON_FORMAT_IMAGE_URL_CODES.has(code))) return false
    // A gateway may put the URL failure on a wrapper and only the MIME code on its child.
    const urlGuardTexts = messages.length ? messages : [error.message]
    if (urlGuardTexts.some((text) => NON_FORMAT_URL_ERROR_RE.test(text))) return false
    if (codes.some((code) => BAD_IMAGE_ERROR_CODES.has(code))) return true

    const path = paths[index]
    if (!path || !IMAGE_PARAM_RE.test(path)) return false
    if (codes.some((code) => GENERIC_MEDIA_FORMAT_ERROR_CODES.has(code))) return true

    const message = extractRecordMessage(record) ?? (canFallbackToErrorMessage ? error.message : undefined)
    return !!message && GENERIC_MEDIA_FORMAT_RE.test(message)
  })
}

type MediaRejectionKind = 'payload-budget' | 'image-budget' | 'bad-image'

function classifyMediaRejection(error: unknown): MediaRejectionKind | undefined {
  if (isCloudGenerationConflict(error)) return undefined
  if (!APICallError.isInstance(error)) return undefined
  if (error.statusCode === 413) return 'payload-budget'
  if (error.statusCode !== 400) return undefined

  const haystack = `${error.message}\n${(error.responseBody ?? '').slice(0, MAX_ERROR_LENGTH)}`
  if (IMAGE_BUDGET_REJECTION_RE.test(haystack)) return 'image-budget'
  if (PAYLOAD_BUDGET_REJECTION_RE.test(haystack)) return 'payload-budget'
  if (BAD_IMAGE_REJECTION_RE.test(haystack) && !NON_FORMAT_URL_ERROR_RE.test(haystack)) return 'bad-image'
  if (isStructuredBadImageRejection(error)) return 'bad-image'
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

    const locations = collectPromptMediaLocations(current.options.prompt)
    const candidates =
      rejectionKind === 'payload-budget' ? locations : locations.filter((loc) => loc.mediaType.startsWith('image/'))
    if (candidates.length === 0) return

    const protectedIndex = resolveProtectedMessageIndex(current.options.prompt)
    const replacements = new Map<string, string>()

    if (rejectionKind === 'payload-budget' || rejectionKind === 'image-budget') {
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
