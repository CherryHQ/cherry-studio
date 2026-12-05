import { and, asc, count, desc, eq, inArray, isNotNull, lte, max, notInArray, type SQL, sql } from 'drizzle-orm'

import { application } from '@application'
import { type InsertJobFileRefRow, jobFileRefTable } from '@data/db/schemas/fileRelations'
import { type InsertJobRow, type JobRow, jobScheduleTable, jobTable } from '@data/db/schemas/job'
import { defaultHandlersFor, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx } from '@data/db/types'
import { timestampToISO } from '@data/services/utils/rowMappers'
import { loggerService } from '@logger'
import {
  ACTIVE_JOB_STATUSES,
  type JobError,
  JobErrorSchema,
  type JobSnapshot,
  type JobStatus,
  TERMINAL_JOB_STATUSES
} from '@shared/data/api/schemas/jobs'

const logger = loggerService.withContext('JobService')

export interface JobListFilter {
  status?: JobStatus[]
  queue?: string
  /** Single type (`eq`) or a set (`inArray`). An empty array means "no filter" (matches the `status` convention). */
  type?: string | string[]
  scheduleId?: string
  parentId?: string
  limit?: number
  offset?: number
}

type TerminalJobStatus = (typeof TERMINAL_JOB_STATUSES)[number]

export type JobScheduleRunState =
  | { kind: 'running' }
  | { kind: 'unfinished' }
  /**
   * `finishedAt` is the display/ordering timestamp: for cancelled runs with a
   * recorded cancelRequestedAt it is the cancel-request time (the row's real
   * finishedAt may be much later when recovery settles it), otherwise the
   * terminal-transition time.
   */
  | { kind: 'terminal'; status: TerminalJobStatus; finishedAt: number; outputKind?: string }

type ActiveJobScheduleRow = {
  scheduleId: string
  /** SQLite `EXISTS` yields 0 | 1. */
  running: number
}

type TerminalJobScheduleRunStateRow = {
  scheduleId: string
  status: JobStatus
  finishedAt: number
  outputKind: string | null
}

type CancellingJobScheduleRow = {
  scheduleId: string
  /** NULL only for rows violating the write-site invariant (e.g. downgrade skew); the consumer guard drops them. */
  cancelRequestedAt: number | null
}

function isTerminalJobStatus(status: JobStatus): status is TerminalJobStatus {
  return TERMINAL_JOB_STATUSES.some((terminalStatus) => terminalStatus === status)
}

/**
 * Owning entity service for `jobTable` and its `job_file_ref` association rows.
 * JobManager, DataApi handlers, and the async-job enqueue paths reach both tables
 * through this service — no direct Drizzle access elsewhere.
 *
 * Tx-scoped methods (suffix `Tx`) accept a `DbOrTx` so JobManager can call them
 * inside its dispatch transaction (Layer 0 + Layer 1 mutex protect the section).
 * Non-tx methods use the singleton db handle via `this.getDb()`.
 */
export class JobService {
  private getDb(): DbOrTx {
    return application.get('DbService').getDb()
  }

  // ---------------- Read ----------------

  /**
   * WHERE composition shared by `list()` and `count()` — keeps the
   * `count(f) === list(f).length` contract structural instead of mirrored by hand.
   * Empty arrays (`status: []`, `type: []`) mean "no filter".
   */
  private listConditions(filter: Omit<JobListFilter, 'limit' | 'offset'>): SQL[] {
    const conditions: SQL[] = []
    if (filter.status?.length) conditions.push(inArray(jobTable.status, filter.status))
    if (filter.queue) conditions.push(eq(jobTable.queue, filter.queue))
    if (Array.isArray(filter.type)) {
      if (filter.type.length) conditions.push(inArray(jobTable.type, filter.type))
    } else if (filter.type) {
      conditions.push(eq(jobTable.type, filter.type))
    }
    if (filter.scheduleId) conditions.push(eq(jobTable.scheduleId, filter.scheduleId))
    if (filter.parentId) conditions.push(eq(jobTable.parentId, filter.parentId))
    return conditions
  }

  list(filter: JobListFilter = {}): JobSnapshot[] {
    const db = this.getDb()
    const conditions = this.listConditions(filter)

    const baseQuery = conditions.length
      ? db
          .select()
          .from(jobTable)
          .where(and(...conditions))
          .orderBy(desc(jobTable.createdAt), desc(jobTable.id))
      : db.select().from(jobTable).orderBy(desc(jobTable.createdAt), desc(jobTable.id))

    // SQLite uses LIMIT -1 for an unbounded offset. Drizzle omits a negative numeric limit unless it is bound.
    const rows = baseQuery
      .limit(sql.placeholder('limit'))
      .offset(filter.offset ?? 0)
      .all({ limit: filter.limit ?? -1 })

    return rows.map((r) => this.rowToSnapshot(r))
  }

