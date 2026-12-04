import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { describe, expect, it } from 'vitest'

import { classifyDatabaseFailure } from '@main/data/failureFacts'

import { readDatabaseUpgradeSettings, runDatabaseUpgrade } from '../databaseUpgrade'

describe('database upgrade at startup', () => {
  const dbh = setupTestDatabase({ wal: true })

  it('bases upgrade size on occupied pages, including WAL writes and excluding deleted data', () => {
    const { sqlite } = dbh
    const folder = mkdtempSync(join(tmpdir(), 'upgrade-size-'))
    try {
      mkdirSync(join(folder, 'meta'))
      writeFileSync(
        join(folder, 'meta/_journal.json'),
        JSON.stringify({ entries: [{ when: Number.MAX_SAFE_INTEGER }] })
      )
      sqlite.pragma('wal_autocheckpoint = 0')
      const readSize = () => readDatabaseUpgradeSettings(sqlite.name, folder)!.usedDatabaseBytes
      const initial = readSize()
      sqlite
        .prepare("INSERT INTO preference (scope, key, value, created_at, updated_at) VALUES ('default', ?, ?, 1, 1)")
        .run('size-probe', JSON.stringify('x'.repeat(1024 * 1024)))
      const populated = readSize()
      expect(populated).toBeGreaterThan(initial)
      sqlite.exec("DELETE FROM preference WHERE key = 'size-probe'")
      expect(readSize()).toBeLessThan(populated)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('detects a future migration, rolls back failed writes, and clears the upgrade status after a successful retry', async () => {
    const { sqlite } = dbh
    const folder = mkdtempSync(join(tmpdir(), 'startup-upgrade-'))
    try {
      const freshPath = join(folder, 'fresh.sqlite')
      expect(readDatabaseUpgradeSettings(freshPath, folder)).toBeUndefined()
      expect(existsSync(freshPath)).toBe(false)
      cpSync(resolveMigrationsPath(), folder, { recursive: true })
      expect(readDatabaseUpgradeSettings(sqlite.name, folder)).toBeUndefined()
      const journalPath = join(folder, 'meta/_journal.json')
      const journal = JSON.parse(readFileSync(journalPath, 'utf8'))
      const previous = journal.entries.at(-1)
      const tag = 'future_upgrade'
      journal.entries.push({ ...previous, tag, idx: previous.idx + 1, when: previous.when + 1 })
      writeFileSync(journalPath, JSON.stringify(journal))
      const setLanguage =
        "INSERT INTO preference (scope, key, value, created_at, updated_at) VALUES ('default', 'app.language', '\"zh-CN\"', 1, 1)"
      sqlite.exec(setLanguage)
      expect(readDatabaseUpgradeSettings(sqlite.name, folder)?.['ui.theme_user.font_family']).toBe('')
      sqlite
        .prepare("INSERT INTO preference (scope, key, value, created_at, updated_at) VALUES ('default', ?, ?, 1, 1)")
        .run('ui.theme_user.font_family', JSON.stringify('Songti SC'))
      writeFileSync(
        join(folder, tag + '.sql'),
        "UPDATE preference SET value = 'null' WHERE key = 'app.language';--> statement-breakpoint\n" + setLanguage
      )
      expect(readDatabaseUpgradeSettings(sqlite.name, folder)).toMatchObject({
        'app.language': 'zh-CN',
        'ui.theme_user.font_family': 'Songti SC'
      })
      const failure = await runDatabaseUpgrade(sqlite.name, folder).catch(classifyDatabaseFailure)
      expect(failure).toMatchObject({ reason: 'sqlite_constraint_primarykey' })
      expect(readDatabaseUpgradeSettings(sqlite.name, folder)?.['app.language']).toBe('zh-CN')
      sqlite.exec("DELETE FROM preference WHERE key = 'app.language'")
      await runDatabaseUpgrade(sqlite.name, folder)
      expect(readDatabaseUpgradeSettings(sqlite.name, folder)).toBeUndefined()
      expect(sqlite.prepare("SELECT value FROM preference WHERE key = 'app.language'").pluck().get()).toBe('"zh-CN"')
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
