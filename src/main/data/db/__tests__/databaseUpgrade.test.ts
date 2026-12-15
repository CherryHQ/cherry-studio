import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { describe, expect, it } from 'vitest'

import { classifyDatabaseFailure } from '@main/data/failureFacts'

import { hasPendingDatabaseUpgrade, readDatabaseUpgradeSnapshot, runDatabaseUpgrade } from '../databaseUpgrade'
import { readAppliedChain } from '../restore/appliedChain'

describe('database upgrade at startup', () => {
  const dbh = setupTestDatabase({ wal: true })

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

  it('reconciles a forked ledger in the startup worker without changing existing preferences', async () => {
    const { sqlite } = dbh
    const folder = resolveMigrationsPath()
    const originalChain = readAppliedChain(sqlite)
    const tip = originalChain.at(-1)!
    sqlite
      .prepare('UPDATE __drizzle_migrations SET hash = ?, created_at = ? WHERE created_at = ?')
      .run('unreleased-build', tip.folderMillis - 1, tip.folderMillis)
    sqlite
      .prepare("INSERT INTO preference (scope, key, value, created_at, updated_at) VALUES ('default', ?, ?, 1, 1)")
      .run('app.language', JSON.stringify('zh-CN'))

    expect(hasPendingDatabaseUpgrade(sqlite, folder)).toBe(true)
    await runDatabaseUpgrade(sqlite, folder)

    expect(readAppliedChain(sqlite)).toEqual(originalChain)
    expect(readDatabaseUpgradeSnapshot(sqlite, ['app.language'])['app.language']).toBe('zh-CN')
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
