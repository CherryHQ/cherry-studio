export const markdownNoteExtensions = ['.md', '.markdown']

export function isMarkdownNote(filename: string): boolean {
  const lowerName = filename.toLowerCase()
  return markdownNoteExtensions.some((extension) => lowerName.endsWith(extension))
}
