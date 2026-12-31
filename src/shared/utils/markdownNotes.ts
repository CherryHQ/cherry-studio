export const markdownNoteExtensions = ['.md', '.markdown']

export const markdownNoteLegacyEncodings = [
  'gb18030',
  'big5',
  'shift_jis',
  'euc-jp',
  'euc-kr',
  'windows-1252',
  'windows-1251',
  'windows-1250'
] as const

export type MarkdownNoteLegacyEncoding = (typeof markdownNoteLegacyEncodings)[number]

export type MarkdownNoteFallbackEncodingMap = Partial<Record<number, MarkdownNoteLegacyEncoding>>

export class MarkdownNoteEncodingError extends Error {
  constructor(message = 'Markdown note requires an explicit legacy encoding') {
    super(message)
    this.name = 'MarkdownNoteEncodingError'
  }
}

export function isMarkdownNote(filename: string): boolean {
  const lowerName = filename.toLowerCase()
  return markdownNoteExtensions.some((extension) => lowerName.endsWith(extension))
}

/** Notes hides a whole subtree if any imported path component starts with a dot. */
export function visibleNoteImportName(name: string): string {
  return name.startsWith('.') ? `_${name}` : name
}

export function isMarkdownNoteLegacyEncoding(encoding: string): encoding is MarkdownNoteLegacyEncoding {
  return (markdownNoteLegacyEncodings as readonly string[]).includes(encoding)
}

/**
 * Decode UTF-8 and BOM-marked UTF-16 losslessly; require an explicit user-selected
 * legacy encoding before committing non-Unicode bytes.
 */
export function decodeMarkdownNote(bytes: Uint8Array, fallbackEncoding?: MarkdownNoteLegacyEncoding): string {
  let bomEncoding: 'utf-16le' | 'utf-16be' | null = null
  if (bytes[0] === 0xff && bytes[1] === 0xfe) bomEncoding = 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) bomEncoding = 'utf-16be'

  let content: string
  if (bomEncoding) {
    content = new TextDecoder(bomEncoding, { fatal: true }).decode(bytes)
  } else {
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      if (bytes.includes(0)) throw new Error('Unexpected NUL in Markdown note')
      if (!fallbackEncoding) throw new MarkdownNoteEncodingError()
      if (!isMarkdownNoteLegacyEncoding(fallbackEncoding)) {
        throw new MarkdownNoteEncodingError(`Unsupported Markdown note encoding: ${fallbackEncoding}`)
      }
      content = new TextDecoder(fallbackEncoding, { fatal: true }).decode(bytes)
    }
  }

  if (content.includes('\0')) throw new Error('Unexpected NUL in Markdown note')
  return content
}
