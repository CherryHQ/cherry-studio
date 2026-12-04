import { MB } from './constants'

export const markdownNoteExtensions = ['.md', '.markdown']

export function isMarkdownNote(filename: string): boolean {
  const lowerName = filename.toLowerCase()
  return markdownNoteExtensions.some((extension) => lowerName.endsWith(extension))
}

/** Keep Unicode text lossless and only run charset detection for legacy note files. */
export async function decodeMarkdownNote(bytes: Uint8Array): Promise<string> {
  let encoding = 'utf-8'
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be'

  let content: string
  try {
    content = new TextDecoder(encoding, { fatal: true }).decode(bytes)
  } catch (error) {
    if (encoding !== 'utf-8') throw error
    const { analyse } = await import('chardet')
    const [best, runnerUp] = analyse(bytes.subarray(0, MB))
    if (!best || best.confidence < 50 || best.confidence === runnerUp?.confidence) throw error
    content = new TextDecoder(best.name, { fatal: true }).decode(bytes)
  }
  if (content.includes('\0')) throw new Error('Unexpected NUL in Markdown note')
  return content
}
