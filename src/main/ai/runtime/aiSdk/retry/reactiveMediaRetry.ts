import { createHash } from 'node:crypto'

import type { LanguageModelV3DataContent, LanguageModelV3Prompt } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'
import { isPlainObject } from 'es-toolkit'

import {
  computeShortSha256,
  formatBudgetOmittedMediaPlaceholder,
  formatRejectedMediaPlaceholder,
  PRESERVE_IMAGE_GEOMETRY_OPTION,
  resolveProtectedMessageIndex
} from '@main/ai/messages/outboundMediaBudget'
import { fitImageToWireBudget } from '@main/utils/image'
import { parseDataUrl } from '@shared/utils/dataUrl'
import { isQuickFrameLimitMessage } from '@shared/utils/errorCategory'

import { getTerminalModelError } from '../../../utils/retryError'
import { getCompressedUserImageHashAliases } from '../params/features/cherryInImageCompression'
import { isCloudGenerationConflict } from '../params/features/providerErrorBoundary'

export const MAX_REACTIVE_MEDIA_RETRIES = 2

const MAX_ERROR_LENGTH = 16 * 1024

const PAYLOAD_BUDGET_REJECTION_RE =
  /(?:payload too large|request (?:body|entity|payload)(?: size)? (?:is )?too large|over the \d+ byte limit|entity too large)/i

const IMAGE_BUDGET_REJECTION_RE =
  /(?:too many images|at most \d+ image|maximum (?:of )?\d+ images|max(?:imum)? image count|exceeds? .* images|image (?:size|file) (?:is )?too large|image exceeds .* (?:mb|mib|kb|bytes))/i

const BAD_IMAGE_REJECTION_RE =
  /(?:could not process image|invalid image|corrupt(?:ed)? image|unsupported image|unable to decode image|image dimensions? .* (?:invalid|exceed|too large)|aspect ratio)/i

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
const INDEXED_PARAM_RE = /(?:^|[.[/])-?\d+(?:[.\]/]|$)/
const IMAGE_PARAM_RE = /(?:^|[.[/])(?:image_url|input_image|image_data|image)(?:[\]./]|$)/i
const GENERIC_MEDIA_FORMAT_RE =
  /\b(?:(?:unsupported|invalid|unrecognized)\s+(?:mime|media|file|image)\s+(?:type|format)|mime\s+type\s+(?:is\s+)?(?:not\s+supported|unsupported|invalid))\b/i
const NON_FORMAT_IMAGE_URL_CODES = new Set(['invalid_image_url', 'invalid_url', 'url_invalid', 'image_url_invalid'])
const URL_SYNTAX_ERROR_RE =
  /\b(?:invalid|malformed|unsupported|unrecognized)\s+(?:image\s+)?url(?:\s+(?:syntax|format|scheme|host))?\b|\burl\s+(?:has\s+an?\s+|is\s+in\s+an?\s+|is\s+)?(?:invalid|malformed|unsupported)(?:\s+(?:syntax|format))?\b/i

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

