import { sql } from 'drizzle-orm'
// The one sanctioned call site: this module is what wraps migrate() in the foreign-key
// handling that the ban points every other caller to.
// oxlint-disable-next-line no-restricted-imports
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { readMigrationFiles } from 'drizzle-orm/migrator'

import { CUSTOM_SQL_STATEMENTS } from './customSqls'
import { repairLegacyAgentSessionTrees } from './repairLegacyAgentSessionTrees'
import { type AppliedMigration, isMigrationChainPrefix } from './restore/appliedChain'
import type { DbType } from './types'

/**
 * Apply drizzle migrations, then the custom SQL drizzle cannot manage
 * (FTS5 virtual tables, triggers — all idempotent, see customSqls.ts).
 *
 * Pure function over an injected connection so all three consumers share one
 * migration path: DbService.onInit (live DB), the test harness (throwaway DB),
 * and the backup restore pipeline (detached work.sqlite migrate-forward).
 */
export function runMigrations(db: DbType, migrationsFolder: string) {
  const applied = getAppliedMigrations(db)
  if (applied.length > 0 && !isMigrationChainPrefix(applied, readMigrationFiles({ migrationsFolder }))) {
    throw new Error('Database has an incompatible migration history')
  }

  const repairedEdges = repairLegacyAgentSessionTrees(db, migrationsFolder)

  // SQLite ignores foreign_keys changes inside Drizzle's transaction. Disable it first
  // so dropping a rebuilt parent table cannot cascade-delete its children.
  const enforced = isForeignKeysEnforced(db)
  db.run(sql.raw('PRAGMA foreign_keys = OFF'))
  try {
    migrate(db, { migrationsFolder })
  } finally {
    db.run(sql.raw(`PRAGMA foreign_keys = ${enforced ? 'ON' : 'OFF'}`))
  }

  const schemaChanged = repairedEdges > 0 || getAppliedMigrations(db).length !== applied.length

  // Report dangling references after schema changes without scanning every table on clean boots.
  const violations = enforced && schemaChanged ? db.all(sql.raw('PRAGMA foreign_key_check')) : []

  // Batch idempotent custom SQL (FTS vtables + triggers) into one transaction so boot replay is 1 WAL commit.
  db.transaction((tx) => {
    for (const statement of CUSTOM_SQL_STATEMENTS) {
      tx.run(sql.raw(statement))
    }
  })
  return { repairedEdges, violations }
}

function getAppliedMigrations(db: DbType): AppliedMigration[] {
  const tableRow = db.get<{ name?: string }>(
    sql.raw("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
  )
  if (!tableRow?.name) return []
  return db.all<AppliedMigration>(
    sql`SELECT created_at AS "folderMillis", hash FROM __drizzle_migrations ORDER BY created_at`
  )
}

function isForeignKeysEnforced(db: DbType): boolean {
  const rows = db.all<{ foreign_keys?: number }>(sql.raw('PRAGMA foreign_keys'))
  return Number(rows[0]?.foreign_keys ?? 0) === 1
}
