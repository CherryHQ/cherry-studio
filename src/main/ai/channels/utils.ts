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
