import { parentPort, workerData } from 'node:worker_threads'

import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'

import { vacuumDatabase } from './restore/checkpoint'
import { runMigrations } from './runMigrations'
import { registerSqliteFunctions } from './sqliteFunctions'

const { databasePath, migrationsFolder } = workerData as { databasePath: string; migrationsFolder: string | null }
const sqlite = new Database(databasePath, { fileMustExist: true })
try {
  sqlite.pragma('synchronous = NORMAL')
  sqlite.pragma('foreign_keys = ON')
  sqlite.pragma('busy_timeout = 5000')
  sqlite.pragma('cache_size = -64000')
  sqlite.pragma('temp_store = MEMORY')
  registerSqliteFunctions(sqlite)
  if (migrationsFolder === null) {
    // Keep VACUUM temp files on disk so large databases do not duplicate into RAM.
    sqlite.pragma('temp_store = FILE')
    sqlite.pragma('secure_delete = ON')
    vacuumDatabase(sqlite)
    parentPort!.postMessage('vacuumed')
  } else {
    parentPort!.postMessage(runMigrations(drizzle(sqlite, { casing: 'snake_case' }), migrationsFolder))
  }
} finally {
  sqlite.close()
}
