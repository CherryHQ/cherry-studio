import { sql } from 'drizzle-orm'

import { loggerService } from '@logger'

import type { DbType } from './types'

const logger = loggerService.withContext('applyMigrations')

/**
 * Version-switch guard for migration 0035 (#24453).
 *
 * 0035 rebuilds `agent_session` renaming `task_schedule_id` → `task_id` with
 * `coalesce("task_schedule_id", <job lookup>)`. Switching between 2.1.10
 * (still on `task_schedule_id`) and 2.2.1 (already on `task_id`) can replay
 * 0035 against a schema that no longer has the old column — the migration
 * then fails with `no such column: agent_session_task_schedule_id` and the
 * app no longer opens.
 *
 * Making the shipped `.sql` conditional is not possible (drizzle-kit emits
 * static statements), so ensure the old column exists before `migrate()` runs,
 * but only when 0035 is actually pending:
 * - new schema (`task_id` present, `task_schedule_id` missing, 0035 not yet
 *   recorded): re-add the old column and backfill it from `task_id`, so
 *   0035's `coalesce` preserves the value instead of throwing;
 * - old schema (`task_schedule_id` present): nothing to do;
 * - pre-feature DBs (before 0005, neither column, 0035 not pending yet):
 *   nothing to do — 0005 will create the column, and pre-creating it here
 *   would make 0005 fail with `duplicate column name`;
 * - post-0035 DBs (0035 already recorded): nothing to do — the column was
 *   intentionally dropped and re-adding it would leave a stray column.
 *
 * Idempotent and safe to run on every boot before migrations.
 */
export function repairAgentSessionTaskOwnership(db: DbType): void {
  try {
    const table = db.get<{ name?: string }>(
      sql`SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'agent_session'`
    )
    if (!table?.name) return

    const columns = db.all<{ name: string }>(sql.raw(`PRAGMA table_info(agent_session)`))
    const names = new Set(columns.map((column) => column.name))
    if (names.has('task_schedule_id')) return

    // Only repair when 0035 is about to run. Post-0035 databases intentionally
    // lack `task_schedule_id`; pre-0005 databases will get it from 0005 itself.
    // `__drizzle_migrations` carries only (hash, created_at) where created_at
    // is the journal `when` millis — see restore/appliedChain.ts.
    const journal = db.get<{ name?: string }>(
      sql`SELECT name FROM sqlite_schema WHERE type = 'table' AND name = '__drizzle_migrations'`
    )
    if (journal?.name) {
      const WHEN_0005 = 1785848624191
      const WHEN_0035 = 1794176949635
      const has0035 = db.get<{ one?: number }>(
        sql`SELECT 1 AS one FROM __drizzle_migrations WHERE created_at = ${WHEN_0035}`
      )
      if (has0035?.one === 1) return
      const has0005 = db.get<{ one?: number }>(
        sql`SELECT 1 AS one FROM __drizzle_migrations WHERE created_at = ${WHEN_0005}`
      )
      // 0035 pending but 0005 never ran: 0005 will create the column.
      // The `task_id` check covers downgraded files whose journal was reset
      // but whose schema already carries the new column.
      if (!has0005 && !names.has('task_id')) return
    } else if (!names.has('task_id')) {
      // Fresh database with no migration history: let 0005 create the column.
      return
    }

    // Old column missing — 0035 would fail reading it. Re-add as nullable TEXT
    // (matches the pre-0035 snapshot) so the migration's SELECT succeeds.
    db.run(sql.raw(`ALTER TABLE agent_session ADD COLUMN task_schedule_id TEXT`))

    if (names.has('task_id')) {
      // Preserve the already-migrated value through 0035's coalesce().
      db.run(sql.raw(`UPDATE agent_session SET task_schedule_id = task_id WHERE task_schedule_id IS NULL`))
      logger.info('Restored agent_session.task_schedule_id before task-ownership migration', {})
    }
  } catch (error) {
    // Never block boot on a best-effort repair; migrate() will surface a real failure.
    logger.warn('Agent session task-ownership repair skipped', {
      error: error instanceof Error ? error.message : String(error)
    })
  }
}
