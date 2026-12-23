import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { appStateTable } from '@data/db/schemas/appState'
import { assistantTable } from '@data/db/schemas/assistant'
import { preferenceTable } from '@data/db/schemas/preference'
import { seeders } from '@data/db/seeding/seederRegistry'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import type { ISeeder } from '@data/db/types'

const BOOTSTRAP_MARKER_KEY = 'seedRunner:bootstrapCompleted'
const EXTERNAL_SKILL_EXPORT_KEY = 'agent.skills.external_export.enabled'

function createSeeder(overrides: Partial<ISeeder> = {}): ISeeder {
  return {
    name: 'test-seed',
    version: '1.0',
    description: 'Test seeder',
    run: vi.fn().mockResolvedValue(undefined),
    ...overrides
  }
}

describe('SeedRunner', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) => {
      if (key === 'feature.provider_registry.data' && filename) {
        return resolve('packages/provider-registry/data', filename)
      }
      if (key === 'feature.agents.builtin') {
        const builtinRoot = resolve('resources/builtin-agents')
        return filename ? resolve(builtinRoot, filename) : builtinRoot
      }

      return filename ? `/mock/${key}/${filename}` : `/mock/${key}`
    })
  })

  it('should run seed and write journal on first run (no journal entry)', async () => {
    const seeder = createSeeder()
    const runner = new SeedRunner(dbh.db)
    runner.runAll([seeder])

    expect(seeder.run).toHaveBeenCalledTimes(1)
    expect(seeder.run).toHaveBeenCalledWith(dbh.db)

    const [journal] = await dbh.db.select().from(appStateTable).where(eq(appStateTable.key, 'seed:test-seed'))
    expect(journal?.value).toMatchObject({ version: '1.0' })
  })

  it('should skip seed when version matches', async () => {
    // Pre-populate journal at the expected version
    await dbh.db.insert(appStateTable).values({
      key: 'seed:test-seed',
      value: { version: '1.0' }
    })

    const seeder = createSeeder({ version: '1.0' })
    const runner = new SeedRunner(dbh.db)
    runner.runAll([seeder])

    expect(seeder.run).not.toHaveBeenCalled()
  })

  it('should re-run seed and update journal when version changed', async () => {
    await dbh.db.insert(appStateTable).values({
      key: 'seed:test-seed',
      value: { version: '0.9' }
    })

    const seeder = createSeeder({ version: '1.0' })
    const runner = new SeedRunner(dbh.db)
    runner.runAll([seeder])

    expect(seeder.run).toHaveBeenCalledTimes(1)
    const [journal] = await dbh.db.select().from(appStateTable).where(eq(appStateTable.key, 'seed:test-seed'))
    expect(journal?.value).toMatchObject({ version: '1.0' })
  })

  it('should handle empty seeders array without errors', async () => {
    const runner = new SeedRunner(dbh.db)
    expect(runner.runAll([])).toBeUndefined()

    const journalRows = await dbh.db.select().from(appStateTable)
    expect(journalRows).toHaveLength(0)
  })

  it('should not write journal when seed run() throws', async () => {
    const seeder = createSeeder({
      run: vi.fn(() => {
        throw new Error('seed failed')
      })
    })
    const runner = new SeedRunner(dbh.db)

    expect(() => runner.runAll([seeder])).toThrow('seed failed')

    const journalRows = await dbh.db.select().from(appStateTable).where(eq(appStateTable.key, 'seed:test-seed'))
    expect(journalRows).toHaveLength(0)
  })

  it('runs bootstrap-only seeder during the bootstrap window and writes the completion marker', async () => {
    const seeder = createSeeder({ executionPolicy: 'bootstrap-only' })
    const runner = new SeedRunner(dbh.db)
    runner.runAll([seeder])

    expect(seeder.run).toHaveBeenCalledTimes(1)
    const [journal] = await dbh.db.select().from(appStateTable).where(eq(appStateTable.key, 'seed:test-seed'))
    expect(journal?.value).toMatchObject({ version: '1.0' })
    const [marker] = await dbh.db.select().from(appStateTable).where(eq(appStateTable.key, BOOTSTRAP_MARKER_KEY))
    expect(marker).toBeDefined()
  })

  it('skips bootstrap-only seeder after the window closes, even when its version changed', async () => {
    const runner = new SeedRunner(dbh.db)
    runner.runAll([createSeeder({ executionPolicy: 'bootstrap-only' })])

    const updated = createSeeder({ version: '2.0', executionPolicy: 'bootstrap-only' })
    runner.runAll([updated])

    expect(updated.run).not.toHaveBeenCalled()
    const [journal] = await dbh.db.select().from(appStateTable).where(eq(appStateTable.key, 'seed:test-seed'))
    expect(journal?.value).toMatchObject({ version: '1.0' })
  })

  it('still re-runs run-on-change seeders after the bootstrap window closes', async () => {
    const runner = new SeedRunner(dbh.db)
    runner.runAll([createSeeder()])

    const updated = createSeeder({ version: '2.0' })
    runner.runAll([updated])

    expect(updated.run).toHaveBeenCalledTimes(1)
  })

  it('keeps the bootstrap window open when a pass fails partway', async () => {
    const runner = new SeedRunner(dbh.db)
    const failing = createSeeder({
      name: 'failing-seed',
      run: vi.fn(() => {
        throw new Error('seed failed')
      })
    })
    expect(() => runner.runAll([failing])).toThrow('seed failed')

    const markerRows = await dbh.db.select().from(appStateTable).where(eq(appStateTable.key, BOOTSTRAP_MARKER_KEY))
    expect(markerRows).toHaveLength(0)

    const bootstrapSeeder = createSeeder({ executionPolicy: 'bootstrap-only' })
    const recovered = createSeeder({ name: 'failing-seed' })
    runner.runAll([recovered, bootstrapSeeder])

    expect(bootstrapSeeder.run).toHaveBeenCalledTimes(1)
  })

  it('writes the bootstrap marker only once across passes', async () => {
    const runner = new SeedRunner(dbh.db)
    runner.runAll([createSeeder()])
    runner.runAll([createSeeder()])

    const markerRows = await dbh.db.select().from(appStateTable).where(eq(appStateTable.key, BOOTSTRAP_MARKER_KEY))
    expect(markerRows).toHaveLength(1)
  })

  it('does not write a journal for a bootstrap-only seeder skipped outside the window', async () => {
    const runner = new SeedRunner(dbh.db)
    runner.runAll([createSeeder()])

    const lateBootstrap = createSeeder({ name: 'late-bootstrap', executionPolicy: 'bootstrap-only' })
    runner.runAll([createSeeder(), lateBootstrap])

    expect(lateBootstrap.run).not.toHaveBeenCalled()
    const journalRows = await dbh.db.select().from(appStateTable).where(eq(appStateTable.key, 'seed:late-bootstrap'))
    expect(journalRows).toHaveLength(0)
  })

  it('runs production seeders in fresh-user order without duplicating the default assistant', async () => {
    const runner = new SeedRunner(dbh.db)

    runner.runAll(seeders)
    runner.runAll(seeders)

    const assistants = await dbh.db.select().from(assistantTable)
    expect(assistants).toHaveLength(1)
  })

  describe('sidebar shortcuts', () => {
    const appShortcut = (resourceId: string) => ({
      type: 'shortcut',
      id: `sidebar-shortcut:core.app:${resourceId}`,
      target: { kind: 'resource', locator: { providerId: 'core.app', resourceId } }
    })
    const readSidebar = () =>
      dbh.db.select().from(preferenceTable).where(eq(preferenceTable.key, 'ui.sidebar_shortcut')).get()?.value

    it('keeps the core app order and pins Personal Assistant once on a fresh installation', () => {
      new SeedRunner(dbh.db).runAll(seeders)
      new SeedRunner(dbh.db).runAll(seeders)

      expect(readSidebar()).toEqual(
        ['agents', 'assistants', 'translate', 'paintings', 'marketplace', 'personal_assistant'].map(appShortcut)
      )
    })

    it('removes only Phone Remote from an upgraded sidebar, once', () => {
      const kept = ['notes', 'scheduled_tasks', 'personal_assistant', 'knowledge', 'marketplace', 'agents'].map(
        appShortcut
      )
      dbh.db
        .insert(appStateTable)
        .values({ key: BOOTSTRAP_MARKER_KEY, value: { completedAt: 1 } })
        .run()
      dbh.db
        .insert(preferenceTable)
        .values({
          scope: 'default',
          key: 'ui.sidebar_shortcut',
          value: [...kept.slice(0, 2), appShortcut('phone_remote'), ...kept.slice(2)]
        })
        .run()

      new SeedRunner(dbh.db).runAll(seeders)
      expect(readSidebar()).toEqual(kept)

      // A later re-pin survives restarts because the removal is journaled.
      const repinned = [...kept, appShortcut('phone_remote')]
      dbh.db
        .update(preferenceTable)
        .set({ value: repinned })
        .where(eq(preferenceTable.key, 'ui.sidebar_shortcut'))
        .run()
      new SeedRunner(dbh.db).runAll(seeders)
      expect(readSidebar()).toEqual(repinned)
    })

    it('appends Extensions and Personal Assistant once and respects later unpins', () => {
      const stored = [appShortcut('notes'), appShortcut('agents')]
      dbh.db
        .insert(appStateTable)
        .values({ key: BOOTSTRAP_MARKER_KEY, value: { completedAt: 1 } })
        .run()
      dbh.db.insert(preferenceTable).values({ scope: 'default', key: 'ui.sidebar_shortcut', value: stored }).run()

      new SeedRunner(dbh.db).runAll(seeders)
      expect(readSidebar()).toEqual([...stored, appShortcut('marketplace'), appShortcut('personal_assistant')])

      dbh.db.update(preferenceTable).set({ value: stored }).where(eq(preferenceTable.key, 'ui.sidebar_shortcut')).run()
      new SeedRunner(dbh.db).runAll(seeders)
      expect(readSidebar()).toEqual(stored)
    })
  })

  it('seeds a fresh database before DbService is available', () => {
    const get = vi.mocked(application.get).getMockImplementation()!
    vi.mocked(application.get).withImplementation(
      (name) => {
        if (name === 'DbService') throw new Error('DbService is not available during seeding')
        return get(name)
      },
      () => {
        expect(() => new SeedRunner(dbh.db).runAll(seeders)).not.toThrow()
      }
    )

    const preference = dbh.db
      .select()
      .from(preferenceTable)
      .where(eq(preferenceTable.key, EXTERNAL_SKILL_EXPORT_KEY))
      .get()
    expect(preference?.value).toBe(false)
  })

  it.each([
    { saved: undefined, expected: false },
    { saved: false, expected: false },
    { saved: true, expected: true }
  ])('uses $expected when upgrading an installation with export preference $saved', ({ saved, expected }) => {
    dbh.db
      .insert(appStateTable)
      .values({ key: BOOTSTRAP_MARKER_KEY, value: { completedAt: 1 } })
      .run()
    dbh.db.insert(preferenceTable).values({ scope: 'default', key: 'app.language', value: 'en-US' }).run()
    if (saved !== undefined) {
      dbh.db.insert(preferenceTable).values({ scope: 'default', key: EXTERNAL_SKILL_EXPORT_KEY, value: saved }).run()
    }

    const readExportPreference = () =>
      dbh.db.select().from(preferenceTable).where(eq(preferenceTable.key, EXTERNAL_SKILL_EXPORT_KEY)).get()?.value

    new SeedRunner(dbh.db).runAll(seeders)
    expect(readExportPreference()).toBe(expected)
    new SeedRunner(dbh.db).runAll(seeders)
    expect(readExportPreference()).toBe(expected)
  })
})