function collectStructuredErrorRecords(error: APICallError) {
  const records: Record<string, unknown>[] = []
  const seen = new Set<object>()
  let hasArray = false

  function visit(value: unknown, depth: number) {
    if (depth > MAX_STRUCTURED_ERROR_DEPTH) return
    const node = typeof value === 'string' ? parseJsonWithinLimit(value) : value
    if (!node || typeof node !== 'object' || seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      hasArray = true
      for (const item of node.slice(0, 8)) visit(item, depth + 1)
    } else if (isPlainObject(node)) {
      records.push(node)
      for (const key of ERROR_WRAPPER_KEYS) visit(node[key], depth + 1)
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

type MediaRejection =
  | { kind: 'quick-frame'; error: Error }
  | { kind: 'image-budget' }
  | { kind: 'payload-budget' }
  | { kind: 'bad-image'; paths: Set<string>; body: unknown; wireHashAliases?: ReadonlyMap<string, string> }

function classifyMediaRejection(error: unknown): MediaRejection | undefined {
  if (isCloudGenerationConflict(error)) return
  if (
    error instanceof Error &&
    isQuickFrameLimitMessage(error.message) &&
    (!APICallError.isInstance(error) ||
      error.statusCode === undefined ||
      error.statusCode === 400 ||
      error.statusCode === 413)
  ) {
    return { kind: 'quick-frame', error }
  }
  if (!APICallError.isInstance(error)) return
  if (error.statusCode === 413) return { kind: 'payload-budget' }
  if (error.statusCode !== 400) return

  const haystack = `${error.message}\n${(error.responseBody ?? '').slice(0, MAX_ERROR_LENGTH)}`
  if (IMAGE_BUDGET_REJECTION_RE.test(haystack)) return { kind: 'image-budget' }
  if (PAYLOAD_BUDGET_REJECTION_RE.test(haystack)) return { kind: 'payload-budget' }

  const { records, hasArray } = collectStructuredErrorRecords(error)
  const paths = records.map(extractParamPath)
  const singleParam = !hasArray && new Set(paths.filter(Boolean)).size === 1
  const canFallbackToErrorMessage =
    singleParam && !records.some((record) => typeof record.message === 'string' && record.message.trim())

  const targets = new Set<string>()
  let badImage = BAD_IMAGE_REJECTION_RE.test(haystack)
  records.forEach((record, index) => {
    const codes = [record.code, record.type].flatMap((v) => (typeof v === 'string' ? [v.trim().toLowerCase()] : []))
    const path = paths[index]
    const message = typeof record.message === 'string' ? record.message : canFallbackToErrorMessage ? error.message : ''
    const imageCode = codes.some((code) => BAD_IMAGE_ERROR_CODES.has(code))
    if (!imageCode) {
      if (!path || codes.some((code) => NON_FORMAT_IMAGE_URL_CODES.has(code)) || URL_SYNTAX_ERROR_RE.test(message))
        return
      const format =
        IMAGE_PARAM_RE.test(path) &&
        (codes.some((code) => GENERIC_MEDIA_FORMAT_ERROR_CODES.has(code)) || GENERIC_MEDIA_FORMAT_RE.test(message))
      // Only borrow the SDK's top-level image message when there are no competing error records.
      const imageMessage =
        BAD_IMAGE_REJECTION_RE.test(message) || (singleParam && BAD_IMAGE_REJECTION_RE.test(error.message))
      if (!format && !imageMessage) return
    }
    badImage = true
    if (path && INDEXED_PARAM_RE.test(path)) targets.add(path.replaceAll('/', '.').replace(/^\./, ''))
  })
  // A competing or unrecognized indexed error must never enable the unindexed fallback.
  if (!badImage || (!targets.size && paths.some((path) => path && INDEXED_PARAM_RE.test(path)))) return undefined
  return {
    kind: 'bad-image',
    paths: targets,
    body: error.requestBodyValues,
    wireHashAliases: getCompressedUserImageHashAliases(error)
  }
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
  data: LanguageModelV3DataContent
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
          data: part.data,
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
            data: item.data,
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

function contentHash(data: unknown) {
  if (typeof data === 'string') {
    const parsed = parseDataUrl(data)
    if (parsed && (!parsed.isBase64 || !parsed.mediaType?.startsWith('image/'))) return
    const encoded = parsed?.data ?? data
    if (!encoded || /[^a-zA-Z0-9+/=_\s-]/.test(encoded)) return
    data = Buffer.from(encoded, 'base64')
  }
  if (!(data instanceof Uint8Array) || !data.length) return undefined
  return createHash('sha256').update(data).digest('hex')
}

function wireImageHash(part: unknown) {
  if (!isPlainObject(part)) return
  if (part.type === 'image_url' || part.type === 'input_image') {
    return contentHash(isPlainObject(part.image_url) ? part.image_url.url : part.image_url)
  }
  const source = part.type === 'image' ? part.source : (part.inlineData ?? part.inline_data)
  if (!isPlainObject(source)) return
  const mime = source.mimeType ?? source.mime_type ?? source.media_type
  if (typeof mime === 'string' && !mime.startsWith('image/')) return
  return contentHash(source.data)
}

// Preserve wire order for repeated uploads, including images nested inside tool results.
function wireImages(messages: unknown[], root: string) {
  const images: { path: string; hash: string }[] = []
  function visit(node: unknown, path: string, depth: number) {
    if (!isPlainObject(node)) return
    const hash = wireImageHash(node)
    if (hash) images.push({ path, hash })
    if (depth === 3) return
    for (const key of ['content', 'parts', 'output']) {
      const parts = node[key]
      if (Array.isArray(parts)) parts.forEach((part, i) => visit(part, `${path}.${key}.${i}`, depth + 1))
    }
    const functionResponse = node.functionResponse ?? node.function_response
    if (isPlainObject(functionResponse)) visit(functionResponse, `${path}.functionResponse`, depth + 1)
  }
  messages.forEach((message, i) => visit(message, `${root}.${i}`, 0))
  return images
}

function resolveBadImageTargets(
  rejection: Extract<MediaRejection, { kind: 'bad-image' }>,
  candidates: MediaLocation[]
) {
  const { paths, body, wireHashAliases } = rejection
  if (!paths.size) return [candidates.at(-1)!]

  const parts = new Set(
    [...paths].map((path) =>
      path
        .replaceAll('.function_response.', '.functionResponse.')
        .replace(
          /\.(?:image_url(?:\.url)?|input_image|inline_data|inlineData|source)(?:\.(?:data|mimeType|mime_type|media_type))?$/,
          ''
        )
    )
  )
  const targets = new Set<MediaLocation>()
  // Providers can expand tool results or trim history, so wire indices cannot index the prompt.
  if (!isPlainObject(body) || !Object.keys(body).length) return targets
  const byHash = Map.groupBy(candidates, (item) => {
    const hash = contentHash(item.data)
    if (!hash) return undefined
    return item.id.startsWith('u:') ? (wireHashAliases?.get(hash) ?? hash) : hash
  })
  for (const root of ['messages', 'input', 'contents']) {
    const messages = body[root]
    if (!Array.isArray(messages)) continue
    const images = wireImages(messages, root)
    for (const [hash, occurrences] of Map.groupBy(images, (image) => image.hash)) {
      const matches = byHash.get(hash)
      if (matches?.length !== occurrences.length) continue
      occurrences.forEach(({ path }, index) => {
        if (parts.has(path)) targets.add(matches[index])
      })
    }
  }

  return targets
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

const QUICK_FRAME_BYTES = 50_000

async function fitQuickAttachments(prompt: LanguageModelV3Prompt, error: Error, signal?: AbortSignal) {
  const next = prompt.slice()
  let changed = false
  for (let index = resolveProtectedMessageIndex(prompt); index < prompt.length; index++) {
    const message = prompt[index]
    if (message.role !== 'user') continue
    const content = message.content.slice()
    for (const [slot, part] of message.content.entries()) {
      if (part.type !== 'file' || !part.mediaType.startsWith('image/') || !isInlineDataContent(part.data)) continue
      const data = part.data
      const url = typeof data === 'string' ? parseDataUrl(data) : null
      if (data instanceof URL || (url && !url.isBase64)) continue
      const bytes = typeof data === 'string' ? Buffer.from(url?.data ?? data, 'base64') : data
      if (bytes.byteLength <= QUICK_FRAME_BYTES) continue
      signal?.throwIfAborted()
      // The provider limits decoded frames, while the image fitter budgets base64 characters.
      const fitted =
        part.providerOptions?.cherry?.[PRESERVE_IMAGE_GEOMETRY_OPTION] === true || part.mediaType === 'image/svg+xml'
          ? null
          : await fitImageToWireBudget(bytes, Math.floor(QUICK_FRAME_BYTES / 3) * 4).catch(() => null)
      signal?.throwIfAborted()
      if (!fitted || fitted.data.byteLength > QUICK_FRAME_BYTES) {
        const name = part.filename?.split(/[\\/]/).at(-1)
        if (!name) throw error
        throw new Error(`${error.message} (${JSON.stringify(name)})`, { cause: error })
      }
      content[slot] = { ...part, data: fitted.data, mediaType: fitted.mimeType }
      changed = true
    }
    next[index] = { ...message, content }
  }
  return changed ? next : undefined
}

export function reactiveMediaRetry(maxRetries: number): Retryable<LanguageModel> {
  const retryCap = Math.min(maxRetries, MAX_REACTIVE_MEDIA_RETRIES)

  return async ({ current, attempts }) => {
    if (retryCap <= 0 || !isErrorAttempt(current) || current.options.abortSignal?.aborted) return

    const terminalError = getTerminalModelError(current.error)
    const rejection = classifyMediaRejection(terminalError)
    if (!rejection) return

    const priorReactiveAttempts = attempts.filter(
      (attempt) =>
        attempt !== current &&
        attempt.model === current.model &&
        isErrorAttempt(attempt) &&
        classifyMediaRejection(getTerminalModelError(attempt.error)) !== undefined
    ).length
    if (priorReactiveAttempts >= retryCap) return

    if (rejection.kind === 'quick-frame') {
      if (priorReactiveAttempts > 0) return
      const prompt = await fitQuickAttachments(current.options.prompt, rejection.error, current.options.abortSignal)
      if (!prompt) return
      return { model: current.model, options: { ...current.options, prompt }, maxAttempts: retryCap + 1 }
    }

    const locations = collectPromptMediaLocations(current.options.prompt)
    const candidates =
      rejection.kind === 'payload-budget' ? locations : locations.filter((loc) => loc.mediaType.startsWith('image/'))
    if (candidates.length === 0) return

    const protectedIndex = resolveProtectedMessageIndex(current.options.prompt)
    const replacements = new Map<string, string>()

    if (rejection.kind !== 'bad-image') {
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
              rejection.kind === 'image-budget' ? 'exceeds provider image limit' : 'exceeds provider payload limit',
            name: largest.filename,
            mimeType: largest.mediaType,
            sha256: largest.sha256
          })
        )
      }
    } else {
      for (const target of resolveBadImageTargets(rejection, candidates)) {
        replacements.set(
          target.id,
          formatRejectedMediaPlaceholder({
            modality: modalityOf(target.mediaType),
            reason: 'rejected by provider media validation',
            name: target.filename,
            mimeType: target.mediaType,
            sha256: target.sha256
          })
        )
      }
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
