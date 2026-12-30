import { describe, expect, it } from 'vitest'

import { safeSerialize } from '../serialize'

describe('safeSerialize', () => {
  it.each(['serialize', 'omit', 'error'] as const)('preserves shared objects and arrays in %s mode', (onError) => {
    const detail = { message: 'details' }
    const items = [detail]

    expect(safeSerialize({ detail, first: items, second: items }, { onError, pretty: false })).toBe(
      '{"detail":{"message":"details"},"first":[{"message":"details"}],"second":[{"message":"details"}]}'
    )
  })

  it('preserves shared children when a bigint forces lenient serialization', () => {
    const child = { message: 'details' }
    const value = { first: child, second: child, offset: 42n }

    expect(safeSerialize(value, { pretty: false })).toBe(
      '{"first":{"message":"details"},"second":{"message":"details"},"offset":"42"}'
    )
  })

  it('expands a shared map on each branch and marks only back references through a set', () => {
    const links = new Set<unknown>()
    const node = new Map([['links', links]])
    links.add(node)

    expect(safeSerialize([node, node, links], { pretty: false })).toBe(
      '[{"links":["[Circular]"]},{"links":["[Circular]"]},[{"links":"[Circular]"}]]'
    )
  })

  it('preserves large integers as decimal strings in lenient mode', () => {
    const value = { cause: { offset: 9_007_199_254_740_993n } }

    expect(safeSerialize(value, { pretty: false })).toBe('{"cause":{"offset":"9007199254740993"}}')
    expect(safeSerialize(value, { onError: 'omit' })).toBeNull()
    expect(() => safeSerialize(value, { onError: 'error' })).toThrow(TypeError)
  })

  it('still handles true cycles according to the selected mode', () => {
    const value: Record<string, unknown> = { message: 'details' }
    value.self = value

    expect(safeSerialize(value, { pretty: false })).toBe('{"message":"details","self":"[Circular]"}')
    expect(safeSerialize(value, { onError: 'omit' })).toBeNull()
    expect(() => safeSerialize(value, { onError: 'error' })).toThrow(TypeError)
  })

  it('omits undefined like JSON.stringify instead of emitting "[undefined]" (#19254)', () => {
    expect(safeSerialize({ a: undefined, b: 1 }, { pretty: false })).toBe('{"b":1}')
    expect(safeSerialize({ user: undefined, max_tokens: undefined, messages: [] }, { pretty: false })).toBe(
      '{"messages":[]}'
    )
    expect(safeSerialize([undefined], { pretty: false })).toBe('[null]')
    expect(safeSerialize(undefined)).toBeNull()
  })
})
