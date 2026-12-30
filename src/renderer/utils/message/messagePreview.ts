/** First meaningful line of message text, stripped of simple Markdown wrappers. */
export function extractMessagePreview(text: string | undefined): string | undefined {
  if (!text) return undefined
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const cleaned = trimmed
      .replace(/^(?:#{1,6}\s+|>\s+|[-*+]\s+)/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/`+([^`]*)`+/g, '$1')
      .replace(/(\*\*|__)(.*?)\1/g, '$2')
      .trim()
    if (cleaned) return cleaned
  }
  return undefined
}
