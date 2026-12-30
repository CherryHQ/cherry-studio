import { describe, expect, it } from 'vitest'

import { truncateQuoteMiddle } from '../quoteToken'

describe('truncateQuoteMiddle', () => {
  it('keeps a quote that fits unchanged, including its paragraph breaks', () => {
    const quote = 'First paragraph.\n\nSecond paragraph.'
    expect(truncateQuoteMiddle(quote)).toBe(quote)
  })

  it('keeps the beginning and end of a long single paragraph', () => {
    const quote = `START${'字'.repeat(400)}END`
    const preview = truncateQuoteMiddle(quote)
    expect(preview).toMatch(/^START字+\n…\n字+END$/)
    expect(preview.length).toBeLessThan(quote.length)
  })

  it('keeps the first and last lines of a quote with many short lines', () => {
    const quote = Array.from({ length: 20 }, (_, index) => `item ${index + 1}`).join('\n')
    expect(truncateQuoteMiddle(quote)).toBe('item 1\nitem 2\nitem 3\n…\nitem 18\nitem 19\nitem 20')
  })

  it('does not split an emoji at the cut', () => {
    expect(truncateQuoteMiddle('😀'.repeat(300))).toBe(`${'😀'.repeat(120)}\n…\n${'😀'.repeat(120)}`)
  })
})
