import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import Database from 'better-sqlite3'
import { pick } from 'es-toolkit'

import { loggerService } from '@logger'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'

import { reportMigrationResult } from './applyMigrations'
// oxlint-disable-next-line import/default -- Electron Vite exposes ?nodeWorker imports as default worker factories.
import createDatabaseUpgradeWorker from './databaseUpgradeWorker?nodeWorker'
import type { runMigrations } from './runMigrations'

const logger = loggerService.withContext('databaseUpgrade')
const windowPreferenceKeys = [
  'app.language',
  'app.tray.on_launch',
  'app.zoom_factor',
  'ui.theme_mode',
  'ui.theme_user.color_primary',
  'ui.theme_user.font_family'
] as const
type WindowPreferences = Pick<typeof DefaultPreferences.default, (typeof windowPreferenceKeys)[number]>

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

export function readDatabaseUpgradeSettings(
  databasePath: string,
  migrationsFolder: string
): (WindowPreferences & { usedDatabaseBytes: number }) | undefined {
  if (!existsSync(databasePath)) return
  const sqlite = new Database(databasePath, { readonly: true, fileMustExist: true })
  try {
    if (!hasPendingDatabaseUpgrade(sqlite, migrationsFolder)) return
    const { usedDatabaseBytes } = sqlite
      .prepare<[], { usedDatabaseBytes: number }>(
        `SELECT (page_count - freelist_count) * page_size AS usedDatabaseBytes
         FROM pragma_page_count, pragma_freelist_count, pragma_page_size`
      )
      .get()!
    return { ...readWindowPreferences(sqlite), usedDatabaseBytes }
  } finally {
    sqlite.close()
  }
}

function readWindowPreferences(sqlite: Database.Database): WindowPreferences {
  const settings = pick(DefaultPreferences.default, windowPreferenceKeys)
  try {
    const placeholders = windowPreferenceKeys.map(() => '?').join(', ')
    const rows = sqlite
      .prepare(
        `SELECT key, value FROM preference WHERE scope = 'default' AND key IN (${placeholders}) AND json_valid(value)`
      )
      .all(...windowPreferenceKeys) as { key: keyof WindowPreferences; value: string }[]
    for (const { key, value } of rows) Object.assign(settings, { [key]: JSON.parse(value) ?? settings[key] })
  } catch (error) {
    logger.warn('Could not read startup preferences from the previous schema', error as Error)
  }
  return settings
}

export async function runDatabaseUpgrade(databasePath: string, migrationsFolder: string): Promise<void> {
  const worker = createDatabaseUpgradeWorker({ workerData: { databasePath, migrationsFolder } })
  await new Promise<void>((resolve, reject) => {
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
}