  /**
   * Total count of jobs matching the same filter shape as `list()`. WHERE
   * composition mirrors `list()` so `count(f) === list(f).length` when no
   * pagination is applied.
   */
  count(filter: Omit<JobListFilter, 'limit' | 'offset'> = {}): number {
    const db = this.getDb()
    const conditions = this.listConditions(filter)

    const query = conditions.length
      ? db
          .select({ count: count() })
          .from(jobTable)
          .where(and(...conditions))
      : db.select({ count: count() }).from(jobTable)

    const [r] = query.all()
    return r?.count ?? 0
  }

  getById(id: string): JobSnapshot | null {
    const [row] = this.getDb().select().from(jobTable).where(eq(jobTable.id, id)).limit(1).all()
    return row ? this.rowToSnapshot(row) : null
  }

  /**
   * Find any non-terminal job with the given idempotency key. JobManager.enqueue
   * calls this for cross-restart deduplication: if a result is returned, reuse
   * the existing job's handle instead of creating a new row.
   */
  findActiveByIdempotencyKey(key: string): JobSnapshot | null {
    return this.findActiveByIdempotencyKeyTx(this.getDb(), key)
  }

  /**
   * The last N terminal jobs for a schedule, ordered by finishedAt DESC.
   * Used by handler.onSettled to implement circuit-breaker logic without a
   * separate tracker table — jobTable is the single source of truth.
   */
  listRecentTerminalByScheduleId(scheduleId: string, limit: number): JobSnapshot[] {
    const rows = this.getDb()
      .select()
      .from(jobTable)
      .where(and(eq(jobTable.scheduleId, scheduleId), inArray(jobTable.status, TERMINAL_JOB_STATUSES)))
      // Tie order is load-bearing and must match the GC prunes below: ids are
      // UUID v7 (time-ordered), so desc(id) deterministically picks the
      // latest-created row among same-finishedAt ties - the same row the TTL
      // exemption and the count prune treat as "latest".
      .orderBy(desc(jobTable.finishedAt), desc(jobTable.id))
      .limit(limit)
      .all()
    return rows.map((r) => this.rowToSnapshot(r))
  }

