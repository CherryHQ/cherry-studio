import * as z from 'zod'

import type { ChannelQrFailureReason } from '@shared/ipc/schemas/channel'
import { clampSurrogateBoundary } from '@shared/utils/text'

/** A QR-login failure whose cause the thrower already knows; `reason` is safe to send to the renderer. */
export class ChannelQrLoginError extends Error {
  constructor(
    message: string,
    readonly reason: ChannelQrFailureReason
  ) {
    super(message)
    this.name = 'ChannelQrLoginError'
  }
}

/** Map a QR-login failure to a safe reason code; the error text itself never leaves main. */
export function qrFailureReason(error: unknown): ChannelQrFailureReason {
  if (error instanceof ChannelQrLoginError) return error.reason
  if (error instanceof z.ZodError) return 'INVALID_RESPONSE'
  if (error instanceof Error && /^net::ERR_[A-Z0-9_]+$/.test(error.message)) return 'NETWORK_ERROR'
  return 'UNKNOWN'
}

/** Split outbound text at paragraph, line or word boundaries while preserving indentation. */
export function splitMessage(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) return [text]

  const chunks: string[] = []
  let remaining = text

  while (remaining.length > maxLength) {
    const prefix = remaining.slice(0, clampSurrogateBoundary(remaining, maxLength))
    const end = findMessageSplitIndex(prefix)
    if (prefix.trim()) chunks.push(prefix.slice(0, end))
    remaining = remaining.slice(end)
  }

  if (remaining.trim()) chunks.push(remaining)
  return chunks
}

/** Prefer a paragraph, line or word break within a prefix that fits the delivery limit. */
export function findMessageSplitIndex(prefix: string): number {
  const firstNonWhitespace = prefix.search(/\S/)
  if (firstNonWhitespace !== -1) {
    // Leave the separator with the preceding text and keep leading indentation intact.
    for (const separator of ['\n\n', '\n', ' ']) {
      const index = prefix.lastIndexOf(separator)
      if (index > firstNonWhitespace) return index + separator.length
    }
  }
  return prefix.length
}

const OPENING_BACKTICK_FENCE = /^( {0,3})(`{3,})([^`\r\n]*)\r?$/
const CLOSING_BACKTICK_FENCE = /^( {0,3})(`{3,})[ \t]*\r?$/

interface BacktickFence {
  indent: string
  marker: string
  info: string
}

interface BacktickFenceEvent {
  markerEnd: number
  fence: BacktickFence | null
}

/** Collect CommonMark backtick fence transitions from complete source lines. */
function collectBacktickFenceEvents(text: string): BacktickFenceEvent[] {
  const events: BacktickFenceEvent[] = []
  let openFence: BacktickFence | null = null
  let lineStart = 0

  while (lineStart <= text.length) {
    const newlineIndex = text.indexOf('\n', lineStart)
    const lineEnd = newlineIndex === -1 ? text.length : newlineIndex
    const line = text.slice(lineStart, lineEnd)

    if (openFence === null) {
      const match = OPENING_BACKTICK_FENCE.exec(line)
      if (match) {
        openFence = { indent: match[1], marker: match[2], info: match[3].trim() }
        events.push({ markerEnd: lineStart + match[1].length + match[2].length, fence: openFence })
      }
    } else {
      const match = CLOSING_BACKTICK_FENCE.exec(line)
      if (match && match[2].length >= openFence.marker.length) {
        events.push({ markerEnd: lineStart + match[1].length + match[2].length, fence: null })
        openFence = null
      }
    }

    if (newlineIndex === -1) break
    lineStart = newlineIndex + 1
  }

  return events
}

/** Split Markdown text into bounded chunks while keeping backtick fences balanced. */
export function splitMarkdownMessage(text: string, maxLength: number): string[] {
  if (maxLength <= 0 || text.length <= maxLength) return [text]

  const fenceEvents = collectBacktickFenceEvents(text)
  let maxReopen = 0
  let maxClose = 0
  for (const event of fenceEvents) {
    if (event.fence === null) continue
    const nextReopen = Math.max(maxReopen, event.fence.indent.length + event.fence.marker.length + 1)
    const nextClose = Math.max(maxClose, event.fence.marker.length + 1)
    // Keep room for at least a surrogate pair and the opening fence marker itself.
    if (nextReopen + nextClose + Math.max(2, nextReopen - 1) <= maxLength) {
      maxReopen = nextReopen
      maxClose = nextClose
    }
  }

  // Leave room to close and reopen a code fence so the SDK never splits a chunk itself.
  const contentLimit = maxLength - (maxReopen + maxClose)
  const chunks: string[] = []
  let openFence: BacktickFence | null = null
  let eventIndex = 0
  let offset = 0

  while (offset < text.length) {
    let end: number
    if (text.length - offset <= contentLimit) {
      end = text.length
    } else {
      const clamped = clampSurrogateBoundary(text, offset + contentLimit)
      if (clamped <= offset) {
        const step = (text.codePointAt(offset) ?? 0) > 0xffff ? 2 : 1
        end = Math.min(text.length, offset + step)
      } else {
        end = offset + findMessageSplitIndex(text.slice(offset, clamped))
      }
    }

    const incomingFence = openFence
    while (eventIndex < fenceEvents.length && fenceEvents[eventIndex].markerEnd <= end) {
      const { fence } = fenceEvents[eventIndex++]
      if (fence === null) {
        openFence = null
      } else if (fence.indent.length + fence.marker.length + 1 <= maxReopen && fence.marker.length + 1 <= maxClose) {
        openFence = fence
      }
    }

    const chunk = text.slice(offset, end)
    offset = end
    // Drop whitespace-only chunks outside fences, but keep literal whitespace inside an open fence.
    if (!chunk.trim() && incomingFence === null && openFence === null) continue

    const suffix = openFence === null ? '' : chunk.endsWith('\n') ? openFence.marker : `\n${openFence.marker}`
    let prefix = ''
    if (incomingFence !== null) {
      const preferredPrefix = `${incomingFence.indent}${incomingFence.marker}${incomingFence.info}\n`
      prefix =
        preferredPrefix.length <= maxLength - chunk.length - suffix.length
          ? preferredPrefix
          : `${incomingFence.indent}${incomingFence.marker}\n`
    }
    chunks.push(`${prefix}${chunk}${suffix}`)
  }

  return chunks
}

/** Common MIME type lookup by file extension. */
export const FILE_EXTENSION_MIME_MAP: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
  md: 'text/markdown',
  zip: 'application/zip',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska',
  webm: 'video/webm'
}
