import { clampSurrogateBoundary } from '@shared/utils/text'

/**
 * Split a long message into chunks that respect paragraph/line boundaries.
 * Used by all channel adapters — each passes its own platform max length.
 */
export function splitMessage(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) return [text]

  const chunks: string[] = []
  let remaining = text

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining)
      break
    }

    let splitIndex = remaining.lastIndexOf('\n\n', maxLength)
    if (splitIndex <= 0) splitIndex = remaining.lastIndexOf('\n', maxLength)
    if (splitIndex <= 0) splitIndex = remaining.lastIndexOf(' ', maxLength)
    // No whitespace boundary within maxLength (e.g. CJK text, which has no
    // spaces): fall back to a hard cut, but never split a surrogate pair.
    if (splitIndex <= 0) splitIndex = clampSurrogateBoundary(remaining, maxLength)

    chunks.push(remaining.slice(0, splitIndex))
    remaining = remaining.slice(splitIndex).replace(/^\n+/, '').trimStart()
  }

  return chunks
}

export function splitMarkdownMessage(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) return [text]

  // Leave room to close and reopen a code fence so the SDK never splits a chunk itself.
  const contentLimit = text.includes('```') ? maxLength - 8 : maxLength
  const rawChunks: string[] = []
  let remaining = text
  while (remaining.length > contentLimit) {
    let splitIndex = remaining.lastIndexOf('\n\n', contentLimit - 2)
    if (splitIndex >= 0) splitIndex += 2
    if (splitIndex <= 0) {
      splitIndex = remaining.lastIndexOf('\n', contentLimit - 1)
      if (splitIndex >= 0) splitIndex += 1
    }
    if (splitIndex <= 0) {
      splitIndex = remaining.lastIndexOf(' ', contentLimit - 1)
      if (splitIndex >= 0) splitIndex += 1
    }
    if (splitIndex <= 0) splitIndex = clampSurrogateBoundary(remaining, contentLimit)
    rawChunks.push(remaining.slice(0, splitIndex))
    remaining = remaining.slice(splitIndex)
  }
  rawChunks.push(remaining)

  let fenceLanguage: string | null = null
  return rawChunks.map((chunk) => {
    const incomingFenceLanguage = fenceLanguage
    for (const line of chunk.split('\n')) {
      const match = /^```(\w*)\r?$/.exec(line)
      if (match) fenceLanguage = fenceLanguage === null ? match[1] : null
    }

    const suffix = fenceLanguage === null ? '' : chunk.endsWith('\n') ? '```' : '\n```'
    const preferredPrefix = incomingFenceLanguage === null ? '' : `\`\`\`${incomingFenceLanguage}\n`
    const prefix = preferredPrefix.length <= maxLength - chunk.length - suffix.length ? preferredPrefix : '```\n'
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
