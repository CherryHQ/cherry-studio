import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { beforeEach, describe, expect, it } from 'vitest'

import { classifyDatabaseFailure } from '@main/data/failureFacts'

import {
  hasPendingDatabaseUpgrade,
  readDatabaseUpgradeSnapshot,
  runDatabaseUpgrade,
  waitForMigrationResources
} from '../databaseUpgrade'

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

describe('waitForMigrationResources', () => {
  // Real timing on purpose: fake timers would advance past the real `cpSync`/`writeFileSync`
  // scheduled on the event loop and false-pass the late-arrival cases.
  const journalPathOf = (folder: string) => join(folder, 'meta/_journal.json')

  beforeEach(() => {
    mockMainLoggerService.warn.mockClear()
  })

  it('resolves without waiting when the migration journal is already readable', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'ready-migrations-'))
    try {
      cpSync(resolveMigrationsPath(), folder, { recursive: true })
      const start = performance.now()
      await waitForMigrationResources(folder, { intervalMs: 250 })
      expect(performance.now() - start).toBeLessThan(250)
      expect(mockMainLoggerService.warn).not.toHaveBeenCalled()
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('resolves once migration resources that arrive late become readable', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'late-migrations-'))
    const start = performance.now()
    const copy = setTimeout(() => cpSync(resolveMigrationsPath(), folder, { recursive: true }), 80)
    try {
      await waitForMigrationResources(folder, { intervalMs: 50 })
      expect(performance.now() - start).toBeGreaterThanOrEqual(80)
    } finally {
      clearTimeout(copy)
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('treats a journal that cannot be parsed as not ready', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'half-written-migrations-'))
    cpSync(resolveMigrationsPath(), folder, { recursive: true })
    const journalPath = journalPathOf(folder)
    const valid = readFileSync(journalPath, 'utf8')
    writeFileSync(journalPath, '{"entries": [{')
    const start = performance.now()
    const repair = setTimeout(() => writeFileSync(journalPath, valid), 80)
    try {
      await waitForMigrationResources(folder, { intervalMs: 50 })
      expect(performance.now() - start).toBeGreaterThanOrEqual(80)
    } finally {
      clearTimeout(repair)
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('rejects with the underlying error once the deadline passes, after a single warning', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'missing-migrations-'))
    const journalPath = journalPathOf(folder)
    const start = performance.now()
    try {
      const rejection = await waitForMigrationResources(folder, { timeoutMs: 600, intervalMs: 50 }).catch(
        (error: unknown) => error
      )
      const elapsed = performance.now() - start
      expect(elapsed).toBeGreaterThanOrEqual(600)
      expect(elapsed).toBeLessThan(2000)
      expect(rejection).toMatchObject({ code: 'ENOENT', message: expect.stringContaining(journalPath) })
      expect(mockMainLoggerService.warn).toHaveBeenCalledTimes(1)
      expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ journalPath, code: 'ENOENT', launchedByInstaller: false })
      )
      // argv can carry proxy credentials: only the derived boolean may reach the log.
      expect(mockMainLoggerService.warn.mock.calls[0]?.[1]).not.toHaveProperty('argv')
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
