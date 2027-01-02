import { isToolUIPart } from 'ai'

import { type DeferredToolResultRef, isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { tryFileUrlToPath } from '@shared/utils/file'
import { isPlainRecord } from '@shared/utils/type'

import { isReadToolView } from '../agent/readToolImages'
import { projectToolCall } from '../model/projectToolCall'
import { getToolCallRawOutput, type ToolCallView } from '../model/toolCallView'
import { resolveToolRoute } from '../registry/resolveToolRoute'

const TOOL_RESULT_MEDIA_PREFIX = 'cherry-media://tool-result/'

// Exclude image/svg+xml so untrusted SVG markup cannot execute scripts in image views.
const SAFE_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif'
])

const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v|ogv)(?:[?#].*)?$/i

/**
 * MCP `annotations.audience` classification for a content block:
 * - `'user'`: explicitly marked for the user (may promote out of collapsed process groups).
 * - `'assistant'`: explicitly marked assistant-only (stays inside tool details, hidden from collapsed strips).
 * - `'default'`: unannotated legacy MCP output (stays in process group; visual/playable media joins collapsed strip).
 */
export type McpMediaAudience = 'user' | 'assistant' | 'default'

export interface McpResultImageItem {
  readonly src: string
  readonly audience: McpMediaAudience
}

export interface McpResultAudioItem {
  readonly data?: string
  readonly url?: string
  readonly mimeType: string
  readonly audience: McpMediaAudience
}

export interface McpResultVideoItem {
  readonly url?: string
  readonly filePath?: string
  readonly mimeType?: string
  readonly name?: string
  readonly audience: McpMediaAudience
}

export interface McpResultResourceItem {
  readonly uri: string
  readonly url?: string
  readonly mimeType?: string
  readonly text?: string
  readonly blob?: string
  readonly filename?: string
  readonly audience: McpMediaAudience
}

export interface McpResultResourceLinkItem {
  readonly uri: string
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly mimeType?: string
  readonly audience: McpMediaAudience
}

export interface ExtractedMcpResultMedia {
  readonly images: readonly McpResultImageItem[]
  readonly audios: readonly McpResultAudioItem[]
  readonly videos: readonly McpResultVideoItem[]
  readonly resources: readonly McpResultResourceItem[]
  readonly resourceLinks: readonly McpResultResourceLinkItem[]
  /** Clean text extracted from an MCP content-block envelope/array, or undefined when output is not content blocks. */
  readonly contentText?: string
}

export interface ProcessGroupFilmstripMedia {
  readonly images: readonly string[]
  readonly audios: readonly McpResultAudioItem[]
  readonly videos: readonly McpResultVideoItem[]
  readonly deferredRefs: readonly DeferredToolResultRef[]
}

const EMPTY_MEDIA: ExtractedMcpResultMedia = {
  images: [],
  audios: [],
  videos: [],
  resources: [],
  resourceLinks: []
}

function normalizeMimeType(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.split(';', 1)[0]?.trim().toLowerCase()
  return normalized || undefined
}

function normalizeSafeImageMimeType(value: unknown): string | undefined {
  const normalized = normalizeMimeType(value)
  return normalized && SAFE_IMAGE_MIME_TYPES.has(normalized) ? normalized : undefined
}

function unwrapAcpContent(item: unknown): unknown {
  if (isPlainRecord(item) && item.type === 'content' && isPlainRecord(item.content)) {
    return item.content
  }
  return item
}

function parseAudienceList(rawAnnotations: unknown): McpMediaAudience | undefined {
  if (!isPlainRecord(rawAnnotations) || !Array.isArray(rawAnnotations.audience)) return undefined
  const values = rawAnnotations.audience.filter((entry): entry is string => typeof entry === 'string')
  if (values.length === 0) return undefined
  if (values.includes('user')) return 'user'
  if (values.includes('assistant')) return 'assistant'
  return undefined
}

function extractBlockAudience(item: Record<string, unknown>, nested?: Record<string, unknown>): McpMediaAudience {
  return (
    parseAudienceList(item.annotations) ?? (nested ? parseAudienceList(nested.annotations) : undefined) ?? 'default'
  )
}

function isContentBlockLike(item: unknown): boolean {
  const unwrapped = unwrapAcpContent(item)
  if (!isPlainRecord(unwrapped)) return false
  return (
    unwrapped.type === 'text' ||
    unwrapped.type === 'image' ||
    unwrapped.type === 'audio' ||
    unwrapped.type === 'resource' ||
    unwrapped.type === 'resource_link'
  )
}

function filenameFromUri(uri: string, mimeType?: string): string {
  const filePath = tryFileUrlToPath(uri)
  if (filePath) {
    const base = filePath.split(/[/\\]/).at(-1)
    if (base) return base
  }
  try {
    const parsed = new URL(uri)
    const segment = parsed.pathname.split('/').filter(Boolean).at(-1)
    if (segment) return decodeURIComponent(segment)
  } catch {
    // Non-URL URI; fall through to extension derivation.
  }
  const subtype = mimeType?.split('/')[1]?.split('+')[0]
  return subtype ? `resource.${subtype}` : 'resource'
}

function isVideoLink(uri: string, mimeType?: string): boolean {
  if (mimeType?.startsWith('video/')) return true
  return VIDEO_EXT_RE.test(uri)
}

/** Extract images, audio, video, embedded resources, resource links, and clean text from any MCP tool result. */
export function extractMcpResultMedia(
  output: unknown,
  options?: { hasError?: boolean; truncated?: boolean }
): ExtractedMcpResultMedia {
  if (
    options?.hasError ||
    output == null ||
    typeof output !== 'object' ||
    isDeferredToolOutput(output) ||
    isPersistedToolOutput(output) ||
    (isPlainRecord(output) && output.isError === true)
  ) {
    return EMPTY_MEDIA
  }
  const allowInlineBase64 = options?.truncated !== true

  let items: unknown[] | undefined
  if (Array.isArray(output)) {
    if (output.some(isContentBlockLike)) items = output
  } else if (isPlainRecord(output) && Array.isArray(output.content)) {
    if (output.content.some(isContentBlockLike)) items = output.content
  } else if (isContentBlockLike(output)) {
    items = [output]
  }

  if (!items) return EMPTY_MEDIA

  const images: McpResultImageItem[] = []
  const audios: McpResultAudioItem[] = []
  const videos: McpResultVideoItem[] = []
  const resources: McpResultResourceItem[] = []
  const resourceLinks: McpResultResourceLinkItem[] = []
  const textParts: string[] = []

  for (const raw of items) {
    const item = unwrapAcpContent(raw)
    if (!isPlainRecord(item)) continue

    if (item.type === 'text' && typeof item.text === 'string') {
      if (item.text.length > 0) textParts.push(item.text)
      continue
    }

    if (item.type === 'image') {
      if (!allowInlineBase64) continue
      let data: string | undefined
      let rawMime: unknown
      if (typeof item.data === 'string') {
        data = item.data.trim()
        rawMime = item.mimeType
      } else if (isPlainRecord(item.source) && item.source.type === 'base64' && typeof item.source.data === 'string') {
        data = item.source.data.trim()
        rawMime = item.source.media_type
      } else if (isPlainRecord(item.file) && typeof item.file.base64 === 'string') {
        data = item.file.base64.trim()
        rawMime = item.file.type
      }
      if (!data) continue
      const audience = extractBlockAudience(item)
      const safeMime = normalizeSafeImageMimeType(rawMime)
      if (safeMime) {
        images.push({ src: `data:${safeMime};base64,${data}`, audience })
      } else {
        const mimeType = normalizeMimeType(rawMime)
        const subtype = mimeType?.split('/')[1]?.split('+')[0]
        const filename = subtype ? `image.${subtype}` : 'image'
        resources.push({ uri: `inline:${filename}`, mimeType, blob: data, filename, audience })
      }
      continue
    }

    if (item.type === 'audio' && typeof item.data === 'string') {
      if (!allowInlineBase64) continue
      const data = item.data.trim()
      const mimeType = normalizeMimeType(item.mimeType)
      if (data && mimeType) {
        audios.push({ data, mimeType, audience: extractBlockAudience(item) })
      }
      continue
    }

    if (item.type === 'resource' && isPlainRecord(item.resource) && typeof item.resource.uri === 'string') {
      const res = item.resource
      const uri = item.resource.uri
      const mimeType = normalizeMimeType(res.mimeType)
      const filename = filenameFromUri(uri, mimeType)
      const audience = extractBlockAudience(item, res)
      if (typeof res.blob === 'string' && res.blob.trim()) {
        if (!allowInlineBase64) continue
        const blob = res.blob.trim()
        const safeImageMime = normalizeSafeImageMimeType(mimeType)
        if (safeImageMime) {
          images.push({ src: `data:${safeImageMime};base64,${blob}`, audience })
        } else if (mimeType?.startsWith('audio/')) {
          audios.push({ data: blob, mimeType, audience })
        } else {
          resources.push({ uri, mimeType, blob, filename, audience })
        }
      } else if (typeof res.text === 'string') {
        resources.push({ uri, mimeType, text: res.text, filename, audience })
      }
      continue
    }

    if (item.type === 'resource_link' && typeof item.uri === 'string' && typeof item.name === 'string') {
      const mimeType = normalizeMimeType(item.mimeType)
      const safeImageMime = normalizeSafeImageMimeType(mimeType)
      const audience = extractBlockAudience(item)
      const label = typeof item.title === 'string' && item.title.trim() ? item.title : item.name
      if (item.uri.startsWith(TOOL_RESULT_MEDIA_PREFIX)) {
        if (safeImageMime) {
          images.push({ src: item.uri, audience })
        } else if (mimeType?.startsWith('audio/')) {
          audios.push({ url: item.uri, mimeType, audience })
        } else if (mimeType?.startsWith('video/')) {
          videos.push({ url: item.uri, mimeType, name: label, audience })
        } else {
          const subtype = mimeType?.split('/')[1]?.split('+')[0]
          const filename = label && label !== 'image' ? label : subtype ? `resource.${subtype}` : 'resource'
          resources.push({ uri: item.uri, url: item.uri, mimeType, filename, audience })
        }
        continue
      }
      if (isVideoLink(item.uri, mimeType)) {
        const filePath = tryFileUrlToPath(item.uri)
        if (filePath) {
          videos.push({ filePath, mimeType, name: label, audience })
          continue
        }
        if (/^https?:\/\//i.test(item.uri)) {
          videos.push({ url: item.uri, mimeType, name: label, audience })
          continue
        }
      }
      resourceLinks.push({
        uri: item.uri,
        name: item.name,
        ...(typeof item.title === 'string' ? { title: item.title } : {}),
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
        ...(mimeType ? { mimeType } : {}),
        audience
      })
    }
  }

  return {
    images,
    audios,
    videos,
    resources,
    resourceLinks,
    contentText: textParts.join('\n\n')
  }
}

export function hasMcpResultMedia(media: ExtractedMcpResultMedia): boolean {
  return (
    media.images.length > 0 ||
    media.audios.length > 0 ||
    media.videos.length > 0 ||
    media.resources.length > 0 ||
    media.resourceLinks.length > 0
  )
}

/** Visual/playable media explicitly tagged `annotations.audience` containing `'user'`. */
export function filterPromotedMcpResultMedia(media: ExtractedMcpResultMedia): ExtractedMcpResultMedia {
  return {
    images: media.images.filter((item) => item.audience === 'user'),
    audios: media.audios.filter((item) => item.audience === 'user'),
    videos: media.videos.filter((item) => item.audience === 'user'),
    resources: [],
    resourceLinks: [],
    contentText: media.contentText
  }
}

/** Media not already promoted outside the tool row, rendered cleanly inside the expanded body. */
export function filterRemainingMcpResultMedia(media: ExtractedMcpResultMedia): ExtractedMcpResultMedia {
  return {
    images: media.images.filter((item) => item.audience !== 'user'),
    audios: media.audios.filter((item) => item.audience !== 'user'),
    videos: media.videos.filter((item) => item.audience !== 'user'),
    resources: media.resources,
    resourceLinks: media.resourceLinks,
    contentText: media.contentText
  }
}

/** Visual/playable media eligible for a collapsed process-group filmstrip (excludes `assistant`-only & plain resources). */
export function filterFilmstripMcpResultMedia(media: ExtractedMcpResultMedia): ExtractedMcpResultMedia {
  return {
    images: media.images.filter((item) => item.audience !== 'assistant'),
    audios: media.audios.filter((item) => item.audience !== 'assistant'),
    videos: media.videos.filter((item) => item.audience !== 'assistant'),
    resources: [],
    resourceLinks: [],
    contentText: media.contentText
  }
}

export function hasPromotedMcpResultMedia(media: ExtractedMcpResultMedia): boolean {
  return (
    media.images.some((item) => item.audience === 'user') ||
    media.audios.some((item) => item.audience === 'user') ||
    media.videos.some((item) => item.audience === 'user')
  )
}

export function hasFilmstripMcpResultMedia(media: ExtractedMcpResultMedia): boolean {
  return (
    media.images.some((item) => item.audience !== 'assistant') ||
    media.audios.some((item) => item.audience !== 'assistant') ||
    media.videos.some((item) => item.audience !== 'assistant')
  )
}

const GENERIC_MEDIA_ROUTE_KINDS = new Set(['agent-tool', 'meta-tool', 'mcp-fallback', 'agent-config'])

function resolveGenericMcpMediaPart(part: CherryMessagePart): { view: ToolCallView; rawOutput: unknown } | undefined {
  if (!isToolUIPart(part) || part.state !== 'output-available') return undefined
  const view = projectToolCall(part)
  if (!view || view.execution.phase !== 'done') return undefined
  if (isReadToolView(view)) return undefined
  const route = resolveToolRoute(view)
  if (route.placement !== 'timeline' || !GENERIC_MEDIA_ROUTE_KINDS.has(route.kind)) return undefined
  return { view, rawOutput: getToolCallRawOutput(view) }
}

/** Whether a completed tool view carries deferred offloaded media that can hydrate on demand. */
export function shouldPreviewDeferredToolMedia(view: ToolCallView): boolean {
  if (view.execution.phase !== 'done') return false
  const raw = getToolCallRawOutput(view)
  return isDeferredToolOutput(raw) && raw.hasToolMedia === true
}

/**
 * Whether a completed generic MCP tool part carries explicitly user-targeted visual/playable media
 * (`annotations.audience` includes `'user'`) that should promote out of collapsed process groups.
 * Unannotated MCP media stays inside its process group and surfaces in the compact group filmstrip.
 */
export function isMcpMediaResultPart(part: CherryMessagePart): boolean {
  const resolved = resolveGenericMcpMediaPart(part)
  if (!resolved) return false
  return hasPromotedMcpResultMedia(extractMcpResultMedia(resolved.rawOutput))
}

/** Collect filmstrip-eligible visual/playable media and deferred media refs across a process group's parts. */
export function extractProcessGroupFilmstripMedia(parts: readonly CherryMessagePart[]): ProcessGroupFilmstripMedia {
  const images: string[] = []
  const audios: McpResultAudioItem[] = []
  const videos: McpResultVideoItem[] = []
  const deferredRefs: DeferredToolResultRef[] = []

  for (const part of parts) {
    const resolved = resolveGenericMcpMediaPart(part)
    if (!resolved) continue
    if (isDeferredToolOutput(resolved.rawOutput)) {
      if (resolved.rawOutput.hasToolMedia === true) {
        deferredRefs.push(resolved.rawOutput.$deferredToolResult)
      }
      continue
    }
    const filmstrip = filterFilmstripMcpResultMedia(extractMcpResultMedia(resolved.rawOutput))
    for (const img of filmstrip.images) images.push(img.src)
    audios.push(...filmstrip.audios)
    videos.push(...filmstrip.videos)
  }

  return { images, audios, videos, deferredRefs }
}
