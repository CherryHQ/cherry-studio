import { describe, expect, it } from 'vitest'

import { utf8ByteLength } from '../wire/utf8'

describe('utf8ByteLength', () => {
  it('matches Buffer.byteLength across ASCII, CJK, emoji, and surrogate boundaries', () => {
    const samples = ['', 'hello world', '你好世界', '🎮✨🚀', 'abc中文123🎮']
    for (const sample of samples) {
      expect(utf8ByteLength(sample)).toBe(Buffer.byteLength(sample, 'utf8'))
    }
  })

  it('matches the fallback path when TextEncoder is unavailable', () => {
    const original = globalThis.TextEncoder
    // @ts-expect-error test fallback UTF-8 counter without TextEncoder
    globalThis.TextEncoder = undefined
    try {
      for (const sample of ['', 'ascii', 'éè', '你好', '🎮', 'a\uD800b']) {
        expect(utf8ByteLength(sample)).toBe(Buffer.byteLength(sample, 'utf8'))
      }
    } finally {
      globalThis.TextEncoder = original
    }
  })
})
