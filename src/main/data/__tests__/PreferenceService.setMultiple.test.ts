import { setupTestDatabase } from '@test-helpers/db'
import { inArray } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceTable } from '@data/db/schemas/preference'
import { BaseService } from '@main/core/lifecycle'

vi.unmock('@main/data/PreferenceService')

const FIRST_NULLABLE_KEY = 'chat.default_model_id' as const
const SECOND_NULLABLE_KEY = 'data.export.markdown.path' as const

describe('PreferenceService.setMultiple', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    BaseService.resetInstances()
    dbh.db
      .insert(preferenceTable)
      .values([
        { scope: 'default', key: FIRST_NULLABLE_KEY, value: 'first' },
        { scope: 'default', key: SECOND_NULLABLE_KEY, value: 'second' }
      ])
      .run()
  })

  it('accepts null values for nullable preference keys', async () => {
    const { PreferenceService } = await import('../PreferenceService')
    const service = new PreferenceService()
    await service._doInit()

    await service.setMultiple({
      [FIRST_NULLABLE_KEY]: null,
      [SECOND_NULLABLE_KEY]: null
    })

    const rows = dbh.db
      .select({ key: preferenceTable.key, value: preferenceTable.value })
      .from(preferenceTable)
      .where(inArray(preferenceTable.key, [FIRST_NULLABLE_KEY, SECOND_NULLABLE_KEY]))
      .all()
    expect(Object.fromEntries(rows.map(({ key, value }) => [key, value]))).toEqual({
      [FIRST_NULLABLE_KEY]: null,
      [SECOND_NULLABLE_KEY]: null
    })
  })
})

describe('profile identity', () => {
  const dbh = setupTestDatabase()
  it('reuses one preference across launches without exposing the local seed or changing a legacy UUID', async () => {
    const { application } = await import('@application')
    const db = application.get('DbService')
    const { PreferenceService } = await import('../PreferenceService')
    const key = 'app.user.id'
    dbh.db.insert(preferenceTable).values({ scope: 'default', key, value: '' }).run()
    const boot = async (fresh: boolean) => {
      BaseService.resetInstances()
      Object.defineProperty(db, 'createdProfile', { configurable: true, value: fresh })
      const svc = new PreferenceService()
      await svc._doInit()
      return svc
    }
    try {
      const first = await boot(true)
      const publicID = first.get(key)
      const capability = first.installationId('experiment/cherrystudio.onboarding-login')
      expect(publicID).toMatch(/^[0-9a-f-]{36}$/)
      expect(capability).toMatch(/^[0-9a-f-]{36}$/)
      expect(capability).not.toBe(publicID)
      expect(capability).not.toBe(first.installationId('experiment/cherrystudio.other'))
      const row = dbh.db
        .select()
        .from(preferenceTable)
        .all()
        .find((r) => r.key === key)
      expect(row?.value).not.toBe(publicID)
      expect(row?.value).not.toBe(capability)
      const restart = await boot(false)
      expect(restart.get(key)).toBe(publicID)
      expect(restart.installationId('experiment/cherrystudio.onboarding-login')).toBe(capability)
      const old = crypto.randomUUID()
      dbh.db
        .update(preferenceTable)
        .set({ value: old })
        .where(inArray(preferenceTable.key, [key]))
        .run()
      const upgraded = await boot(false)
      expect(upgraded.get(key)).toBe(old)
      expect(upgraded.installationId('experiment/cherrystudio.onboarding-login')).toBeUndefined()
    } finally {
      Reflect.deleteProperty(db, 'createdProfile')
    }
  })
})
