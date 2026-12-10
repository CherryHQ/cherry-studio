import { clampSurrogateBoundary } from '@shared/utils/text'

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

const OPENING_BACKTICK_FENCE = /^ {0,3}(`{3,})([^`\r\n]*)\r?$/
const CLOSING_BACKTICK_FENCE = /^ {0,3}(`{3,})[ \t]*\r?$/

/** Split Markdown text into bounded chunks while keeping backtick fences balanced. */
export function splitMarkdownMessage(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) return [text]

  let maxFenceLength = 0
  for (const match of text.matchAll(/`{3,}/g)) {
    const len = match[0].length
    if (len > maxFenceLength && 2 * (len + 1) < maxLength) maxFenceLength = len
  }

  // Leave room to close and reopen a code fence so the SDK never splits a chunk itself.
  const contentLimit = maxFenceLength > 0 ? maxLength - 2 * (maxFenceLength + 1) : maxLength
  const rawChunks: { text: string; atLineStart: boolean }[] = []
  let remaining = text
  let nextAtLineStart = true
  while (remaining.length > contentLimit) {
    const prefix = remaining.slice(0, clampSurrogateBoundary(remaining, contentLimit))
    const end = findMessageSplitIndex(prefix)
    const part = prefix.slice(0, end)
    if (part.trim()) rawChunks.push({ text: part, atLineStart: nextAtLineStart })
    nextAtLineStart = part.endsWith('\n')
    remaining = remaining.slice(end)
  }
  if (remaining.trim()) rawChunks.push({ text: remaining, atLineStart: nextAtLineStart })

  let openFence: { marker: string; info: string } | null = null
  return rawChunks.map(({ text: chunk, atLineStart }) => {
    const incomingFence = openFence
    const lines = chunk.split('\n')
    for (let i = atLineStart ? 0 : 1; i < lines.length; i++) {
      if (openFence === null) {
        const match = OPENING_BACKTICK_FENCE.exec(lines[i])
        if (match && match[1].length <= maxFenceLength) {
          openFence = { marker: match[1], info: match[2].trim() }
        }
      } else {
        const match = CLOSING_BACKTICK_FENCE.exec(lines[i])
        if (match && match[1].length >= openFence.marker.length) openFence = null
      }
    }

    const suffix = openFence === null ? '' : chunk.endsWith('\n') ? openFence.marker : `\n${openFence.marker}`
    let prefix = ''
    if (incomingFence !== null) {
      const preferredPrefix = `${incomingFence.marker}${incomingFence.info}\n`
      prefix =
        preferredPrefix.length <= maxLength - chunk.length - suffix.length
          ? preferredPrefix
          : `${incomingFence.marker}\n`
    }
    return `${prefix}${chunk}${suffix}`
  })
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
