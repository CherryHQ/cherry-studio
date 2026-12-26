import { isToolUIPart } from 'ai'

import { isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { isPlainRecord } from '@shared/utils/type'

import { projectToolCall } from '../model/projectToolCall'
import { getToolCallRawOutput, type ToolCallView } from '../model/toolCallView'
import { AgentToolsType } from '../shared/agentToolTypes'

const TOOL_RESULT_MEDIA_PREFIX = 'cherry-media://tool-result/'

// Exclude image/svg+xml so untrusted SVG markup cannot execute scripts in image views.
const SAFE_READ_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif'
])

const SUPPORTED_READ_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i

function normalizeSafeImageMimeType(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.split(';', 1)[0]?.trim().toLowerCase()
  return normalized && SAFE_READ_IMAGE_MIME_TYPES.has(normalized) ? normalized : undefined
}

function unwrapAcpContent(item: unknown): unknown {
  if (isPlainRecord(item) && item.type === 'content' && isPlainRecord(item.content)) {
    return item.content
  }
  return item
}

function extractImageSrcFromBlock(block: unknown): string | undefined {
  const item = unwrapAcpContent(block)
  if (!isPlainRecord(item)) return undefined

  if (item.type === 'resource_link') {
    const mimeType = normalizeSafeImageMimeType(item.mimeType)
    if (typeof item.uri === 'string' && item.uri.startsWith(TOOL_RESULT_MEDIA_PREFIX) && mimeType) {
      return item.uri
    }
    return undefined
  }

  if (item.type !== 'image') return undefined

  if (typeof item.data === 'string') {
    const data = item.data.trim()
    const mimeType = normalizeSafeImageMimeType(item.mimeType)
    if (data && mimeType) {
      return `data:${mimeType};base64,${data}`
    }
    return undefined
  }

  if (isPlainRecord(item.source) && item.source.type === 'base64' && typeof item.source.data === 'string') {
    const data = item.source.data.trim()
    const mimeType = normalizeSafeImageMimeType(item.source.media_type)
    if (data && mimeType) {
      return `data:${mimeType};base64,${data}`
    }
    return undefined
  }

  if (isPlainRecord(item.file) && typeof item.file.base64 === 'string') {
    const data = item.file.base64.trim()
    const mimeType = normalizeSafeImageMimeType(item.file.type)
    if (data && mimeType) {
      return `data:${mimeType};base64,${data}`
    }
  }

  return undefined
}

export function extractReadToolImages(output: unknown, options?: { hasError?: boolean }): string[] {
  if (
    options?.hasError ||
    output == null ||
    typeof output !== 'object' ||
    isDeferredToolOutput(output) ||
    isPersistedToolOutput(output) ||
    (isPlainRecord(output) && output.isError === true)
  ) {
    return []
  }

  const items = Array.isArray(output)
    ? output
    : isPlainRecord(output) && Array.isArray(output.content)
      ? output.content
      : [output]

  const images: string[] = []
  for (const item of items) {
    const src = extractImageSrcFromBlock(item)
    if (src) images.push(src)
  }
  return images
}

export function isSupportedReadImagePath(filePath: string | undefined): boolean {
  return typeof filePath === 'string' && SUPPORTED_READ_IMAGE_EXT_RE.test(filePath.trim())
}

export function isReadToolView(view: ToolCallView): boolean {
  if (view.canonical?.kind === 'read') return true
  if (view.identity.mcp) return false
  return (
    view.identity.displayName === AgentToolsType.Read ||
    view.identity.wireName === AgentToolsType.Read ||
    view.identity.wireName === 'read' ||
    view.identity.wireName === 'builtin_Read' ||
    view.identity.wireName === 'builtin_read'
  )
}

export function getReadToolFilePath(view: ToolCallView): string | undefined {
  if (view.canonical?.kind === 'read' && typeof view.canonical.filePath === 'string' && view.canonical.filePath) {
    return view.canonical.filePath
  }
  if (!isPlainRecord(view.input)) return undefined
  if (typeof view.input.file_path === 'string' && view.input.file_path) return view.input.file_path
  if (typeof view.input.path === 'string' && view.input.path) return view.input.path
  return undefined
}

export function shouldPreviewDeferredReadImage(view: ToolCallView): boolean {
  if (!isReadToolView(view) || view.execution.phase !== 'done') return false
  const raw = getToolCallRawOutput(view)
  return isDeferredToolOutput(raw) && (raw.hasToolMedia === true || isSupportedReadImagePath(getReadToolFilePath(view)))
}

export function isReadImageResultPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part) || part.state !== 'output-available') return false
  const view = projectToolCall(part)
  if (!view || !isReadToolView(view) || view.execution.phase !== 'done') return false
  const rawOutput = getToolCallRawOutput(view)
  if (isDeferredToolOutput(rawOutput)) {
    return rawOutput.hasToolMedia === true || isSupportedReadImagePath(getReadToolFilePath(view))
  }
  return extractReadToolImages(rawOutput).length > 0
}
