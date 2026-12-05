import { sql } from 'drizzle-orm'
// The one sanctioned call site: this module is what wraps migrate() in the foreign-key
// handling that the ban points every other caller to.
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'

import { CUSTOM_SQL_STATEMENTS } from './customSqls'
import { repairAgentSessionTaskOwnership } from './repairAgentSessionTaskOwnership'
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
  const taskOwnershipRepair = repairAgentSessionTaskOwnership(db, migrationsFolder)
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

  // Report dangling references without preventing the user from opening their database.
  const violations = enforced ? db.all(sql.raw('PRAGMA foreign_key_check')) : []

  for (const statement of CUSTOM_SQL_STATEMENTS) {
    db.run(sql.raw(statement))
  }
  return { repairedEdges, taskOwnershipRepair, violations }
}

function isForeignKeysEnforced(db: DbType): boolean {
  const rows = db.all<{ foreign_keys?: number }>(sql.raw('PRAGMA foreign_keys'))
  return Number(rows[0]?.foreign_keys ?? 0) === 1
}
