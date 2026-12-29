import { describe, expect, it } from 'vitest'

import { isHttpUrl } from '../httpUrl'
import { sanitizeUrl } from '../url'

describe('sanitizeUrl', () => {
  it('preserves the target of Unicode and escaped paths and fragments', () => {
    const url = 'https://docs.example/指南/Release%20Notes/C%23#第一章'
    expect(sanitizeUrl(url)).toBe(new URL(url).href)
  })

  it('keeps encoded separators and literal percent escapes distinct from query parameters', () => {
    const url = 'https://docs.example/a%2Fb/%2520?name=%2520#part%20one'
    expect(sanitizeUrl(url)).toBe(url)
  })

  it('still rejects non-HTTP links', () => {
    expect(() => sanitizeUrl('file:///tmp/report')).toThrow()
  })
})

describe('isHttpUrl', () => {
  it('returns true for valid http and https URLs', () => {
    expect(isHttpUrl('https://example.com')).toBe(true)
    expect(isHttpUrl('http://localhost:3000/path?q=1')).toBe(true)
  })

  it('returns false for invalid or unsupported URLs', () => {
    expect(isHttpUrl('file:///tmp/test.txt')).toBe(false)
    expect(isHttpUrl('notaurl')).toBe(false)
    expect(isHttpUrl('')).toBe(false)
  })

  // A bare host is the shape a model actually tends to emit for web_fetch, and the one that used to
  // pass the tool schema and resurface downstream as a phantom network error.
  it('returns false for a scheme-less host', () => {
    expect(isHttpUrl('example.com')).toBe(false)
    expect(isHttpUrl('//example.com')).toBe(false)
  })
})
