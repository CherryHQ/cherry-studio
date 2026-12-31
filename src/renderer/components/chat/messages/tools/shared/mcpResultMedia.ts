import { isToolUIPart } from 'ai'

import { isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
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

export interface McpResultAudioItem {
  readonly data: string
  readonly mimeType: string
}

export interface McpResultVideoItem {
  readonly url?: string
  readonly filePath?: string
  readonly mimeType?: string
  readonly name?: string
}

export interface McpResultResourceItem {
  readonly uri: string
  readonly mimeType?: string
  readonly text?: string
  readonly blob?: string
  readonly filename?: string
}

export interface McpResultResourceLinkItem {
  readonly uri: string
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly mimeType?: string
}

export interface ExtractedMcpResultMedia {
  readonly images: string[]
  readonly audios: McpResultAudioItem[]
  readonly videos: McpResultVideoItem[]
  readonly resources: McpResultResourceItem[]
  readonly resourceLinks: McpResultResourceLinkItem[]
  /** Clean text extracted from an MCP content-block envelope/array, or undefined when output is not content blocks. */
  readonly contentText?: string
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
export function extractMcpResultMedia(output: unknown, options?: { hasError?: boolean }): ExtractedMcpResultMedia {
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

  let items: unknown[] | undefined
  if (Array.isArray(output)) {
    if (output.some(isContentBlockLike)) items = output
  } else if (isPlainRecord(output) && Array.isArray(output.content)) {
    if (output.content.some(isContentBlockLike)) items = output.content
  } else if (isContentBlockLike(output)) {
    items = [output]
  }

  if (!items) return EMPTY_MEDIA

  const images: string[] = []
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
      const safeMime = normalizeSafeImageMimeType(rawMime)
      if (safeMime) {
        images.push(`data:${safeMime};base64,${data}`)
      } else {
        const mimeType = normalizeMimeType(rawMime)
        const subtype = mimeType?.split('/')[1]?.split('+')[0]
        const filename = subtype ? `image.${subtype}` : 'image'
        resources.push({ uri: `inline:${filename}`, mimeType, blob: data, filename })
      }
      continue
    }

    if (item.type === 'audio' && typeof item.data === 'string') {
      const data = item.data.trim()
      const mimeType = normalizeMimeType(item.mimeType)
      if (data && mimeType) {
        audios.push({ data, mimeType })
      }
      continue
    }

    if (item.type === 'resource' && isPlainRecord(item.resource) && typeof item.resource.uri === 'string') {
      const res = item.resource
      const uri = item.resource.uri
      const mimeType = normalizeMimeType(res.mimeType)
      const filename = filenameFromUri(uri, mimeType)
      if (typeof res.blob === 'string' && res.blob.trim()) {
        const blob = res.blob.trim()
        const safeImageMime = normalizeSafeImageMimeType(mimeType)
        if (safeImageMime) {
          images.push(`data:${safeImageMime};base64,${blob}`)
        } else if (mimeType?.startsWith('audio/')) {
          audios.push({ data: blob, mimeType })
        } else {
          resources.push({ uri, mimeType, blob, filename })
        }
      } else if (typeof res.text === 'string') {
        resources.push({ uri, mimeType, text: res.text, filename })
      }
      continue
    }

    if (item.type === 'resource_link' && typeof item.uri === 'string' && typeof item.name === 'string') {
      const mimeType = normalizeMimeType(item.mimeType)
      const safeImageMime = normalizeSafeImageMimeType(mimeType)
      if (item.uri.startsWith(TOOL_RESULT_MEDIA_PREFIX) && safeImageMime) {
        images.push(item.uri)
        continue
      }
      const label = typeof item.title === 'string' && item.title.trim() ? item.title : item.name
      if (isVideoLink(item.uri, mimeType)) {
        const filePath = tryFileUrlToPath(item.uri)
        if (filePath) {
          videos.push({ filePath, mimeType, name: label })
          continue
        }
        if (/^https?:\/\//i.test(item.uri)) {
          videos.push({ url: item.uri, mimeType, name: label })
          continue
        }
      }
      resourceLinks.push({
        uri: item.uri,
        name: item.name,
        ...(typeof item.title === 'string' ? { title: item.title } : {}),
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
        ...(mimeType ? { mimeType } : {})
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

const GENERIC_MEDIA_ROUTE_KINDS = new Set(['agent-tool', 'meta-tool', 'mcp-fallback', 'agent-config'])

/** Whether a completed tool view carries deferred offloaded media that should hydrate inline. */
export function shouldPreviewDeferredToolMedia(view: ToolCallView): boolean {
  if (view.execution.phase !== 'done') return false
  const raw = getToolCallRawOutput(view)
  return isDeferredToolOutput(raw) && raw.hasToolMedia === true
}

/**
 * Whether a completed tool part (any MCP tool, codemode, tool_invoke, or generic tool) returned
 * multimedia that should be promoted out of collapsed process groups and rendered standalone.
 * Built-in `Read` keeps its dedicated `isReadImageResultPart` rules (e.g. path-only for SVG).
 */
export function isMcpMediaResultPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part) || part.state !== 'output-available') return false
  const view = projectToolCall(part)
  if (!view || view.execution.phase !== 'done') return false
  if (isReadToolView(view)) return false
  const route = resolveToolRoute(view)
  if (route.placement !== 'timeline' || !GENERIC_MEDIA_ROUTE_KINDS.has(route.kind)) return false
  const rawOutput = getToolCallRawOutput(view)
  if (isDeferredToolOutput(rawOutput)) {
    return rawOutput.hasToolMedia === true
  }
  return hasMcpResultMedia(extractMcpResultMedia(rawOutput))
}
