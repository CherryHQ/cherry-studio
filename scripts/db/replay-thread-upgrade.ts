import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import Database from 'better-sqlite3'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
// Standalone CLI replay script runs outside Electron; avoid importing @logger/@application.
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'

import { CUSTOM_SQL_STATEMENTS } from '@data/db/customSqls'

function parseDbArg(argv: readonly string[]): string {
  const idx = argv.indexOf('--db')
  const fromFlag = idx >= 0 ? argv[idx + 1] : undefined
  const dbPath = fromFlag ?? process.env.CHERRY_DB_PATH
  if (!dbPath) {
    throw new Error('Pass --db <path-to-cherry.db> or set CHERRY_DB_PATH')
  }
  return resolve(dbPath)
}

function copySqliteSnapshot(sourceDb: string, targetDir: string): string {
  const name = basename(sourceDb)
  const targetDb = join(targetDir, name)
  copyFileSync(sourceDb, targetDb)
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = join(dirname(sourceDb), `${name}${suffix}`)
    if (existsSync(sidecar)) {
      copyFileSync(sidecar, `${targetDb}${suffix}`)
    }
  }
  return targetDb
}

function runMigrations(sqlite: Database.Database, db: ReturnType<typeof drizzle>, migrationsFolder: string): void {
  const fk = sqlite.pragma('foreign_keys', { simple: true })
  sqlite.pragma('foreign_keys = OFF')
  try {
    migrate(db, { migrationsFolder })
  } finally {
    sqlite.pragma(`foreign_keys = ${fk ? 'ON' : 'OFF'}`)
  }
  for (const statement of CUSTOM_SQL_STATEMENTS) {
    db.run(sql.raw(statement))
  }
}

function main(): void {
  const sourceDb = parseDbArg(process.argv.slice(2))
  if (!existsSync(sourceDb)) {
    throw new Error(`Database file does not exist: ${sourceDb}`)
  }

  const workDir = mkdtempSync(join(tmpdir(), 'cs-replay-upgrade-'))
  let sqlite: Database.Database | undefined
  try {
    const copiedDb = copySqliteSnapshot(sourceDb, workDir)
    sqlite = new Database(copiedDb)
    const db = drizzle({ client: sqlite, casing: 'snake_case' })
    const migrationsFolder = resolve('migrations/sqlite-drizzle')

    const startMs = performance.now()
    runMigrations(sqlite, db, migrationsFolder)
    // Verify second pass idempotency on real snapshot
    runMigrations(sqlite, db, migrationsFolder)
    const durationMs = Math.round(performance.now() - startMs)

    const integrityCheck = sqlite.pragma('integrity_check', { simple: true })
    const foreignKeyViolations = sqlite.pragma('foreign_key_check') as unknown[]
    const contextByStatus = sqlite
      .prepare('SELECT status, count(*) AS count FROM agent_session_context GROUP BY status ORDER BY status')
      .all()
    const handoffByStatus = sqlite
      .prepare(
        'SELECT handoff_status, count(*) AS count FROM agent_session_context GROUP BY handoff_status ORDER BY handoff_status'
      )
      .all()
    const messageSummary = sqlite
      .prepare(
        `SELECT
          count(*) AS total,
          sum(CASE WHEN context_id IS NOT NULL THEN 1 ELSE 0 END) AS with_context,
          sum(CASE WHEN role = 'root' AND context_id IS NOT NULL THEN 1 ELSE 0 END) AS invalid_root_context
        FROM agent_session_message`
      )
      .get()
    const checkpointCount = sqlite.prepare('SELECT count(*) AS count FROM agent_session_context_checkpoint').get()

    const report = {
      sourceDb,
      nonDestructiveCopy: true,
      durationMs,
      integrityCheck,
      foreignKeyViolationCount: foreignKeyViolations.length,
      foreignKeyViolations,
      contextByStatus,
      handoffByStatus,
      messageSummary,
      checkpointCount
    }

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    if (integrityCheck !== 'ok' || foreignKeyViolations.length > 0) {
      process.exitCode = 1
    }
  } finally {
    sqlite?.close()
    rmSync(workDir, { recursive: true, force: true })
  }
}

main()
