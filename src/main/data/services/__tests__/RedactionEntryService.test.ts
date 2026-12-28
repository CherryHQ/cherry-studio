import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it, vi } from 'vitest'

import { redactionHandlers } from '@data/api/handlers/redaction'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { applyMigrations } from '@data/db/applyMigrations'
import { preferenceTable } from '@data/db/schemas/preference'
import { redactionRuleTable, redactionWhitelistTable } from '@data/db/schemas/redactionEntry'
import { redactionEntryService as service } from '@data/services/RedactionEntryService'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'

vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: vi.fn() }))

const key = 'feature.redaction.settings'
const preferences = { ...DefaultPreferences.default[key], enabled: true, exemptProviderIds: ['local'] }
const rule = { name: 'Project', pattern: ' project ', isRegex: false, category: 'custom', enabled: false } as const
const item = { id: 'existing', value: 'sample', note: 'keep', createdAt: 123 }

describe('redaction policy upgrade', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0069_redaction_entries' })

  it('moves populated records in original order exactly once and keeps only settings in preferences', () => {
    const customRules = [
      { ...rule, id: 'z' },
      { ...rule, id: 'a', enabled: true }
    ]
    dbh.db
      .insert(preferenceTable)
      .values({ key, value: { ...preferences, customRules, whitelist: [item] } })
      .run()
    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))
    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))
    expect(dbh.db.select().from(redactionRuleTable).orderBy(redactionRuleTable.position).all()).toMatchObject(
      customRules
    )
    expect(dbh.db.select().from(redactionWhitelistTable).all()).toMatchObject([item])
    expect(dbh.db.select().from(preferenceTable).get()?.value).toEqual(preferences)
  })
})

describe('redaction policy rollback', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0070_migrate_redaction_entries' })

  it('rolls back earlier inserts and keeps the original preference if a record conflicts', () => {
    const value = {
      ...preferences,
      customRules: [{ ...rule, id: 'one' }],
      whitelist: [item, { ...item, id: 'another' }]
    }
    dbh.db.insert(preferenceTable).values({ key, value }).run()
    expect(() => applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))).toThrow()
    expect(dbh.db.select().from(redactionRuleTable).all()).toEqual([])
    expect(dbh.db.select().from(redactionWhitelistTable).all()).toEqual([])
    expect(dbh.db.select().from(preferenceTable).get()?.value).toEqual(value)
  })
})

describe('RedactionEntryService', () => {
  const dbh = setupTestDatabase()

  it('reuses the detector snapshot until commit, refreshes the DataApi view and sends no original values', async () => {
    const empty = service.getEntries()
    expect(service.getEntries()).toBe(empty)
    service.addRule(rule)
    service.addWhitelistItem(item.value, item.note)
    const snapshot = service.getEntries()
    expect(snapshot.customRules).toMatchObject([rule])
    expect(snapshot.whitelist).toMatchObject([{ value: item.value, note: item.note }])
    service.addWhitelistItem(item.value)
    expect(service.getEntries()).toBe(snapshot)
    service.toggleRule(snapshot.customRules[0].id, true)
    expect(snapshot.customRules[0].enabled).toBe(false)
    expect(await redactionHandlers['/redaction/entries'].GET({})).toMatchObject({ customRules: [{ enabled: true }] })
    service.removeRule(snapshot.customRules[0].id)
    service.removeWhitelistItem(snapshot.whitelist[0].id)
    expect(service.getEntries()).toEqual(empty)
    expect(dbh.db.select().from(preferenceTable).all()).toEqual([])
    expect(vi.mocked(notifyDataApiDataChange).mock.calls).toEqual(Array(5).fill([[{ endpoint: '/redaction/entries' }]]))
  })
})
