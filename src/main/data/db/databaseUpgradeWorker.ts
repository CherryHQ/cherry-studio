import { statfsSync } from 'node:fs'
import { dirname } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'

import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'

import { runMigrations } from './runMigrations'
import { registerSqliteFunctions } from './sqliteFunctions'

const { databasePath, migrationsFolder } = workerData as { databasePath: string; migrationsFolder: string }
const sqlite = new Database(databasePath, { fileMustExist: true })
try {
  sqlite.pragma('synchronous = NORMAL')
  sqlite.pragma('foreign_keys = ON')
  sqlite.pragma('busy_timeout = 5000')
  sqlite.pragma('cache_size = -64000')
  sqlite.pragma('temp_store = MEMORY')
  registerSqliteFunctions(sqlite)
  const result = runMigrations(drizzle(sqlite, { casing: 'snake_case' }), migrationsFolder)
  try {
    if (sqlite.prepare("SELECT 1 FROM sqlite_temp_master WHERE name='agent_history_cleanup'").get()) {
      const removed = sqlite.prepare('SELECT removed FROM temp.agent_history_cleanup').pluck().get() as number
      const pages = sqlite.pragma('page_count', { simple: true }) as number
      const free = sqlite.pragma('freelist_count', { simple: true }) as number
      if (removed > 1000 && free > pages * 0.4) {
        const size = pages * (sqlite.pragma('page_size', { simple: true }) as number)
        const disk = statfsSync(dirname(databasePath))
        if (disk.bavail * disk.bsize >= size * 1.5) {
          sqlite.exec('VACUUM')
          // The main connection stays open, so closing this worker alone may leave the compacted pages in WAL.
          sqlite.pragma('wal_checkpoint(TRUNCATE)')
        } else result.vacuumWarning = 'Insufficient free disk space'
      }
    }
  } catch (error) {
    result.vacuumWarning = String(error)
  }
  parentPort!.postMessage(result)
} finally {
  sqlite.close()
}
