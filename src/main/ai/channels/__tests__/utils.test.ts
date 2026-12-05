import { describe, expect, it } from 'vitest'

import { splitMarkdownMessage, splitMessage } from '../utils'

// Matches a lone surrogate: a high surrogate not followed by a low one, or a
// low surrogate not preceded by a high one.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

describe('splitMessage', () => {
  it('returns the text unchanged when it fits', () => {
    expect(splitMessage('hello 😀', 100)).toEqual(['hello 😀'])
  })

  it.each([
    'if ready:\n    activate()',
    'settings:\r\n  timeout: 30',
    'first paragraph\n\n\tsecond paragraph',
    '0123456789    indented line'
  ])('preserves separators and indentation when splitting %j', (text) => {
    const chunks = splitMessage(text, 10)
    expect(chunks.join('')).toBe(text)
    expect(chunks.every((chunk) => chunk.length <= 10 && chunk.trim().length > 0)).toBe(true)
  })

  it('does not send standalone blank chunks when whitespace exceeds the message limit', () => {
    const chunks = splitMessage(`a${' '.repeat(25)}b`, 10)
    expect(chunks).toHaveLength(2)
    expect(chunks.every((chunk) => chunk.trim().length > 0 && chunk.length <= 10)).toBe(true)
  })

  it('does not split a surrogate pair when falling back to a hard cut', () => {
    // CJK text has no spaces, so the hard-cut fallback is the only option. Place
    // an emoji straddling the limit (9 CJK chars = indices 0-8, emoji at 9-10).
    const text = '字'.repeat(9) + '😀' + '文'.repeat(20)
    const chunks = splitMessage(text, 10)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(LONE_SURROGATE.test(chunk)).toBe(false)
    }
    // The emoji stays whole and is carried into the next chunk.
    expect(chunks[0]).toBe('字'.repeat(9))
    expect(chunks.join('')).toContain('😀')
  })
})

it.each([2000, 4000])('keeps fenced Python indented across %i-character messages', (limit) => {
  const lines = '    print("hello")\n'.repeat(320)
  const block = '```python\ndef hello():\n\n' + lines + '```'
  const chunks = splitMarkdownMessage(block, limit)
  expect(chunks.length).toBeGreaterThan(1)
  for (const chunk of chunks) {
    expect(chunk.length).toBeLessThanOrEqual(limit)
    expect(chunk).toMatch(/^```(?:python)?\n[\s\S]*\n```$/)
  }
  expect(chunks.map((chunk) => chunk.replace(/^```(?:python)?\n/, '').slice(0, -3)).join('')).toBe(
    'def hello():\n\n' + lines
  )
})
