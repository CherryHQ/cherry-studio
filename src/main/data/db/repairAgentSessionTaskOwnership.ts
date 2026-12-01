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
 * static statements), so ensure the old column exists before `migrate()` runs:
 * - new schema (`task_id` present, `task_schedule_id` missing): add the old
 *   column back and backfill it from `task_id`, so 0035's `coalesce` preserves
 *   the value instead of throwing;
 * - pre-feature schema (neither column): add a nullable `task_schedule_id`
 *   so the `SELECT` in 0035 succeeds;
 * - old schema (`task_schedule_id` present): nothing to do.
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
