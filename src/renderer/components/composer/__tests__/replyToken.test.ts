import { describe, expect, it } from 'vitest'

import { formatReplyTokenPromptText, parseReplyTokenPromptText } from '../replyToken'

describe('reply token prompt text', () => {
  it('round-trips a quote and multi-line reply without touching either text', () => {
    const quote = 'Selected <message> text\nwith lines'
    const reply = '  first line\n\nsecond line\n'

    const promptText = formatReplyTokenPromptText(quote, reply)

    expect(promptText).toBe(
      '<blockquote>\n\nSelected <message> text\nwith lines\n</blockquote>\n  first line\n\nsecond line\n'
    )
    expect(parseReplyTokenPromptText(quote, promptText)).toEqual({ quote, reply })
  })

  it('falls back to the raw description when a legacy prompt has no reply suffix', () => {
    expect(parseReplyTokenPromptText('Selected text', '<blockquote>\n\nSelected text\n</blockquote>')).toEqual({
      quote: 'Selected text',
      reply: ''
    })
  })

  it('parses the blockquote when description is missing', () => {
    expect(parseReplyTokenPromptText(undefined, '<blockquote>\n\nSelected text\n</blockquote>\nReply text')).toEqual({
      quote: 'Selected text',
      reply: 'Reply text'
    })
    expect(parseReplyTokenPromptText(undefined, undefined)).toBeUndefined()
  })
})