  /**
   * Batch schedule-level state read for list projections.
   *
   * Non-terminal rows with cancelRequested=true project as terminal `cancelled`
   * at `cancelRequestedAt`: their fate is sealed — the live cancel path and
   * startup recovery both end them as cancelled, but recovery's direct DB write
   * bypasses onSettled and emits no read-model notification, so counting such a
   * row as active would leave already-fetched lists showing "running" forever.
   * Settled cancelled rows keep projecting `cancelRequestedAt` (their real
   * `finishedAt` is the settle time — up to a process lifetime later for
   * recovery), so the winner and timestamp are identical before and after the
   * sweep.
   */
  getRunStatesByScheduleIds(type: string, scheduleIds: readonly string[]): Map<string, JobScheduleRunState> {
    const uniqueScheduleIds = [...new Set(scheduleIds)]
    if (uniqueScheduleIds.length === 0) return new Map()

    const db = this.getDb()
    const requestedSchedules = () =>
      sql`WITH requested_schedules(schedule_id) AS (VALUES ${sql.join(
        uniqueScheduleIds.map((scheduleId) => sql`(${scheduleId})`),
        sql`, `
      )})`
    const terminalStatuses = sql.join(
      TERMINAL_JOB_STATUSES.map((status) => sql`${status}`),
      sql`, `
    )

    // Active rows have finished_at=NULL; the composite index makes each EXISTS
    // a single seek even with an unbounded pending backlog.
    const activeRows = db.all<ActiveJobScheduleRow>(sql`
      ${requestedSchedules()}
      SELECT
        requested.schedule_id AS "scheduleId",
        EXISTS (
          SELECT 1
          FROM job INDEXED BY job_schedule_id_finished_at_idx
          WHERE job.schedule_id = requested.schedule_id
            AND job.finished_at IS NULL
            AND job.type = ${type}
            AND job.status = 'running'
            AND job.cancel_requested = 0
        ) AS "running"
      FROM requested_schedules AS requested
      WHERE EXISTS (
        SELECT 1
        FROM job INDEXED BY job_schedule_id_finished_at_idx
        WHERE job.schedule_id = requested.schedule_id
          AND job.finished_at IS NULL
          AND job.type = ${type}
          AND job.cancel_requested = 0
      )
    `)

    const cancellingRows = db.all<CancellingJobScheduleRow>(sql`
      ${requestedSchedules()}
      SELECT
        requested.schedule_id AS "scheduleId",
        cancelling.cancel_requested_at AS "cancelRequestedAt"
      FROM requested_schedules AS requested
      JOIN job AS cancelling ON cancelling.id = (
        SELECT candidate.id
        FROM job AS candidate INDEXED BY job_schedule_id_finished_at_idx
        WHERE candidate.schedule_id = requested.schedule_id
          AND candidate.finished_at IS NULL
          AND candidate.cancel_requested = 1
          AND candidate.type = ${type}
        ORDER BY candidate.cancel_requested_at DESC
        LIMIT 1
      )
    `)

    // effective_finished_at: cancelled rows sort/display by their cancel-request
    // time so the projection stays put when recovery later settles finished_at.
    const terminalRows = db.all<TerminalJobScheduleRunStateRow>(sql`
      ${requestedSchedules()}
      SELECT
        requested.schedule_id AS "scheduleId",
        terminal.status,
        CASE
          WHEN terminal.status = 'cancelled' AND terminal.cancel_requested_at IS NOT NULL
          THEN terminal.cancel_requested_at
          ELSE terminal.finished_at
        END AS "finishedAt",
        CASE WHEN json_valid(terminal.output) THEN json_extract(terminal.output, '$.kind') END AS "outputKind"
      FROM requested_schedules AS requested
      JOIN job AS terminal ON terminal.id = (
        SELECT candidate.id
        FROM job AS candidate INDEXED BY job_schedule_id_finished_at_idx
        WHERE candidate.schedule_id = requested.schedule_id
          AND candidate.finished_at IS NOT NULL
          AND candidate.status IN (${terminalStatuses})
          AND candidate.type = ${type}
        ORDER BY CASE
          WHEN candidate.status = 'cancelled' AND candidate.cancel_requested_at IS NOT NULL
          THEN candidate.cancel_requested_at
          ELSE candidate.finished_at
        END DESC,
          -- Tie: the row with a real outcome beats the settled optimistic
          -- cancel, matching the strict-> merge rule below across the sweep.
          (candidate.status = 'cancelled' AND candidate.cancel_requested_at IS NOT NULL) ASC
        LIMIT 1
      )
    `)

    const runningByScheduleId = new Map(activeRows.map((row) => [row.scheduleId, row.running === 1]))
    const terminalByScheduleId = new Map(terminalRows.map((row) => [row.scheduleId, row]))
    const cancelRequestedAtByScheduleId = new Map(cancellingRows.map((row) => [row.scheduleId, row.cancelRequestedAt]))

    return new Map(
      uniqueScheduleIds.flatMap((scheduleId): Array<[string, JobScheduleRunState]> => {
        const running = runningByScheduleId.get(scheduleId)
        if (running !== undefined) return [[scheduleId, { kind: running ? 'running' : 'unfinished' }]]

        const terminal = terminalByScheduleId.get(scheduleId)
        // Strict > : on a timestamp tie the persisted terminal row beats the
        // optimistic cancelled projection.
        const cancellingAt = cancelRequestedAtByScheduleId.get(scheduleId)
        if (cancellingAt != null && (!terminal || cancellingAt > terminal.finishedAt)) {
          return [[scheduleId, { kind: 'terminal', status: 'cancelled', finishedAt: cancellingAt }]]
        }
        if (!terminal || !isTerminalJobStatus(terminal.status)) return []
        return [
          [
            scheduleId,
            {
              kind: 'terminal',
              status: terminal.status,
              finishedAt: terminal.finishedAt,
              ...(typeof terminal.outputKind === 'string' ? { outputKind: terminal.outputKind } : {})
            }
          ]
        ]
      })
    )
  }

  // ---------------- Write (non-tx thin wrappers over Tx versions) ----------------

  /**
   * Non-tx write methods in this section are thin wrappers over their `*Tx`
   * counterparts, passing the bare connection — a single statement is atomic
   * on better-sqlite3's one connection and needs no explicit transaction.
   *
   * Use the `*Tx` versions directly when composing multiple writes into one
   * transaction (recovery, batch operations, `JobManager.enqueueTx`).
   */

  create(dto: InsertJobRow): JobSnapshot {
    return this.createTx(this.getDb(), dto)
  }

  // ---------------- Tx-scoped (inside JobManager.dispatch transaction) ----------------

  /**
   * Insert a job row inside the caller's transaction. `withSqliteErrors` lives
   * here so both `create` and transactional callers surface typed errors
   * (e.g. an idempotency-key unique violation).
   */
  createTx(tx: DbOrTx, dto: InsertJobRow): JobSnapshot {
    const result = withSqliteErrors(
      () => tx.insert(jobTable).values(dto).returning().all(),
      defaultHandlersFor('Job', dto.id ?? '<auto>')
    )
    const row = result[0]
    if (!row) throw new Error('jobService.create returned no row')
    return this.rowToSnapshot(row)
  }

