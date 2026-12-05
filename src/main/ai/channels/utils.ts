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
