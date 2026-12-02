import { Database } from 'bun:sqlite'
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { extractArchive } from '../backup/archive'
import { quoteIdentifier } from '../db/sqlite'

export interface RestoreOptions {
  archivePath: string
  userData: string
  dbPath: string
  bootConfigPath: string
  workDir: string
  quarantined?: boolean
}

export interface RestoreResult {
  mode: 'restored' | 'quarantined'
  location: string
}

export async function restoreBackup(options: RestoreOptions): Promise<RestoreResult> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const staging = join(options.workDir, `restore-${stamp}`)
  try {
    await extractArchive(options.archivePath, staging)
    const backupDb = join(staging, 'db', 'cherrystudio.sqlite')
    if (!existsSync(backupDb)) throw new Error('Backup archive does not contain a database')

    if (options.quarantined) {
      const quarantine = join(options.workDir, `quarantine-${stamp}`)
      mkdirSync(quarantine, { recursive: true, mode: 0o700 })
      copyFileSync(backupDb, join(quarantine, 'cherrystudio.sqlite'))
      const bootConfig = join(staging, 'boot-config', 'boot-config.json')
      if (existsSync(bootConfig)) copyFileSync(bootConfig, join(quarantine, 'boot-config.json'))
      return { mode: 'quarantined', location: quarantine }
    }

    const restoredByCopy = restoreDatabaseInPlace(backupDb, options.dbPath)
    if (!restoredByCopy) {
      quarantineLiveDatabase(options.dbPath, options.workDir, stamp)
      copyFileSync(backupDb, options.dbPath)
    }

    const bootConfig = join(staging, 'boot-config', 'boot-config.json')
    if (existsSync(bootConfig)) {
      if (existsSync(options.bootConfigPath)) {
        copyFileSync(options.bootConfigPath, `${options.bootConfigPath}.doctor-pre-restore`)
      }
      mkdirSync(dirname(options.bootConfigPath), { recursive: true })
      copyFileSync(bootConfig, options.bootConfigPath)
    }

    return { mode: 'restored', location: options.dbPath }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function restoreDatabaseInPlace(backupDb: string, liveDbPath: string): boolean {
  if (!existsSync(liveDbPath)) return false
  let db: Database
  try {
    db = new Database(liveDbPath)
    db.query('SELECT COUNT(*) FROM sqlite_master').get()
  } catch {
    return false
  }

  const escaped = backupDb.replaceAll("'", "''")
  try {
    db.exec('PRAGMA foreign_keys = OFF')
    db.exec(`ATTACH DATABASE '${escaped}' AS old_pkg`)
  } catch {
    db.close()
    return false
  }

  try {
    const tables = db
      .query("SELECT name FROM old_pkg.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => String(row.name))
    const liveTables = new Set(
      db
        .query("SELECT name FROM main.sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row.name))
    )

    db.exec('BEGIN IMMEDIATE')
    try {
      for (const table of tables) {
        if (!liveTables.has(table)) continue
        const columns = db
          .query(`PRAGMA old_pkg.table_xinfo(${quoteIdentifier(table)})`)
          .all()
          .filter((row) => Number(row.hidden ?? 0) === 0)
          .map((row) => quoteIdentifier(String(row.name)))
        if (columns.length === 0) continue
        const list = columns.join(', ')
        db.exec(`DELETE FROM main.${quoteIdentifier(table)}`)
        db.exec(
          `INSERT INTO main.${quoteIdentifier(table)} (${list}) SELECT ${list} FROM old_pkg.${quoteIdentifier(table)}`
        )
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return true
  } finally {
    try {
      db.exec('DETACH DATABASE old_pkg')
    } catch {
      // Detach fails while a statement is still open; the connection is closing anyway.
    }
    db.close()
  }
}

function quarantineLiveDatabase(dbPath: string, workDir: string, stamp: string): void {
  const quarantine = join(workDir, `quarantine-${stamp}`)
  mkdirSync(quarantine, { recursive: true, mode: 0o700 })
  for (const suffix of ['', '-wal', '-shm']) {
    const path = `${dbPath}${suffix}`
    if (existsSync(path)) renameSync(path, join(quarantine, `cherrystudio.sqlite${suffix}`))
  }
}
