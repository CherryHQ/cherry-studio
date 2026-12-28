import fs from 'node:fs'

import Database from 'better-sqlite3'
import * as z from 'zod'

import { SEED_KEY_PREFIX } from '@data/db/seeding/SeedRunner'
import { getLegacyProfilePaths } from '@main/core/paths/legacyProfilePaths'

import { MIGRATION_V2_STATUS, migrationStatusSchema } from './migrationStatus'

export const legacyConfigSchema = z.object({
  appDataPath: z
    .union([z.string().min(1), z.array(z.object({ executablePath: z.string(), dataPath: z.string().min(1) }))])
    .optional()
})

function statIfPresent(file: string) {
  try {
    return fs.statSync(file)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

/** Read-only: classification must never initialize or migrate the user's database. */
export function inspectLegacyProfile(userData: string): 'fresh' | 'ready' | 'legacy' {
  const paths = getLegacyProfilePaths(userData)
  if (statIfPresent(paths.database)?.size) {
    const db = new Database(paths.database, { readonly: true, fileMustExist: true })
    try {
      const value = db.prepare('SELECT value FROM app_state WHERE key = ?').pluck().get(MIGRATION_V2_STATUS)
      if (value !== undefined) {
        const status = migrationStatusSchema.parse(JSON.parse(z.string().parse(value)))
        return status.status === 'completed' ? 'ready' : 'legacy'
      }
      // The retired converter created schemas before recording progress, but never ran seeders.
      const seeded = db.prepare('SELECT key FROM app_state WHERE key LIKE ? LIMIT 1').get(`${SEED_KEY_PREFIX}%`)
      if (seeded) return 'ready'
    } finally {
      db.close()
    }
  }
  if (statIfPresent(paths.version)) return 'legacy'
  if (statIfPresent(paths.indexedDb) && statIfPresent(paths.localStorage)) return 'legacy'
  if (statIfPresent(paths.config)) {
    const config = z.record(z.string(), z.unknown()).parse(JSON.parse(fs.readFileSync(paths.config, 'utf8')))
    if (Object.keys(config).length) return 'legacy'
  }
  return 'fresh'
}
