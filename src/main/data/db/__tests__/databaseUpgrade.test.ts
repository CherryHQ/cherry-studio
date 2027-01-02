import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { describe, expect, it } from 'vitest'

import { classifyDatabaseFailure } from '@main/data/failureFacts'

import {
  hasNewerDatabase,
  hasPendingDatabaseUpgrade,
  readDatabaseUpgradeSnapshot,
  runDatabaseUpgrade
} from '../databaseUpgrade'

describe('database upgrade at startup', () => {
  const dbh = setupTestDatabase({ wal: true })

  it('removes deleted plaintext and truncates the WAL from the vacuum worker', async () => {
    const { sqlite } = dbh
    sqlite.pragma('secure_delete = OFF')
    sqlite.exec(
      "CREATE TABLE residue(value TEXT); INSERT INTO residue VALUES ('vacuum-fixture' || zeroblob(65536)); DELETE FROM residue"
    )
    sqlite.pragma('wal_checkpoint(TRUNCATE)')
    expect(readFileSync(sqlite.name).includes('vacuum-fixture')).toBe(true)
    await runDatabaseUpgrade(sqlite, null)
    expect(readFileSync(sqlite.name).includes('vacuum-fixture')).toBe(false)
    expect(readFileSync(sqlite.name + '-wal')).toHaveLength(0)
  })

  it('bases upgrade size on occupied pages, including WAL writes and excluding deleted data', () => {
    const { sqlite } = dbh
    sqlite.pragma('wal_autocheckpoint = 0')
    const readSize = () => readDatabaseUpgradeSnapshot(sqlite, []).usedDatabaseBytes
    const initial = readSize()
    sqlite
      .prepare("INSERT INTO preference (scope, key, value, created_at, updated_at) VALUES ('default', ?, ?, 1, 1)")
      .run('size-probe', JSON.stringify('x'.repeat(1024 * 1024)))
    const populated = readSize()
    expect(populated).toBeGreaterThan(initial)
    sqlite.exec("DELETE FROM preference WHERE key = 'size-probe'")
    expect(readSize()).toBeLessThan(populated)
  })

  it('detects a future migration, rolls back failed writes, and clears the upgrade status after a successful retry', async () => {
    const { sqlite } = dbh
    const folder = mkdtempSync(join(tmpdir(), 'startup-upgrade-'))
    try {
      cpSync(resolveMigrationsPath(), folder, { recursive: true })
      expect(hasPendingDatabaseUpgrade(sqlite, folder)).toBe(false)
      const journalPath = join(folder, 'meta/_journal.json')
      const journal = JSON.parse(readFileSync(journalPath, 'utf8'))
      const previous = journal.entries.at(-1)
      const tag = 'future_upgrade'
      journal.entries.push({ ...previous, tag, idx: previous.idx + 1, when: previous.when + 1 })
      writeFileSync(journalPath, JSON.stringify(journal))
      expect(hasPendingDatabaseUpgrade(sqlite, folder)).toBe(true)
      const setLanguage =
        "INSERT INTO preference (scope, key, value, created_at, updated_at) VALUES ('default', 'app.language', '\"zh-CN\"', 1, 1)"
      sqlite.exec(setLanguage)
      expect(readDatabaseUpgradeSnapshot(sqlite, ['ui.theme_user.font_family'])['ui.theme_user.font_family']).toBe('')
      sqlite
        .prepare("INSERT INTO preference (scope, key, value, created_at, updated_at) VALUES ('default', ?, ?, 1, 1)")
        .run('ui.theme_user.font_family', JSON.stringify('Songti SC'))
      writeFileSync(
        join(folder, tag + '.sql'),
        "UPDATE preference SET value = 'null' WHERE key = 'app.language';--> statement-breakpoint\n" + setLanguage
      )
      expect(readDatabaseUpgradeSnapshot(sqlite, ['app.language', 'ui.theme_user.font_family'])).toMatchObject({
        'app.language': 'zh-CN',
        'ui.theme_user.font_family': 'Songti SC'
      })
      const failure = await runDatabaseUpgrade(sqlite, folder).catch(classifyDatabaseFailure)
      expect(failure).toMatchObject({ reason: 'sqlite_constraint_primarykey' })
      expect(readDatabaseUpgradeSnapshot(sqlite, ['app.language'])).toEqual({
        'app.language': 'zh-CN',
        usedDatabaseBytes: expect.any(Number)
      })
      sqlite.exec("DELETE FROM preference WHERE key = 'app.language'")
      await runDatabaseUpgrade(sqlite, folder)
      expect(hasPendingDatabaseUpgrade(sqlite, folder)).toBe(false)
      expect(sqlite.prepare("SELECT value FROM preference WHERE key = 'app.language'").pluck().get()).toBe('"zh-CN"')
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})

describe('hasNewerDatabase', () => {
  const dbh = setupTestDatabase({ wal: true })

  function readJournalNewestWhen(folder: string): number {
    const journal = JSON.parse(readFileSync(join(folder, 'meta/_journal.json'), 'utf8')) as {
      entries: { when: number }[]
    }
    return Math.max(...journal.entries.map((entry) => entry.when))
  }

  it('returns false when the applied migrations match this build journal', () => {
    const { sqlite } = dbh
    const folder = resolveMigrationsPath()
    expect(hasNewerDatabase(sqlite, folder)).toBe(false)
    // Sanity: the harness applied every production migration, so the newest
    // applied timestamp equals the newest journal entry.
    const newestApplied = sqlite.prepare('SELECT max(created_at) FROM __drizzle_migrations').pluck().get() as number
    expect(newestApplied).toBe(readJournalNewestWhen(folder))
  })

  it('returns true when the database was migrated beyond this build journal', () => {
    const { sqlite } = dbh
    const folder = resolveMigrationsPath()
    const newestJournalWhen = readJournalNewestWhen(folder)
    sqlite
      .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
      .run('future-entry', newestJournalWhen + 1000)
    expect(hasNewerDatabase(sqlite, folder)).toBe(true)
    // The pending-upgrade direction must stay unaffected: a newer database has no
    // pending upgrade for this build, which is exactly why the downgrade is invisible.
    expect(hasPendingDatabaseUpgrade(sqlite, folder)).toBe(false)
  })

  it('returns false when the database has no migration records', () => {
    const { sqlite } = dbh
    sqlite.exec('DROP TABLE __drizzle_migrations')
    expect(hasNewerDatabase(sqlite, resolveMigrationsPath())).toBe(false)
  })
})