  /**
   * Register the `job_file_ref` rows for the file entries an enqueued job reads
   * (today: the async image-generation job's input images / mask). The ids also
   * live in the job's `input` JSON, but the cleanup anti-join cannot see JSON —
   * these rows are what keep `delete_when_unreferenced` inputs alive for the
   * job's lifetime, and deleting the job row cascades them away, releasing the
   * inputs for reclaim (file-entry-cleanup.md §5.1).
   *
   * Tx-scoped so the caller can compose it with `JobManager.enqueueTx` in one
   * transaction: the job row and its refs must land or roll back together, or a
   * recoverable job could run with unprotected inputs.
   *
   * A plain insert, deliberately: unlike painting refs — re-registered wholesale
   * on every update, hence their `onConflictDoNothing` — a job's refs are written
   * once at enqueue against a freshly-created job id. A `(fileEntryId, sourceId,
   * role)` collision would mean the caller built duplicate rows for one job, which
   * is a caller bug worth surfacing as a rolled-back enqueue rather than silently
   * coalescing.
   */
  addFileRefsTx(tx: DbOrTx, rows: InsertJobFileRefRow[]): void {
    if (rows.length === 0) return
    tx.insert(jobFileRefTable).values(rows).run()
  }

  /**
   * `findActiveByIdempotencyKey` reading through the caller's transaction, so
   * `JobManager.enqueueTx` sees a consistent view of the key within its tx.
   */
  findActiveByIdempotencyKeyTx(tx: DbOrTx, key: string): JobSnapshot | null {
    const [row] = tx
      .select()
      .from(jobTable)
      .where(and(eq(jobTable.idempotencyKey, key), inArray(jobTable.status, ACTIVE_JOB_STATUSES)))
      .limit(1)
      .all()
    return row ? this.rowToSnapshot(row) : null
  }

  /**
   * Count currently-running jobs for a queue — checks queue concurrency.
   * Only `running` counts toward the cap: pending/delayed jobs are queued or
   * waiting on backoff and occupy no worker slot (mirrors `countRunningGlobalTx`).
   * Counting them would deadlock the queue once its backlog reaches concurrency.
   */
  countRunningByQueueTx(tx: DbOrTx, queue: string): number {
    const [r] = tx
      .select({ count: count() })
      .from(jobTable)
      .where(and(eq(jobTable.queue, queue), eq(jobTable.status, 'running')))
      .all()
    return r?.count ?? 0
  }

  /**
   * Count currently-running jobs across all queues — checks globalMaxConcurrency.
   * Only `running` counts toward the global cap: pending/delayed do not occupy
   * worker slots.
   */
  countRunningGlobalTx(tx: DbOrTx): number {
    const [r] = tx.select({ count: count() }).from(jobTable).where(eq(jobTable.status, 'running')).all()
    return r?.count ?? 0
  }

  /**
   * Atomically claim the next pending job in a queue and transition it to
   * running. The double-mutex (Layer 0 global + Layer 1 per-queue) outside this
   * tx ensures no two callers race on the same queue.
   *
   * `cancelRequested=false` is part of the WHERE clause so a cancel() call
   * that flipped the flag while the row was still pending cannot lose the
   * race against dispatch — see the cancel pending→running race fix. The
   * UPDATE re-checks both conditions for belt-and-suspenders correctness.
   */
  claimNextPendingTx(tx: DbOrTx, queue: string): JobRow | null {
    const now = Date.now()
    const [candidate] = tx
      .select()
      .from(jobTable)
      .where(
        and(
          eq(jobTable.queue, queue),
          eq(jobTable.status, 'pending'),
          eq(jobTable.cancelRequested, false),
          lte(jobTable.scheduledAt, now)
        )
      )
      .orderBy(asc(jobTable.priority), asc(jobTable.scheduledAt))
      .limit(1)
      .all()
    if (!candidate) return null

    const updated = tx
      .update(jobTable)
      .set({ status: 'running', startedAt: now, updatedAt: now })
      .where(and(eq(jobTable.id, candidate.id), eq(jobTable.status, 'pending'), eq(jobTable.cancelRequested, false)))
      .returning()
      .all()
    return updated[0] ?? null
  }

  /** Move a job to a terminal state, persisting output and/or error. */
  /** @returns false when the row was already terminal — an earlier finalize won. */
  setTerminalTx(
    tx: DbOrTx,
    jobId: string,
    status: 'completed' | 'failed' | 'cancelled',
    output: unknown | undefined,
    error: JobError | null
  ): boolean {
    const now = Date.now()
    const result = tx
      .update(jobTable)
      .set({
        status,
        finishedAt: now,
        updatedAt: now,
        // Drizzle JSON columns: pass JS value (incl. null) directly; the ORM
        // handles serialization. `undefined` is the "don't update" sentinel,
        // so we explicitly write `null` to clear output when not provided.
        output: output !== undefined ? output : null,
        error
      })
      // First terminal write wins: `cancel()` force-finalizes a job whose handler
      // ignored the abort signal, and that handler's later resolve must not
      // resurrect the row as 'completed'.
      .where(and(eq(jobTable.id, jobId), notInArray(jobTable.status, [...TERMINAL_JOB_STATUSES])))
      .run()
    return result.changes > 0
  }

