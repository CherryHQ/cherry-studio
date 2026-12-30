import { formatQuotedText } from '@renderer/utils/formats'

export const QUOTE_TOOLTIP_CONTENT_CLASS_NAME = 'max-w-[min(32rem,calc(100vw-2rem))]'
export const QUOTE_TOOLTIP_BODY_CLASS_NAME =
  'whitespace-pre-wrap text-left overflow-hidden [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:4]'

const QUOTE_PREVIEW_EDGE_CHARS = 120
const QUOTE_PREVIEW_EDGE_LINES = 3

const BLOCKQUOTE_TRAILING_NEWLINE_PATTERN = /(<\/blockquote>)\n$/
const BLOCKQUOTE_PROMPT_PATTERN = /^<blockquote>\n\n([\s\S]*)\n<\/blockquote>$/

export function formatQuoteTooltipContent(content: string | null | undefined): string | undefined {
  return content || undefined
}

export function getQuoteTooltipContent(description: string | null | undefined, promptText: string | null | undefined) {
  const content = description || promptText
  if (!content) return undefined

  return formatQuoteTooltipContent(content.replace(BLOCKQUOTE_PROMPT_PATTERN, '$1'))
}

/** Shortens a long quote from the middle, so the hover preview shows where the passage starts and ends. */
export function truncateQuoteMiddle(content: string): string {
  const lines = content.split('\n').filter((line) => line.trim())
  const chars = Array.from(content)
  if (lines.length <= QUOTE_PREVIEW_EDGE_LINES * 2 && chars.length <= QUOTE_PREVIEW_EDGE_CHARS * 2) return content

  const head = Array.from(lines.slice(0, QUOTE_PREVIEW_EDGE_LINES).join('\n')).slice(0, QUOTE_PREVIEW_EDGE_CHARS)
  const tail = Array.from(lines.slice(-QUOTE_PREVIEW_EDGE_LINES).join('\n')).slice(-QUOTE_PREVIEW_EDGE_CHARS)
  return `${head.join('').trimEnd()}\n…\n${tail.join('').trimStart()}`
}

export function normalizeQuoteTokenPromptText(content: string): string {
  return content.replace(BLOCKQUOTE_TRAILING_NEWLINE_PATTERN, '$1')
}

export function formatQuoteTokenPromptText(content: string): string {
  return normalizeQuoteTokenPromptText(formatQuotedText(content))
}
