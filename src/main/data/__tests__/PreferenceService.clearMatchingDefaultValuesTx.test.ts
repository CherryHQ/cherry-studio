import { setupTestDatabase } from '@test-helpers/db'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'

import { preferenceTable } from '@data/db/schemas/preference'
import { PreferenceService } from '@main/data/PreferenceService'

vi.unmock('@main/data/PreferenceService')

describe('PreferenceService.clearMatchingDefaultValuesTx', () => {
  const dbh = setupTestDatabase()
  const clearMatchingDefaultValuesTx = PreferenceService.prototype.clearMatchingDefaultValuesTx

  it('clears only matching default-scope string preferences inside the transaction and returns cleared keys', async () => {
    await dbh.db.insert(preferenceTable).values([
      { scope: 'default', key: 'feature.paintings.default_model_id', value: 'dashscope::qwen-image-3.0-pro' },
      { scope: 'default', key: 'chat.context_settings.compress.model_id', value: 'openai::gpt-4o' },
      { scope: 'other', key: 'feature.paintings.default_model_id', value: 'dashscope::qwen-image-3.0-pro' }
    ])

    const cleared = dbh.db.transaction((tx) =>
      clearMatchingDefaultValuesTx(
        tx,
        ['chat.context_settings.compress.model_id', 'feature.paintings.default_model_id'],
        ['dashscope::qwen-image-3.0-pro']
      )
    )

    expect(cleared).toEqual(['feature.paintings.default_model_id'])
    expect(
      dbh.db
        .select({ value: preferenceTable.value })
        .from(preferenceTable)
        .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, 'feature.paintings.default_model_id')))
        .get()?.value
    ).toBeNull()
    expect(
      dbh.db
        .select({ value: preferenceTable.value })
        .from(preferenceTable)
        .where(
          and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, 'chat.context_settings.compress.model_id'))
        )
        .get()?.value
    ).toBe('openai::gpt-4o')
    expect(
      dbh.db
        .select({ value: preferenceTable.value })
        .from(preferenceTable)
        .where(and(eq(preferenceTable.scope, 'other'), eq(preferenceTable.key, 'feature.paintings.default_model_id')))
        .get()?.value
    ).toBe('dashscope::qwen-image-3.0-pro')
  })

  it('preserves exact string identity including trailing whitespace and rolls back with the enclosing transaction', async () => {
    await dbh.db.insert(preferenceTable).values({
      scope: 'default',
      key: 'feature.paintings.default_model_id',
      value: 'dashscope::qwen-image-3.0-pro '
    })

    const unmatched = dbh.db.transaction((tx) =>
      clearMatchingDefaultValuesTx(tx, ['feature.paintings.default_model_id'], ['dashscope::qwen-image-3.0-pro'])
    )
    expect(unmatched).toEqual([])

    expect(() =>
      dbh.db.transaction((tx) => {
        const cleared = clearMatchingDefaultValuesTx(
          tx,
          ['feature.paintings.default_model_id'],
          ['dashscope::qwen-image-3.0-pro ']
        )
        expect(cleared).toEqual(['feature.paintings.default_model_id'])
        throw new Error('force rollback')
      })
    ).toThrow('force rollback')

    expect(
      dbh.db
        .select({ value: preferenceTable.value })
        .from(preferenceTable)
        .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, 'feature.paintings.default_model_id')))
        .get()?.value
    ).toBe('dashscope::qwen-image-3.0-pro ')
  })
})
