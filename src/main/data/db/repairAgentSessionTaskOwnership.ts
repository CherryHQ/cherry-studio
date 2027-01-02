import { sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'

import type { DbType } from './types'

/**
 * Outcome of the 0035 task-ownership repair, returned (not logged) so the
 * database upgrade worker — which cannot construct the main-thread logger —
 * can load this module. Callers report the outcome via `reportMigrationResult`
 * on the main thread.
 */
export interface TaskOwnershipRepairOutcome {
  restoredColumn: boolean
  markedApplied: boolean
  skipped: boolean
  error?: string
}

const TASK_OWNERSHIP_NOOP: TaskOwnershipRepairOutcome = {
  restoredColumn: false,
  markedApplied: false,
  skipped: true
}

/**
 * Version-switch guard for migration 0035 (#24453).
 *
 * 0035 rebuilds `agent_session` renaming `task_schedule_id` → `task_id` with
 * `coalesce("task_schedule_id", <job lookup>)` and derives
 * `is_task_reuse_target` from `task_schedule_id IS NOT NULL`. Switching
 * between 2.1.10 (still on `task_schedule_id`) and 2.2.1 (already on
 * `task_id`) can replay 0035 against a schema that no longer has the old
 * column — the migration then fails with
 * `no such column: agent_session_task_schedule_id` and the app no longer
 * opens.
 *
 * Making the shipped `.sql` conditional is not possible (drizzle-kit emits
 * static statements), so ensure the old column exists before `migrate()` runs,
 * but only when 0035 is actually pending per the migrator's watermark:
 * - old schema (`task_schedule_id` present): nothing to do;
 * - post-0035 or skipped-0035 DBs (journal watermark `MAX(created_at)` at or
 *   past 0035): nothing to do — the column was intentionally dropped and
 *   re-adding it would leave a stray column. Drizzle skips 0035 when a later
 *   row is present (it only compares the latest timestamp), so the guard must
 *   match that watermark instead of checking for a single 0035 row;
 * - already-migrated schema (`task_id` present, old column missing) with 0035
 *   pending: do NOT backfill `task_schedule_id` from `task_id`. Backfilling
 *   all rows turns one-off task sessions into reuse targets
 *   (`task_schedule_id IS NOT NULL`) and violates the partial unique index
 *   when two sessions share a task. Instead mark 0035 applied in the journal
 *   with its canonical bundled hash — so the replay is skipped and both
 *   `task_id` and `is_task_reuse_target` stay intact — but only when the
 *   applied schema and preceding journal chain verify against the bundled
 *   migrations. A placeholder hash would fail restore's exact
 *   migration-prefix admission check and be reported as a newer-version
 *   backup. Later migrations (0036+) still run because their timestamps are
 *   greater than the watermark;
 * - truncated migration folders (test `replayMigration` fixtures that stop
 *   before 0035): nothing to do — inserting a 0035 journal row would lift the
 *   watermark past the fixture's tip and silently skip the migration under
 *   test;
 * - pre-feature DBs (before 0005, neither column): nothing to do — 0005 will
 *   create the column, and pre-creating it here would make 0005 fail with
 *   `duplicate column name`.
 *
 * Idempotent and safe to run on every boot before migrations.
 */
export function repairAgentSessionTaskOwnership(db: DbType, migrationsFolder?: string): TaskOwnershipRepairOutcome {
  try {
    const table = db.get<{ name?: string }>(
      sql`SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'agent_session'`
    )
    if (!table?.name) return TASK_OWNERSHIP_NOOP

    const columns = db.all<{ name: string }>(sql.raw(`PRAGMA table_info(agent_session)`))
    const names = new Set(columns.map((column) => column.name))
    if (names.has('task_schedule_id')) return TASK_OWNERSHIP_NOOP

    const WHEN_0005 = 1785848624191
    const WHEN_0035 = 1794176949635

    // Only repair when 0035 is about to run. Post-0035 databases intentionally
    // lack `task_schedule_id`; pre-0005 databases will get it from 0005 itself.
    // `__drizzle_migrations` carries only (hash, created_at) where created_at
    // is the journal `when` millis — see restore/appliedChain.ts. Drizzle's
    // migrator uses `MAX(created_at)` as its watermark and runs every migration
    // with `folderMillis` greater than that single value.
    const journal = db.get<{ name?: string }>(
      sql`SELECT name FROM sqlite_schema WHERE type = 'table' AND name = '__drizzle_migrations'`
    )
    if (journal?.name) {
      const maxRow = db.get<{ max?: number | null }>(sql`SELECT MAX(created_at) AS max FROM __drizzle_migrations`)
      const max = maxRow?.max ?? null
      // Watermark at or past 0035: 0035 already applied, or skipped because a
      // later migration is recorded. Either way 0035 will not run — do not
      // leave a stray `task_schedule_id` column behind.
      if (max !== null && max >= WHEN_0035) return TASK_OWNERSHIP_NOOP

      // 0035 pending (no rows yet, or watermark before 0035).
      if (names.has('task_id')) {
        // Already-migrated schema but journal says 0035 pending (e.g. journal
        // reset, downgraded file). Running 0035 now would derive
        // `is_task_reuse_target` from the backfilled column and corrupt
        // one-off sessions into reuse targets. Mark 0035 applied so the replay
        // is skipped and task ownership + reuse flag stay intact.
        const markedApplied = markTaskOwnershipApplied(db, migrationsFolder, WHEN_0035)
        return markedApplied ? { restoredColumn: false, markedApplied: true, skipped: false } : TASK_OWNERSHIP_NOOP
      }

      // No new column yet: pre-0005 DBs get the column from 0005 itself.
      if (max === null || max < WHEN_0005) return TASK_OWNERSHIP_NOOP
    } else if (!names.has('task_id')) {
      // Fresh database with no migration history: let 0005 create the column.
      return TASK_OWNERSHIP_NOOP
    } else {
      // Schema already carries the new column but there is no journal to
      // record it in (e.g. manually cleared). Do not add a stray old column;
      // the migrator will rebuild history from scratch and fail loudly rather
      // than silently corrupting reuse flags.
      return TASK_OWNERSHIP_NOOP
    }

    // Old column missing, 0035 pending, 0005 already ran, no new column yet —
    // 0035 would fail reading it. Re-add as nullable TEXT (matches the
    // pre-0035 snapshot) so the migration's SELECT succeeds. No backfill: there
    // is no `task_id` to preserve in this state.
    db.run(sql.raw(`ALTER TABLE agent_session ADD COLUMN task_schedule_id TEXT`))
    return { restoredColumn: true, markedApplied: false, skipped: false }
  } catch (error) {
    // Never block boot on a best-effort repair; migrate() will surface a real failure.
    // Logged on the main thread via `reportMigrationResult`; the worker must stay logger-free.
    return {
      restoredColumn: false,
      markedApplied: false,
      skipped: true,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

/**
 * Record 0035 as applied using its canonical bundled hash, so the replay is
 * skipped without corrupting `is_task_reuse_target` — and without poisoning
 * restore's exact prefix check (which item-wise compares journal hashes).
 * Skips when 0035 is absent from the given migration folder (truncated test
 * fixtures) or when the preceding journal chain does not verify, so a forked
 * database fails loudly in `migrate()` instead of gaining a false record.
 */
function markTaskOwnershipApplied(db: DbType, migrationsFolder: string | undefined, when0035: number): boolean {
  let bundled: { folderMillis: number; hash: string }[]
  try {
    if (!migrationsFolder) return false
    bundled = readMigrationFiles({ migrationsFolder })
  } catch {
    return false
  }
  const entry = bundled.find((migration) => migration.folderMillis === when0035)
  // 0035 not bundled (truncated fixture folder): inserting its row would lift
  // the watermark past the fixture tip and skip the migration under test.
  if (!entry) return false
  const bundledByWhen = new Map(bundled.map((migration) => [migration.folderMillis, migration.hash]))
  const rows = db.all<{ hash: string; created_at: number | string }>(
    sql`SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at`
  )
  // The restore gate item-wise prefix-compares the journal chain against the
  // bundled sequence: a gapped chain (missing earlier row) is rejected as a
  // newer-version backup even when every present row matches. Only vouch for
  // 0035 when the complete ordered prefix through 0034 is present.
  const expectedPrefix = bundled
    .filter((migration) => migration.folderMillis < when0035)
    .sort((a, b) => a.folderMillis - b.folderMillis)
  const prefixRows = rows
    .filter((row) => Number(row.created_at) < when0035)
    .sort((a, b) => Number(a.created_at) - Number(b.created_at))
  if (prefixRows.length !== expectedPrefix.length) return false
  for (let index = 0; index < expectedPrefix.length; index += 1) {
    if (Number(prefixRows[index].created_at) !== expectedPrefix[index].folderMillis) return false
    if (prefixRows[index].hash !== expectedPrefix[index].hash) return false
  }
  // Also reject unexpected extra rows before 0035 (covered by length check
  // above) and keep the original per-row guard for defense in depth.
  for (const row of rows) {
    const when = Number(row.created_at)
    if (when >= when0035) continue
    // Preceding chain must match the bundle exactly; otherwise this database
    // forked and a 0035 record would vouch for history it does not have.
    if (bundledByWhen.get(when) !== row.hash) return false
  }
  const has0035 = db.get<{ one?: number }>(
    sql`SELECT 1 AS one FROM __drizzle_migrations WHERE created_at = ${when0035}`
  )
  if (has0035?.one !== 1) {
    db.run(sql`INSERT INTO __drizzle_migrations (hash, created_at) VALUES (${entry.hash}, ${when0035})`)
    return true
  }
  return true
}
