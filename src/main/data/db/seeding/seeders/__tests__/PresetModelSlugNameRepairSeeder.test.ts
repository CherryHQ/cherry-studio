import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { appStateTable } from '@data/db/schemas/appState'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { SEED_KEY_PREFIX, SeedRunner } from '@data/db/seeding/SeedRunner'
import { createUniqueModelId } from '@shared/data/types/model'

import { PresetModelSlugNameRepairSeeder } from '../PresetModelSlugNameRepairSeeder'

function model(providerId: string, modelId: string, presetModelId: string | null, name = presetModelId) {
  return { id: createUniqueModelId(providerId, modelId), providerId, modelId, presetModelId, name, orderKey: 'a0' }
}

describe('PresetModelSlugNameRepairSeeder', () => {
  const dbh = setupTestDatabase()
  const seeder = new PresetModelSlugNameRepairSeeder()
  const qwen = model('radeon-cloud', 'Qwen3.8-Flash-Next', 'qwen3-8-flash-next')

  beforeEach(() => {
    dbh.db
      .insert(userProviderTable)
      .values(
        ['radeon-cloud', 'openai', 'openrouter'].map((providerId) => ({ providerId, name: providerId, orderKey: 'a0' }))
      )
      .run()
    dbh.db.insert(userModelTable).values(qwen).run()
  })

  it('clears only internal slugs and leaves served names and custom models intact', () => {
    const db = dbh.db
    db.insert(userModelTable)
      .values([
        model('openai', 'gpt-4o', 'gpt-4o'),
        model('openrouter', 'openai/gpt-4o', 'gpt-4o'),
        model('radeon-cloud', 'Qwen3.8-27B', 'qwen3-8-27b', 'Work'),
        { ...model('openai', 'custom', null, 'custom'), capabilities: [], supportsStreaming: true }
      ])
      .run()
    const rows = () => db.select().from(userModelTable).orderBy(userModelTable.id).all()
    const before = rows()
    seeder.run(db)
    expect(rows()).toEqual(
      before.map((row) => (row.id === qwen.id ? { ...row, name: null, updatedAt: expect.anything() } : row))
    )
    const repaired = rows()
    seeder.run(db)
    expect(rows()).toEqual(repaired)
  })

  it('keeps a deliberate rename after the first successful upgrade', () => {
    const db = dbh.db
    const runner = new SeedRunner(db)
    runner.runAll([seeder])
    expect(db.select().from(userModelTable).get()?.name).toBeNull()
    db.update(userModelTable).set({ name: qwen.name }).where(eq(userModelTable.id, qwen.id)).run()
    runner.runAll([seeder])
    expect(db.select().from(userModelTable).get()?.name).toBe(qwen.name)
  })

  it('rolls back the batch without journaling when the second update fails', () => {
    const db = dbh.db
    db.insert(userModelTable)
      .values(model('radeon-cloud', 'Qwen3.8-27B', 'qwen3-8-27b'))
      .run()
    const before = db.select().from(userModelTable).all()
    dbh.sqlite.exec(`CREATE TRIGGER fail_second_repair BEFORE UPDATE ON user_model
      WHEN EXISTS (SELECT 1 FROM user_model WHERE name IS NULL)
      BEGIN SELECT RAISE(ABORT, 'second repair failed'); END`)
    try {
      expect(() => new SeedRunner(db).runAll([seeder])).toThrow()
      expect(db.select().from(userModelTable).all()).toEqual(before)
      expect(
        db
          .select()
          .from(appStateTable)
          .where(eq(appStateTable.key, SEED_KEY_PREFIX + seeder.name))
          .get()
      ).toBeUndefined()
    } finally {
      dbh.sqlite.exec('DROP TRIGGER fail_second_repair')
    }
    new SeedRunner(db).runAll([seeder])
    expect(db.select({ name: userModelTable.name }).from(userModelTable).all()).toEqual([
      { name: null },
      { name: null }
    ])
  })
})
