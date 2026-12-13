import { sql } from 'drizzle-orm'
// The one sanctioned call site: this module is what wraps migrate() in the foreign-key
// handling that the ban points every other caller to.
// oxlint-disable-next-line no-restricted-imports
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'

import { CUSTOM_SQL_STATEMENTS } from './customSqls'
import { repairLegacyAgentSessionTrees } from './repairLegacyAgentSessionTrees'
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
  const repairedEdges = repairLegacyAgentSessionTrees(db, migrationsFolder)

  // SQLite ignores foreign_keys changes inside Drizzle's transaction. Disable it first
  // so dropping a rebuilt parent table cannot cascade-delete its children.
  const enforced = isForeignKeysEnforced(db)
  const appliedBefore = lastAppliedMigration(db)
  db.run(sql.raw('PRAGMA foreign_keys = OFF'))
  try {
    migrate(db, { migrationsFolder })
  } finally {
    db.run(sql.raw(`PRAGMA foreign_keys = ${enforced ? 'ON' : 'OFF'}`))
  }

  // Only a migration that just ran can leave dangling references, and the check scans every
  // child table, so skip it on boots with nothing to apply. Report without blocking startup.
  const migrated = lastAppliedMigration(db) !== appliedBefore
  const violations = enforced && migrated ? db.all(sql.raw('PRAGMA foreign_key_check')) : []

  for (const statement of CUSTOM_SQL_STATEMENTS) {
    db.run(sql.raw(statement))
  }
  return { repairedEdges, violations }
}

function lastAppliedMigration(db: DbType): number | null {
  if (!db.get(sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '__drizzle_migrations'`)) return null
  return (
    db.get<{ latest: number | null }>(sql`SELECT max(created_at) AS latest FROM __drizzle_migrations`)?.latest ?? null
  )
}

function isForeignKeysEnforced(db: DbType): boolean {
  const rows = db.all<{ foreign_keys?: number }>(sql.raw('PRAGMA foreign_keys'))
  return Number(rows[0]?.foreign_keys ?? 0) === 1
}
