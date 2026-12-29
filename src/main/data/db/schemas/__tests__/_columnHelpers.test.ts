import { getTableConfig, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { describe, expect, it } from 'vitest'

import { orderKeyColumns, orderKeyIndex, safeJsonText, scopedOrderKeyIndex } from '../_columnHelpers'

// Build a minimal table using all order-key helpers so the produced
// indexes/columns can be asserted on via drizzle's getTableConfig.
const fixtureTable = sqliteTable(
  'fx_helper',
  {
    id: text().primaryKey(),
    // Scope column used by scopedOrderKeyIndex below.
    providerId: text('provider_id').notNull(),
    ...orderKeyColumns
  },
  (t) => [orderKeyIndex('fx_helper')(t), scopedOrderKeyIndex('fx_helper', 'providerId')(t)]
)

describe('_columnHelpers order key helpers', () => {
  describe('orderKeyColumns', () => {
    it('produces a NOT NULL text column named order_key under the `orderKey` property', () => {
      const { columns } = getTableConfig(fixtureTable)
      const col = columns.find((c) => c.name === 'order_key')
      expect(col).toBeDefined()
      expect(col!.notNull).toBe(true)
      expect(col!.dataType).toBe('string')
    })
  })

  describe('orderKeyIndex', () => {
    it('names the index `<table>_order_key_idx` and targets order_key', () => {
      const { indexes } = getTableConfig(fixtureTable)
      const idx = indexes.find((i) => i.config.name === 'fx_helper_order_key_idx')
      expect(idx).toBeDefined()
      const colNames = idx!.config.columns.map((c) => (c as { name: string }).name)
      expect(colNames).toEqual(['order_key'])
    })
  })

  describe('scopedOrderKeyIndex', () => {
    it('snake_cases the camelCase scope property only in the index NAME, and orders columns (scope, order_key)', () => {
      // Property in TS is `providerId`; index name uses snake_case `provider_id`.
      const { indexes } = getTableConfig(fixtureTable)
      const idx = indexes.find((i) => i.config.name === 'fx_helper_provider_id_order_key_idx')
      expect(idx).toBeDefined()
      const colNames = idx!.config.columns.map((c) => (c as { name: string }).name)
      // Column order matters: scope first, then order_key (for (scope, order_key) B-tree scans).
      expect(colNames).toEqual(['provider_id', 'order_key'])
    })
  })
})

describe('safeJsonText', () => {
  const jsonTable = sqliteTable('fx_json', {
    id: text().primaryKey(),
    payload: safeJsonText<{ ok: boolean }>()
  })

  it('uses SQL text type and preserves round-trip JSON serialization', () => {
    const { columns } = getTableConfig(jsonTable)
    const col = columns.find((c) => c.name === 'payload')
    expect(col).toBeDefined()
    expect(col!.getSQLType()).toBe('text')
    expect(col!.mapToDriverValue({ ok: true })).toBe('{"ok":true}')
    expect(col!.mapToDriverValue(null)).toBeNull()
    expect(col!.mapFromDriverValue('{"ok":true}')).toEqual({ ok: true })
  })

  it('returns null instead of throwing on empty, whitespace, or truncated JSON text', () => {
    const { columns } = getTableConfig(jsonTable)
    const col = columns.find((c) => c.name === 'payload')!
    expect(col.mapFromDriverValue(null)).toBeNull()
    expect(col.mapFromDriverValue('')).toBeNull()
    expect(col.mapFromDriverValue('   ')).toBeNull()
    expect(col.mapFromDriverValue('{truncated')).toBeNull()
  })
})
