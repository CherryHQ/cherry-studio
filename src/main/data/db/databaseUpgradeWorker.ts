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
  registerSqliteFunctions(sqlite)
  const result = runMigrations(drizzle(sqlite, { casing: 'snake_case' }), migrationsFolder)
  parentPort!.postMessage(result)
} finally {
  sqlite.close()
}