  /**
   * Re-schedule a failed job for retry. Caller computes `scheduledAt = now + backoff(attempt+1)`.
   * Resets startedAt; preserves output/scheduleId/idempotencyKey.
   */
  setDelayedRetryTx(tx: DbOrTx, jobId: string, attempt: number, scheduledAt: number, error: JobError | null): void {
    const now = Date.now()
    tx.update(jobTable)
      .set({
        status: 'delayed',
        attempt,
        scheduledAt,
        startedAt: null,
        updatedAt: now,
        error
      })
      .where(eq(jobTable.id, jobId))
      .run()
  }

  setCancelRequestedTx(tx: DbOrTx, jobId: string): void {
    const now = Date.now()
    const activeStatuses = sql.join(
      ACTIVE_JOB_STATUSES.map((status) => sql`${status}`),
      sql`, `
    )
    tx.update(jobTable)
      .set({
        cancelRequested: true,
        // Write-once and only while active — cancel() runs this before checking
        // cancellability; a late stamp would resurface the run as the newest.
        cancelRequestedAt: sql`CASE
          WHEN ${jobTable.status} IN (${activeStatuses})
          THEN COALESCE(${jobTable.cancelRequestedAt}, ${now})
          ELSE ${jobTable.cancelRequestedAt}
        END`,
        updatedAt: now
      })
      .where(eq(jobTable.id, jobId))
      .run()
  }

  /**
   * Atomically replace jobTable.metadata. Used by JobContext.patchMetadata to
   * persist cross-restart state (e.g. remote-poll providerTaskId). Caller
   * passes the merged object — drizzle's JSON column serializes it.
   */
  setMetadataTx(tx: DbOrTx, jobId: string, metadata: Record<string, unknown>): void {
    const now = Date.now()
    tx.update(jobTable).set({ metadata, updatedAt: now }).where(eq(jobTable.id, jobId)).run()
  }

  // ---------------- Startup recovery (JobManager.onReady) ----------------

  /** All jobs currently marked `running` — typically orphans from a crash. */
  getStaleRunning(): JobRow[] {
    return this.getDb().select().from(jobTable).where(eq(jobTable.status, 'running')).all()
  }

  /**
   * All non-terminal jobs across statuses. Recovery uses this for the orphan
   * sweep — a row whose `type` has no registered handler should be cancelled
   * regardless of whether it's running, pending, or delayed. Without this a
   * delayed orphan would silently sit forever (no handler to ever run it,
   * no timer to surface it).
   */
  getStaleActive(): JobRow[] {
    return this.getDb().select().from(jobTable).where(inArray(jobTable.status, ACTIVE_JOB_STATUSES)).all()
  }

  /**
   * All non-terminal jobs for a type, sorted newest first — singleton
   * recovery uses this. `id DESC` is appended as a tiebreaker because
   * `createdAt` resolution is milliseconds and two rows created in the same
   * ms would otherwise leave SQLite's row order implementation-defined.
   * uuidv7 ids are lexicographically monotonic within a millisecond so this
   * gives a deterministic "newest" pick.
   */
  getActiveByType(type: string): JobRow[] {
    return this.getDb()
      .select()
      .from(jobTable)
      .where(and(eq(jobTable.type, type), inArray(jobTable.status, ACTIVE_JOB_STATUSES)))
      .orderBy(desc(jobTable.createdAt), desc(jobTable.id))
      .all()
  }

  /**
   * Distinct (queue, type) pairs across all non-terminal jobs (pending /
   * delayed / running). JobManager.onAllReady uses this after startup recovery
   * to ensure a DispatchQueue exists for each queue that owns recoverable
   * rows — without this, dispatchAll iterates an empty this.queues Map on
   * cold start and recovered pending rows wait until the next enqueue arrives.
   *
   * `delayed` rows are included so the queue is in place ahead of the next
   * promoteDelayedDue tick. `running` is included for cheap insurance —
   * recovery should have transitioned all running rows to pending or cancelled
   * by the time this runs, but keeping them in the result set is harmless.
   *
   * Returned shape: Array<{ queue, type }>. If multiple types share a queue
   * name (legal — enqueue accepts any string), distinct returns one row per
   * (queue, type). The caller's ensureQueue(queueName, concurrency) keeps the
   * FIRST inserted concurrency value (first-writer-wins). All currently
   * shipped callers use type as queue, so this is a forward-compat note.
   */
  getDistinctActiveQueues(): Array<{ queue: string; type: string }> {
    return this.getDb()
      .select({ queue: jobTable.queue, type: jobTable.type })
      .from(jobTable)
      .where(inArray(jobTable.status, ACTIVE_JOB_STATUSES))
      .groupBy(jobTable.queue, jobTable.type)
      .all()
  }

