import { formatQuoteTokenPromptText } from './quoteToken'

const REPLY_PROMPT_PATTERN = /^<blockquote>\n\n([\s\S]*?)\n<\/blockquote>(?:\n([\s\S]*))?$/

export interface ReplyTokenContent {
  quote: string
  reply: string
}

export function formatReplyTokenPromptText(quote: string, reply: string): string {
  return `${formatQuoteTokenPromptText(quote)}\n${reply}`
}

export function parseReplyTokenPromptText(
  description: string | null | undefined,
  promptText: string | null | undefined
): ReplyTokenContent | undefined {
  if (!description && !promptText) return undefined

  if (description && promptText) {
    const prefix = `${formatQuoteTokenPromptText(description)}\n`
    if (promptText.startsWith(prefix)) {
      return { quote: description, reply: promptText.slice(prefix.length) }
    }
  }

  const match = promptText?.match(REPLY_PROMPT_PATTERN)
  if (match) return { quote: match[1], reply: match[2] ?? '' }

  return { quote: description ?? promptText ?? '', reply: '' }
}
