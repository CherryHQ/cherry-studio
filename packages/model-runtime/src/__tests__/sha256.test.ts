import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { sha256Hex } from '../wire/sha256'

function nodeSha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

describe('sha256Hex', () => {
  it('matches NIST FIPS 180-4 test vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
    )
  })

  it('matches node:crypto createHash across multi-block ASCII, UTF-8, and serialized route tuples', () => {
    const samples = [
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(64),
      'a'.repeat(512),
      '中文消息与表情符號 🚀✨',
      JSON.stringify([
        'conn-1',
        'openai-responses',
        'azure',
        'gpt-5',
        'https://example.openai.azure.com',
        '/openai/v1',
        '2025-04-01-preview',
        null,
        null
      ])
    ]

    for (const sample of samples) {
      expect(sha256Hex(sample)).toBe(nodeSha256(sample))
    }
  })

  it('matches the fallback UTF-8 encoder path when TextEncoder is unavailable', () => {
    const original = globalThis.TextEncoder
    // @ts-expect-error test fallback encoder when TextEncoder is absent
    globalThis.TextEncoder = undefined
    try {
      const sample = 'Hello 世界 🚀'
      expect(sha256Hex(sample)).toBe(nodeSha256(sample))
    } finally {
      globalThis.TextEncoder = original
    }
  })
})