  resetToPendingByIdsTx(tx: DbOrTx, jobIds: string[]): void {
    if (jobIds.length === 0) return
    const now = Date.now()
    tx.update(jobTable)
      .set({ status: 'pending', startedAt: null, updatedAt: now })
      .where(inArray(jobTable.id, jobIds))
      .run()
  }

  resetToPendingByIds(jobIds: string[]): void {
    if (jobIds.length === 0) return
    this.resetToPendingByIdsTx(application.get('DbService').getDb(), jobIds)
  }

  cancelByIdsTx(tx: DbOrTx, jobIds: string[], error: JobError | null): void {
    if (jobIds.length === 0) return
    const now = Date.now()
    tx.update(jobTable)
      .set({
        status: 'cancelled',
        finishedAt: now,
        updatedAt: now,
        error
      })
      .where(inArray(jobTable.id, jobIds))
      .run()
  }

  cancelByIds(jobIds: string[], error: JobError | null): void {
    if (jobIds.length === 0) return
    this.cancelByIdsTx(application.get('DbService').getDb(), jobIds, error)
  }

  /**
   * Cancel all non-terminal jobs matching a queue/type filter. Splits targets:
   *   - running rows: mark cancelRequested=true. Caller aborts the in-flight
   *     AbortController; handler observes signal.aborted and terminates;
   *     normal finalize transitions the row to 'cancelled'.
   *   - pending/delayed rows: transition directly to 'cancelled'.
   *
   * Returns `runningIds` (so the caller can abort their controllers) and
   * `transitioned` (count of pending/delayed rows finalized synchronously).
   * Used by JobManager.cancelMany — covers Phase 4 Knowledge reset() and
   * FileProcessing batch cancellation semantics.
   */
  cancelManyTx(
    tx: DbOrTx,
    filter: { queue?: string; type?: string },
    error: JobError | null
  ): { runningIds: string[]; transitioned: number } {
    const conditions: SQL[] = [inArray(jobTable.status, ACTIVE_JOB_STATUSES)]
    if (filter.queue) conditions.push(eq(jobTable.queue, filter.queue))
    if (filter.type) conditions.push(eq(jobTable.type, filter.type))

    const matching = tx
      .select()
      .from(jobTable)
      .where(and(...conditions))
      .all()
    const runningIds = matching.filter((r) => r.status === 'running').map((r) => r.id)
    const nonRunningIds = matching.filter((r) => r.status !== 'running').map((r) => r.id)

    const now = Date.now()
    if (runningIds.length) {
      tx.update(jobTable)
        .set({
          cancelRequested: true,
          cancelRequestedAt: sql`COALESCE(${jobTable.cancelRequestedAt}, ${now})`,
          updatedAt: now
        })
        .where(inArray(jobTable.id, runningIds))
        .run()
    }
    let transitioned = 0
    if (nonRunningIds.length) {
      const result = tx
        .update(jobTable)
        .set({
          status: 'cancelled',
          finishedAt: now,
          updatedAt: now,
          error
        })
        .where(inArray(jobTable.id, nonRunningIds))
        .run()
      transitioned = result.changes
    }
    return { runningIds, transitioned }
  }

  // ---------------- Delayed → pending promotion ----------------

  /**
   * Promote delayed jobs whose `scheduledAt` has passed into `pending` so the
   * dispatch loop picks them up. Returns the count of rows promoted.
   *
   * The `WHERE status='delayed'` guard is intrinsic — only delayed rows are
   * promotion candidates — so the operation is naturally idempotent.
   */
  promoteDelayedDueTx(tx: DbOrTx, now: number): number {
    const result = tx
      .update(jobTable)
      .set({ status: 'pending', updatedAt: now })
      .where(and(eq(jobTable.status, 'delayed'), lte(jobTable.scheduledAt, now)))
      .run()
    return result.changes
  }

  promoteDelayedDue(now: number): number {
    return this.promoteDelayedDueTx(application.get('DbService').getDb(), now)
  }

  // ---------------- GC ----------------

