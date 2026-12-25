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
  parentPort!.postMessage(result)
} finally {
  sqlite.close()
}
