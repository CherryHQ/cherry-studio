import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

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
const MIGRATION_JOURNAL_ENTRY = 'meta/_journal.json'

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
  const journal = JSON.parse(readFileSync(join(migrationsFolder, MIGRATION_JOURNAL_ENTRY), 'utf8')) as {
    entries: { when: number }[]
  }
  return journal.entries.some((entry) => entry.when > applied)
}

/**
 * Wait until the bundled migration journal is readable, probing `journalPath` every
 * `intervalMs` for at most `timeoutMs`. Right after an update the `extraResources` copy
 * can still be in flight; a healthy install resolves on the first probe. On timeout the
 * last underlying error is rethrown as-is so the existing migration failure path keeps
 * its errno and path.
 */
export async function waitForMigrationResources(
  migrationsFolder: string,
  { timeoutMs = 15_000, intervalMs = 250 }: { timeoutMs?: number; intervalMs?: number } = {}
): Promise<void> {
  const journalPath = join(migrationsFolder, MIGRATION_JOURNAL_ENTRY)
  const deadline = performance.now() + timeoutMs
  let warned = false
  for (;;) {
    try {
      JSON.parse(readFileSync(journalPath, 'utf8'))
      return
    } catch (error) {
      if (!warned) {
        warned = true
        logger.warn('Migration resources not readable yet, waiting for them to arrive', {
          journalPath,
          resourcesPath: process.resourcesPath,
          execPath: process.execPath,
          // Raw argv can carry proxy credentials; this derived flag still tells an
          // installer-initiated launch (--updated) from a manual one.
          launchedByInstaller: process.argv.includes('--updated'),
          code: (error as NodeJS.ErrnoException).code
        })
      }
      if (performance.now() >= deadline) throw error
      await delay(intervalMs)
    }
  }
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

export function runDatabaseUpgrade(sqlite: Database.Database, migrationsFolder: string): Promise<void> {
  const worker = createDatabaseUpgradeWorker({ workerData: { databasePath: sqlite.name, migrationsFolder } })
  const completion = new Promise<void>((resolve, reject) => {
    let result: ReturnType<typeof runMigrations> | undefined
    worker.once('message', (message: ReturnType<typeof runMigrations>) => {
      result = message
    })
    worker.once('error', reject)
    worker.once('exit', (code: number) => {
      if (code !== 0 || !result) {
        reject(new Error(`Database upgrade worker exited without completing (code ${code})`))
        return
      }
      reportMigrationResult(result)
      resolve()
    })
  })
  upgradeStarted.fire({ completion, readSnapshot: (keys) => readDatabaseUpgradeSnapshot(sqlite, keys) })
  return completion
}
