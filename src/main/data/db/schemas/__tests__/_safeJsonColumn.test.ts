import { getTableConfig, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  captureMalformedJsonReads,
  isNullablePlainJsonObject,
  isPlainJsonObject,
  safeJsonText,
  setMalformedJsonReadListener
} from '../_safeJsonColumn'
import { agentSessionMessageTable } from '../agentSessionMessage'

const fixtureTable = sqliteTable('fx_safe_json', {
  id: text().primaryKey(),
  data: safeJsonText<Record<string, unknown>>({
    table: 'fx_safe_json',
    column: 'data',
    fallback: () => ({}),
    validate: isPlainJsonObject
  }).notNull(),
  optionalMeta: safeJsonText<Record<string, unknown> | null>({
    table: 'fx_safe_json',
    column: 'optional_meta',
    fallback: () => null,
    validate: isNullablePlainJsonObject
  })
})

describe('_safeJsonColumn', () => {
  afterEach(() => {
    setMalformedJsonReadListener(null)
  })

  it('round-trips valid JSON objects cleanly', () => {
    const encoded = fixtureTable.data.mapToDriverValue({ ok: true, count: 2 })
    expect(encoded).toBe('{"ok":true,"count":2}')
    expect(fixtureTable.data.mapFromDriverValue(encoded)).toEqual({ ok: true, count: 2 })
    expect(fixtureTable.optionalMeta.mapFromDriverValue('null')).toBeNull()
  })

  it('falls back safely on truncated, empty, non-object, and non-string values', () => {
    const listener = vi.fn()
    setMalformedJsonReadListener(listener)

    expect(fixtureTable.data.mapFromDriverValue('{"inputTokens":')).toEqual({})
    expect(fixtureTable.data.mapFromDriverValue('')).toEqual({})
    expect(fixtureTable.data.mapFromDriverValue('[]')).toEqual({})
    expect(fixtureTable.data.mapFromDriverValue('123')).toEqual({})
    expect(fixtureTable.data.mapFromDriverValue('null')).toEqual({})
    expect(fixtureTable.data.mapFromDriverValue(123)).toEqual({})
    expect(fixtureTable.optionalMeta.mapFromDriverValue('{"id":')).toBeNull()
    expect(fixtureTable.optionalMeta.mapFromDriverValue('[]')).toBeNull()

    expect(listener.mock.calls.map(([event]) => [event.column, event.reason])).toEqual([
      ['data', 'syntax-error'],
      ['data', 'syntax-error'],
      ['data', 'invalid-type'],
      ['data', 'invalid-type'],
      ['data', 'invalid-type'],
      ['data', 'non-string-value'],
      ['optional_meta', 'syntax-error'],
      ['optional_meta', 'invalid-type']
    ])
  })

  it('captures malformed read events without invoking default listener and forwards on error', () => {
    const listener = vi.fn()
    setMalformedJsonReadListener(listener)

    const { result, events } = captureMalformedJsonReads(() => {
      return fixtureTable.data.mapFromDriverValue('{"broken":')
    })
    expect(result).toEqual({})
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ table: 'fx_safe_json', column: 'data', reason: 'syntax-error' })
    expect(listener).not.toHaveBeenCalled()

    expect(() =>
      captureMalformedJsonReads(() => {
        fixtureTable.data.mapFromDriverValue('{"broken":')
        throw new Error('boom')
      })
    ).toThrow('boom')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ column: 'data', reason: 'syntax-error' }))

    // Nested capture keeps inner events separate from the outer capture.
    const outer = captureMalformedJsonReads(() => {
      const inner = captureMalformedJsonReads(() => fixtureTable.optionalMeta.mapFromDriverValue('[]'))
      expect(inner.events).toHaveLength(1)
      return fixtureTable.data.mapFromDriverValue('')
    })
    expect(outer.events).toHaveLength(1)
    expect(outer.events[0]).toMatchObject({ column: 'data', reason: 'syntax-error' })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('keeps agent_session_message JSON columns as SQLite text with expected names and nullability', () => {
    const { columns } = getTableConfig(agentSessionMessageTable)
    const byName = new Map(columns.map((col) => [col.name, col]))
    const expected = [
      { property: 'data', keyAsName: true, notNull: true },
      { property: 'messageSnapshot', keyAsName: true, notNull: false },
      { property: 'stats', keyAsName: true, notNull: false },
      { property: 'delivery', keyAsName: true, notNull: false }
    ]
    for (const spec of expected) {
      const col = byName.get(spec.property)
      expect(col).toBeDefined()
      expect(col!.getSQLType()).toBe('text')
      expect(col!.notNull).toBe(spec.notNull)
      expect(col!.keyAsName).toBe(spec.keyAsName)
    }
  })
})
