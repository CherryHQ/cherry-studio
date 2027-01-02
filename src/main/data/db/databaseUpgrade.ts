import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type Database from 'better-sqlite3'
import { pick } from 'es-toolkit'

import { loggerService } from '@logger'
import { Emitter } from '@main/core/lifecycle'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import type { PreferenceDefaultScopeType, PreferenceKeyType } from '@shared/data/preference/preferenceTypes'

import { reportMigrationResult } from './applyMigrations'
// oxlint-disable-next-line import/default -- Electron Vite exposes ?nodeWorker imports as default worker factories.
import createDatabaseUpgradeWorker from './databaseUpgradeWorker?nodeWorker'
import type { runMigrations } from './runMigrations'

const logger = loggerService.withContext('databaseUpgrade')

export interface DatabaseUpgrade {
  completion: Promise<void>
  readSnapshot<K extends PreferenceKeyType>(
    keys: readonly K[]
  ): Pick<PreferenceDefaultScopeType, K> & { usedDatabaseBytes: number }
}

const upgradeStarted = new Emitter<DatabaseUpgrade>()
export const onDatabaseUpgradeStarted = upgradeStarted.event

export function hasPendingDatabaseUpgrade(sqlite: Database.Database, migrationsFolder: string): boolean {
  if (!sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name = '__drizzle_migrations' AND type = 'table'").get())
    return false
  const applied = sqlite.prepare('SELECT max(created_at) FROM __drizzle_migrations').pluck().get() as number | null
  if (applied === null) return false
  const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8')) as {
    entries: { when: number }[]
  }
  return journal.entries.some((entry) => entry.when > applied)
}

/**
 * True when the profile carries migrations this build does not ship, which means a newer release opened it.
 * Seeding against that schema fails on a missing column, and the failure surfaces as an unexplained fatal startup.
 */
export function isDatabaseAheadOfBuild(sqlite: Database.Database, migrationsFolder: string): boolean {
  if (!sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name = '__drizzle_migrations' AND type = 'table'").get())
    return false
  const applied = sqlite.prepare('SELECT max(created_at) FROM __drizzle_migrations').pluck().get() as number | null
  if (applied === null) return false
  const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ when: number }>
  }
  const newest = journal.entries.reduce((latest, entry) => Math.max(latest, entry.when), 0)
  return applied > newest
}

export function readDatabaseUpgradeSnapshot<K extends PreferenceKeyType>(
  sqlite: Database.Database,
  keys: readonly K[]
) {
  const { usedDatabaseBytes } = sqlite
    .prepare<[], { usedDatabaseBytes: number }>(
      `SELECT (page_count - freelist_count) * page_size AS usedDatabaseBytes
       FROM pragma_page_count, pragma_freelist_count, pragma_page_size`
    )
    .get()!
  const settings = pick(DefaultPreferences.default, keys)
  try {
    const placeholders = keys.map(() => '?').join(', ')
    const rows = sqlite
      .prepare(
        `SELECT key, value FROM preference WHERE scope = 'default' AND key IN (${placeholders}) AND json_valid(value)`
      )
      .all(...keys) as { key: K; value: string }[]
    for (const { key, value } of rows) Object.assign(settings, { [key]: JSON.parse(value) ?? settings[key] })
  } catch (error) {
    logger.warn('Could not read startup preferences from the previous schema', error as Error)
  }
  return { ...settings, usedDatabaseBytes }
}

export function runDatabaseUpgrade(sqlite: Database.Database, migrationsFolder: string | null): Promise<void> {
  const startedAt = performance.now()
  logger.info('Starting database upgrade worker', { migrationsFolder })
  const worker = createDatabaseUpgradeWorker({ workerData: { databasePath: sqlite.name, migrationsFolder } })
  const completion = new Promise<void>((resolve, reject) => {
    let result: ReturnType<typeof runMigrations> | 'vacuumed' | undefined
    worker.once('message', (message: typeof result) => {
      result = message
    })
    worker.once('error', (error: unknown) => {
      logger.error('Database upgrade worker failed', { durationMs: Math.round(performance.now() - startedAt), error })
      reject(error)
    })
    worker.once('exit', (code: number) => {
      const durationMs = Math.round(performance.now() - startedAt)
      if (code !== 0 || !result) {
        logger.error('Database upgrade worker exited without completing', { code, durationMs })
        reject(new Error(`Database upgrade worker exited without completing (code ${code})`))
        return
      }
      logger.info('Database upgrade worker completed', { durationMs })
      if (result !== 'vacuumed') reportMigrationResult(result)
      resolve()
    })
  })
  upgradeStarted.fire({ completion, readSnapshot: (keys) => readDatabaseUpgradeSnapshot(sqlite, keys) })
  return completion
}
