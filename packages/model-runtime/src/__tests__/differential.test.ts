import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { describe, expect, it } from 'vitest'

import { deepEqual, sha256Hex, utf8ByteLength } from '../wire'

describe('Node-native differential parity', () => {
  it('matches node:crypto SHA-256 across block boundaries and Unicode', () => {
    const inputs = [
      '',
      'a',
      'abc',
      'hello world',
      '中文字符与边界测试',
      '🚀🎉👍🏽 surrogate \uD83D\uDE80',
      'x'.repeat(55),
      'x'.repeat(56),
      'x'.repeat(63),
      'x'.repeat(64),
      'x'.repeat(127),
      'x'.repeat(128),
      'cherry-studio-model-runtime-'.repeat(400)
    ]

    for (const input of inputs) {
      const expected = createHash('sha256').update(input, 'utf8').digest('hex')
      expect(sha256Hex(input)).toBe(expected)
    }
  })

  it('matches Buffer.byteLength across ASCII, multibyte UTF-8, surrogate pairs, and lone surrogates', () => {
    const inputs = [
      '',
      'ascii-only-text',
      'café',
      '中文字节长度',
      '🚀✨👩🏽‍💻',
      '\uD800',
      '\uDFFF',
      `prefix-\uD800-mid-\uDFFF-suffix`,
      '\uD83D\uD83D\uDE80'
    ]

    for (const input of inputs) {
      expect(utf8ByteLength(input)).toBe(Buffer.byteLength(input, 'utf8'))
    }
  })

  it('matches node:util isDeepStrictEqual across primitives, key order, typed arrays, builtins, prototypes, and cycles', () => {
    class BoxA {
      constructor(readonly x: number) {}
    }
    class BoxB {
      constructor(readonly x: number) {}
    }

    const cycleA: Record<string, unknown> = { id: 1 }
    cycleA.self = cycleA
    const cycleB: Record<string, unknown> = { id: 1 }
    cycleB.self = cycleB
    const cycleDiff: Record<string, unknown> = { id: 2 }
    cycleDiff.self = cycleDiff

    const u8A = new Uint8Array([1, 2, 3, 4]).subarray(1, 3)
    const u8B = new Uint8Array([9, 2, 3, 9]).subarray(1, 3)
    const i32 = new Int32Array([2, 3])

    const rxAdvanced = /x/g
    rxAdvanced.test('x')
    const rxFresh = /x/g

    const pairs: Array<[unknown, unknown]> = [
      [Number.NaN, Number.NaN],
      [+0, -0],
      [0, 0],
      [null, undefined],
      [1n, 1n],
      ['abc', 'abc'],
      [
        { a: 1, b: [2, 3] },
        { b: [2, 3], a: 1 }
      ],
      [{ a: undefined }, {}],
      [
        [1, { nested: true }],
        [1, { nested: true }]
      ],
      [new Date(1700000000000), new Date(1700000000000)],
      [new Date(Number.NaN), new Date(Number.NaN)],
      [new Date(1), new Date(2)],
      [/abc/gi, /abc/gi],
      [/abc/g, /abc/i],
      [rxAdvanced, rxFresh],
      [new URL('https://cherry-ai.com/v1?a=1'), new URL('https://cherry-ai.com/v1?a=1')],
      [u8A, u8B],
      [u8A, i32],
      [new BoxA(1), new BoxA(1)],
      [new BoxA(1), new BoxB(1)],
      [new BoxA(1), { x: 1 }],
      [cycleA, cycleB],
      [cycleA, cycleDiff]
    ]

    for (const [left, right] of pairs) {
      expect(deepEqual(left, right)).toBe(isDeepStrictEqual(left, right))
    }
  })
})