  /**
   * Delete terminal jobs whose finishedAt is older than the cutoff - except each
   * LIVE schedule's single latest terminal row. "Latest" is (finishedAt DESC,
   * id DESC): ids are UUID v7 (time-ordered), so the tiebreak is deterministic
   * and matches both the dependency gate's limit-1 read and the count prune -
   * all three agree on which row is the latest. The gate
   * (`dependencyBlockReason` in runAgentTask) accepts a dependency run of any
   * age when `withinMinutes` is unset, so letting TTL delete that row would
   * silently turn "ran successfully long ago" into 'dependency not run' and
   * stall >7-day-cadence chains forever. Rows of deleted schedules get no
   * exemption - the gate reports 'dependency missing' before reading history -
   * and the scheduleId FK is `onDelete: 'set null'`, so retention stays bounded
   * at exactly one row per live schedule. Tradeoff: an exempted row's
   * file-entry refs survive with it.
   *
   * Query shape (bind-cap safe, index-backed): one indexed MAX-per-schedule
   * aggregation, one small tie-resolving select chunked at 500 schedule pairs
   * (each chunk < 1,003 binds, far under SQLite's 32,766 cap), then a single
   * set-based DELETE whose exemption set lives in a temp table - no
   * JS-collected id lists in SQL text and no per-row correlated subqueries.
   */
  pruneTerminalOlderThanTx(tx: DbOrTx, cutoffMs: number): number {
    // Per-schedule latest finish over terminal rows only; rides the
    // (schedule_id, finished_at) index for the group scan.
    const latestPerSchedule = tx
      .select({ scheduleId: jobTable.scheduleId, maxFinishedAt: max(jobTable.finishedAt) })
      .from(jobTable)
      .where(and(inArray(jobTable.status, TERMINAL_JOB_STATUSES), isNotNull(jobTable.scheduleId)))
      .groupBy(jobTable.scheduleId)
      .all()
    const maxBySchedule = new Map<string, number>()
    for (const row of latestPerSchedule) {
      if (row.scheduleId && row.maxFinishedAt !== null) maxBySchedule.set(row.scheduleId, row.maxFinishedAt)
    }

    const winnerIds: string[] = []
    if (maxBySchedule.size > 0) {
      const liveScheduleIds = new Set(
        tx
          .select({ id: jobScheduleTable.id })
          .from(jobScheduleTable)
          .all()
          .map((r) => r.id)
      )
      const pairs = [...maxBySchedule.entries()].filter(([scheduleId]) => liveScheduleIds.has(scheduleId))
      // Chunked tie resolution: each chunk binds <= 500 schedule ids + 500
      // timestamps + 3 statuses. Rows over-selected by the cross product are
      // filtered back to exact (scheduleId, maxFinishedAt) pairs here; the
      // index serves the per-combination seeks.
      const CHUNK = 500
      for (let i = 0; i < pairs.length; i += CHUNK) {
        const chunk = pairs.slice(i, i + CHUNK)
        const candidates = tx
          .select({ id: jobTable.id, scheduleId: jobTable.scheduleId, finishedAt: jobTable.finishedAt })
          .from(jobTable)
          .where(
            and(
              inArray(jobTable.status, TERMINAL_JOB_STATUSES),
              inArray(
                jobTable.scheduleId,
                chunk.map(([scheduleId]) => scheduleId)
              ),
              inArray(jobTable.finishedAt, [...new Set(chunk.map(([, maxFinishedAt]) => maxFinishedAt))])
            )
          )
          .all()
        const winnerBySchedule = new Map<string, string>()
        for (const r of candidates) {
          if (r.scheduleId === null || r.finishedAt === null || maxBySchedule.get(r.scheduleId) !== r.finishedAt) {
            continue
          }
          const current = winnerBySchedule.get(r.scheduleId)
          if (current === undefined || r.id > current) winnerBySchedule.set(r.scheduleId, r.id)
        }
        winnerIds.push(...winnerBySchedule.values())
      }
    }

    // Set-based delete with the exemption set in a temp table: zero id binds,
    // temp-PK probe per candidate row, constant statement shape at any scale.
    tx.run(sql`CREATE TEMP TABLE IF NOT EXISTS job_gc_exempt (id TEXT PRIMARY KEY)`)
    tx.run(sql`DELETE FROM job_gc_exempt`)
    const INSERT_CHUNK = 500
    for (let i = 0; i < winnerIds.length; i += INSERT_CHUNK) {
      const chunk = winnerIds.slice(i, i + INSERT_CHUNK)
      tx.run(
        sql`INSERT OR IGNORE INTO job_gc_exempt (id) VALUES ${sql.join(
          chunk.map((id) => sql`(${id})`),
          sql`, `
        )}`
      )
    }
    const result = tx.run(sql`
      DELETE FROM ${jobTable}
      WHERE ${jobTable.status} IN (${sql.join(
        TERMINAL_JOB_STATUSES.map((status) => sql`${status}`),
        sql`, `
      )})
        AND ${jobTable.finishedAt} <= ${cutoffMs}
        AND ${jobTable.id} NOT IN (SELECT id FROM job_gc_exempt)
    `)
    tx.run(sql`DELETE FROM job_gc_exempt`)
    return result.changes
  }

  pruneTerminalOlderThan(cutoffMs: number): number {
    // Single write tx so the temp-table steps and the delete are atomic with
    // the caller-visible boundary, like the count prune below.
    const dbService = application.get('DbService')
    return dbService.withWriteTx((tx) => this.pruneTerminalOlderThanTx(tx, cutoffMs))
  }

