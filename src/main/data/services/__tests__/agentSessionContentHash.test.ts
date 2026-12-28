import { describe, expect, it } from 'vitest'

import { hashJsonValue } from '@data/services/agentSessionContentHash'

describe('agentSessionContentHash', () => {
  it('produces deterministic 64-character SHA-256 digests', () => {
    const first = hashJsonValue({ session: 's1', rows: [{ id: 'm1', text: 'hello' }] })
    const second = hashJsonValue({ session: 's1', rows: [{ id: 'm1', text: 'hello' }] })
    expect(first).toMatch(/^[a-f0-9]{64}$/)
    expect(second).toBe(first)
  })

  it('prevents boundary and type collisions', () => {
    expect(hashJsonValue(['ab', 'c'])).not.toBe(hashJsonValue(['a', 'bc']))
    expect(hashJsonValue({ ab: 'c' })).not.toBe(hashJsonValue({ a: 'bc' }))

    const distinct = [{}, [], null, undefined, '', 0, '0', false]
    const digests = distinct.map((value) => hashJsonValue(value))
    expect(new Set(digests).size).toBe(distinct.length)
  })

  it('matches JSON.stringify semantics for omitted, sparse, numeric, and toJSON values', () => {
    expect(hashJsonValue({ a: 1, b: undefined })).toBe(hashJsonValue({ a: 1 }))
    expect(hashJsonValue({ a: 1, b: () => undefined })).toBe(hashJsonValue({ a: 1 }))
    expect(hashJsonValue({ a: 1, b: Symbol('s') })).toBe(hashJsonValue({ a: 1 }))
    expect(hashJsonValue({ a: 1, b: null })).not.toBe(hashJsonValue({ a: 1 }))

    expect(hashJsonValue([1, undefined, 3])).toBe(hashJsonValue([1, null, 3]))
    // oxlint-disable-next-line no-sparse-arrays
    expect(hashJsonValue([1, , 3])).toBe(hashJsonValue([1, null, 3]))

    expect(hashJsonValue(Number.NaN)).toBe(hashJsonValue(null))
    expect(hashJsonValue(Number.POSITIVE_INFINITY)).toBe(hashJsonValue(null))
    expect(hashJsonValue(Number.NEGATIVE_INFINITY)).toBe(hashJsonValue(null))
    expect(hashJsonValue(-0)).toBe(hashJsonValue(0))

    const date = new Date('2026-12-28T00:00:00.000Z')
    expect(hashJsonValue(date)).toBe(hashJsonValue(date.toISOString()))

    const omitted = { toJSON: () => undefined }
    expect(hashJsonValue({ a: 1, b: omitted })).toBe(hashJsonValue({ a: 1 }))
    expect(hashJsonValue([omitted])).toBe(hashJsonValue([null]))
  })

  it('hashes quote-heavy and newline-heavy payloads exceeding V8 string length limit', () => {
    const chunkBytes = 4 * 1024 * 1024
    const quoteChunk = '"'.repeat(chunkBytes)
    const newlineChunk = '\n'.repeat(chunkBytes)
    const payload = [
      ...Array.from({ length: 35 }, () => ({ content: quoteChunk })),
      ...Array.from({ length: 35 }, () => ({ content: newlineChunk }))
    ]

    expect(() => JSON.stringify(payload)).toThrow(RangeError)

    const initial = hashJsonValue(payload)
    expect(initial).toMatch(/^[a-f0-9]{64}$/)
    expect(hashJsonValue(payload)).toBe(initial)

    const mutated = [...payload]
    mutated[0] = { content: `${quoteChunk.slice(0, -1)}x` }
    expect(hashJsonValue(mutated)).not.toBe(initial)
  })
})