  /**
   * Keep only the latest `keepPerSchedule` terminal jobs per schedule (jobs
   * without a schedule share one budget per type); delete the rest. Grouping
   * per schedule is load-bearing: a chatty schedule (e.g. a default-on
   * heartbeat ticking every 30 minutes) must not evict the run history of
   * sibling schedules — `listRecentTerminalByScheduleId` circuit breakers and
   * the run log both read that history. At Phase 1 scale (thousands of
   * terminal rows total) this in-memory pass is cheaper than a
   * window-function SQL and portable across SQLite versions.
   */
  pruneTerminalKeepLatestPerScheduleTx(
    tx: DbOrTx,
    keepPerSchedule: number,
    retainedTypes: readonly string[] = []
  ): number {
    const allTerminal = tx
      .select({ id: jobTable.id, type: jobTable.type, scheduleId: jobTable.scheduleId })
      .from(jobTable)
      .where(
        and(
          inArray(jobTable.status, TERMINAL_JOB_STATUSES),
          retainedTypes.length ? notInArray(jobTable.type, [...retainedTypes]) : undefined
        )
      )
      .orderBy(desc(jobTable.finishedAt), desc(jobTable.id))
      .all()

    const perSchedule = new Map<string, number>()
    const toDelete: string[] = []
    for (const row of allTerminal) {
      const key = row.scheduleId ?? `type:${row.type}`
      const c = (perSchedule.get(key) ?? 0) + 1
      perSchedule.set(key, c)
      if (c > keepPerSchedule) toDelete.push(row.id)
    }
    if (toDelete.length === 0) return 0
    const result = tx.delete(jobTable).where(inArray(jobTable.id, toDelete)).run()
    return result.changes
  }

  pruneTerminalKeepLatestPerSchedule(keepPerSchedule: number, retainedTypes: readonly string[] = []): number {
    const dbService = application.get('DbService')
    return dbService.withWriteTx((tx) => this.pruneTerminalKeepLatestPerScheduleTx(tx, keepPerSchedule, retainedTypes))
  }

  // ---------------- Row → Entity ----------------

  /**
   * Row → entity mapping. Intentionally explicit rather than the
   * `{...nullsToUndefined(row), ...}` skeleton from data-api-in-main.md.
   *
   * JobSnapshot's nullable fields are declared as `.nullable()` (not
   * `.optional()`) so DB NULL → snapshot null cleanly crosses the IPC
   * boundary. `nullsToUndefined` would actively break that — it turns
   * `string | null` into `string | undefined`, forcing every renderer reader
   * to handle a third state. The explicit mapping below preserves the
   * T|null shape directly. notNull columns (id / type / status / queue /
   * scheduledAt / attempt / maxAttempts / cancelRequested / metadata /
   * createdAt / updatedAt) cannot hold NULL at the DB level, so there is
   * nothing for `nullsToUndefined` to translate anyway.
   */
  rowToSnapshot(row: JobRow): JobSnapshot {
    // Drizzle's `text({ mode: 'json' })` columns return parsed JS values:
    // input / output / metadata are already typed; error is `JobError | null`.
    // `validateError` still runs because drizzle only checks JSON syntax,
    // not schema shape (schema drift between app versions can leak through).
    return {
      id: row.id,
      type: row.type,
      status: row.status as JobStatus,
      priority: row.priority,
      queue: row.queue,
      idempotencyKey: row.idempotencyKey,
      scheduleId: row.scheduleId,
      scheduledAt: timestampToISO(row.scheduledAt),
      startedAt: row.startedAt != null ? timestampToISO(row.startedAt) : null,
      finishedAt: row.finishedAt != null ? timestampToISO(row.finishedAt) : null,
      attempt: row.attempt,
      maxAttempts: row.maxAttempts,
      input: row.input,
      output: row.output ?? null,
      error: row.error != null ? this.validateError(row.id, row.error) : null,
      parentId: row.parentId,
      cancelRequested: row.cancelRequested,
      cancelRequestedAt: row.cancelRequestedAt != null ? timestampToISO(row.cancelRequestedAt) : null,
      metadata: row.metadata,
      timeoutMs: row.timeoutMs,
      createdAt: timestampToISO(row.createdAt),
      updatedAt: timestampToISO(row.updatedAt)
    }
  }

  /**
   * Best-effort validate `error` shape against JobErrorSchema. On failure
   * (schema drift, manual SQL edit) log a warn and return a sentinel so
   * renderer code still receives a typed value rather than a structurally-
   * invalid object.
   */
  private validateError(rowId: string, parsed: unknown): JobError | null {
    if (parsed == null) return null
    const result = JobErrorSchema.safeParse(parsed)
    if (result.success) return result.data
    logger.warn('Job error column failed schema validation — using sentinel', {
      rowId,
      issues: result.error.issues.map((i) => i.message)
    })
    return {
      code: 'JOB_CORRUPT_ERROR_ROW',
      message: 'Persisted error column did not match JobErrorSchema',
      retryable: false
    }
  }
}

export const jobService = new JobService()
