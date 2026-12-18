import { and, asc, eq, ne, type SQL, sql } from 'drizzle-orm'

import { application } from '@application'
import { type InsertJobScheduleRow, type JobScheduleRow, jobScheduleTable } from '@data/db/schemas/job'
import { defaultHandlersFor, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx } from '@data/db/types'
import { timestampToISO } from '@data/services/utils/rowMappers'
import { loggerService } from '@logger'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { JOB_ERROR_CODES } from '@shared/data/api/schemas/jobs'
import {
  type CatchUpPolicy,
  CatchUpPolicySchema,
  type CreateJobScheduleDto,
  JobScheduleNameAtomSchema,
  type JobScheduleSnapshot,
  type Trigger,
  TriggerSchema,
  type UpdateJobScheduleDto
} from '@shared/data/api/schemas/jobs'
import { isPaPlanMetadata, PA_PLAN_METADATA_KEY } from '@shared/data/api/schemas/paSchedules'

const logger = loggerService.withContext('JobScheduleService')

export interface JobScheduleListFilter {
  type?: string
  enabled?: boolean
  limit?: number
  offset?: number
}

/**
 * Owning entity service for `jobScheduleTable`. JobManager and DataApi handlers
 * reach the table through this service — no direct Drizzle access elsewhere.
 *
 * Single-instance invariant: a type with `name=''` (singleton sentinel) is
 * DB-enforced via UNIQUE(type, name). The external API schema rejects `''`;
 * only this service writes `''` internally as the sentinel. `rowToSnapshot`
 * maps `''` back to `null` so the external snapshot contract stays
 * `string | null`.
 */
export class JobScheduleService {
  private getDb(): DbOrTx {
    return application.get('DbService').getDb()
  }

  // ---------------- Read ----------------

  listAll(filter: JobScheduleListFilter = {}): JobScheduleSnapshot[] {
    return this.listAllTx(this.getDb(), filter)
  }

  listAllTx(tx: DbOrTx, filter: JobScheduleListFilter = {}): JobScheduleSnapshot[] {
    const conditions: SQL[] = []
    if (filter.type) conditions.push(eq(jobScheduleTable.type, filter.type))
    if (filter.enabled !== undefined) conditions.push(eq(jobScheduleTable.enabled, filter.enabled))

    const baseQuery = conditions.length
      ? tx
          .select()
          .from(jobScheduleTable)
          .where(and(...conditions))
          .orderBy(asc(jobScheduleTable.createdAt))
      : tx.select().from(jobScheduleTable).orderBy(asc(jobScheduleTable.createdAt))

    // SQLite uses LIMIT -1 for an unbounded offset. Drizzle omits a negative numeric limit unless it is bound.
    const rows = baseQuery
      .limit(sql.placeholder('limit'))
      .offset(filter.offset ?? 0)
      .all({ limit: filter.limit ?? -1 })

    return rows.map((r) => this.rowToSnapshot(r))
  }

  isPaTargetReservedTx(tx: DbOrTx, sessionId: string, exceptId?: string): boolean {
    const path = '$.' + PA_PLAN_METADATA_KEY
    return Boolean(
      tx
        .select({ id: jobScheduleTable.id })
        .from(jobScheduleTable)
        .where(
          and(
            eq(jobScheduleTable.type, 'agent.task'),
            sql`json_extract(${jobScheduleTable.metadata}, ${path + '.execution'}) = 'work'`,
            sql`json_extract(${jobScheduleTable.metadata}, ${path + '.targetSessionId'}) = ${sessionId}`,
            sql`json_extract(${jobScheduleTable.metadata}, ${path + '.removed'}) IS NOT 1`,
            exceptId ? ne(jobScheduleTable.id, exceptId) : undefined
          )
        )
        .get()
    )
  }

  listEnabled(): JobScheduleSnapshot[] {
    const rows = this.getDb()
      .select()
      .from(jobScheduleTable)
      .where(eq(jobScheduleTable.enabled, true))
      .orderBy(asc(jobScheduleTable.createdAt))
      .all()
    return rows.map((r) => this.rowToSnapshot(r))
  }

  getById(id: string): JobScheduleSnapshot | null {
    return this.getByIdTx(this.getDb(), id)
  }

  /**
   * Transactional read — lets a caller inside `withWriteTx` do an atomic
   * read-modify-write on a schedule row (e.g. merging into `metadata`, which
   * `updateTx` replaces wholesale).
   */
  getByIdTx(tx: DbOrTx, id: string): JobScheduleSnapshot | null {
    const [row] = tx.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, id)).limit(1).all()
    return row ? this.rowToSnapshot(row) : null
  }

  /**
   * Resolve a schedule by (type, name). Pass `name=''` for singleton lookup.
   * Returns null when not found so the caller (JobManager) can wrap absence
   * into a typed error with a `knownNames` list for better DX.
   */
  getByTypeAndName(type: string, name: string): JobScheduleSnapshot | null {
    return this.getByTypeAndNameTx(this.getDb(), type, name)
  }

  getByTypeAndNameTx(tx: DbOrTx, type: string, name: string): JobScheduleSnapshot | null {
    const [row] = tx
      .select()
      .from(jobScheduleTable)
      .where(and(eq(jobScheduleTable.type, type), eq(jobScheduleTable.name, name)))
      .limit(1)
      .all()
    return row ? this.rowToSnapshot(row) : null
  }

  /**
   * All known non-sentinel names for a type — JobManager uses this to build
   * error context. The singleton sentinel `''` is filtered out so callers see
   * only user-visible names.
   */
  listNamesForType(type: string): string[] {
    const rows = this.getDb()
      .select({ name: jobScheduleTable.name })
      .from(jobScheduleTable)
      .where(eq(jobScheduleTable.type, type))
      .all()
    return rows.map((r) => r.name).filter((n) => n !== '')
  }

  /**
   * Schedules eligible for catch-up evaluation. Phase 1 returns all enabled
   * schedules — JobManager applies the per-schedule policy. Filtering more
   * aggressively here would duplicate policy knowledge from JobManager.
   */
  getCatchUpCandidates(): JobScheduleSnapshot[] {
    return this.listEnabled()
  }

  // ---------------- Write ----------------

  /**
   * All write methods in this section follow the two-form DAO pattern:
   *   - `*Tx(tx, ...)` — pure DB operation against a provided transaction.
   *     Use for composing multiple writes into one transaction.
   *   - non-Tx public methods — thin wrappers routing through
   *     `DbService.withWriteTx` to serialize against other writes. Input
   *     validation lives here.
   */

  /**
   * Validate a user-supplied schedule name against the soft-constraint atom.
   * Exposed for callers composing `createTx` / `updateTx` into their own
   * transaction (JobManager's `*Tx` primitives) — the non-Tx wrappers below
   * call it themselves.
   */
  assertValidName(name: string): void {
    const parsed = JobScheduleNameAtomSchema.safeParse(name)
    if (!parsed.success) {
      throw DataApiErrorFactory.invalidOperation(
        `${JOB_ERROR_CODES.SCHEDULE_NAME_INVALID}: Invalid schedule name: ${parsed.error.issues.map((i) => i.message).join('; ')}`
      )
    }
  }

  createTx(tx: DbOrTx, dto: CreateJobScheduleDto): JobScheduleSnapshot {
    // Drizzle's `text({ mode: 'json' })` columns accept JS values directly —
    // no manual JSON.stringify needed. The ORM serializes on write and parses
    // on read.
    const insertData: InsertJobScheduleRow = {
      type: dto.type,
      name: dto.name ?? '',
      trigger: dto.trigger,
      jobInputTemplate: dto.jobInputTemplate,
      catchUpPolicy: dto.catchUpPolicy,
      enabled: dto.enabled ?? true,
      metadata: dto.metadata ?? {}
    }

    const result = withSqliteErrors(() => tx.insert(jobScheduleTable).values(insertData).returning().all(), {
      ...defaultHandlersFor('JobSchedule', '<auto>'),
      unique: () =>
        DataApiErrorFactory.conflict(
          dto.name
            ? `${JOB_ERROR_CODES.SCHEDULE_NAME_CONFLICT}: name "${dto.name}" already exists for type "${dto.type}"`
            : `${JOB_ERROR_CODES.SCHEDULE_SINGLETON_EXISTS}: type "${dto.type}" already has a singleton schedule (no name)`,
          'JobSchedule'
        )
    })
    const row = result[0]
    if (!row) throw new Error('jobScheduleService.create returned no row')
    logger.info('JobSchedule created', { id: row.id, type: dto.type, name: dto.name })
    return this.rowToSnapshot(row)
  }

  create(dto: CreateJobScheduleDto): JobScheduleSnapshot {
    if (dto.name) this.assertValidName(dto.name)
    return this.createTx(application.get('DbService').getDb(), dto)
  }

  updateTx(tx: DbOrTx, id: string, patch: UpdateJobScheduleDto): JobScheduleSnapshot | null {
    const updateData: Partial<InsertJobScheduleRow> = { updatedAt: Date.now() }
    if (patch.name !== undefined) updateData.name = patch.name ?? ''
    if (patch.trigger !== undefined) {
      updateData.trigger = patch.trigger
      updateData.nextRun = null
    }
    if (patch.jobInputTemplate !== undefined) updateData.jobInputTemplate = patch.jobInputTemplate
    if (patch.catchUpPolicy !== undefined) updateData.catchUpPolicy = patch.catchUpPolicy
    if (patch.enabled !== undefined) {
      updateData.enabled = patch.enabled
      if (!patch.enabled) updateData.nextRun = null
    }
    if (patch.metadata !== undefined) updateData.metadata = patch.metadata

    const result = withSqliteErrors(
      () => tx.update(jobScheduleTable).set(updateData).where(eq(jobScheduleTable.id, id)).returning().all(),
      {
        ...defaultHandlersFor('JobSchedule', id),
        unique: () =>
          DataApiErrorFactory.conflict(
            `${JOB_ERROR_CODES.SCHEDULE_NAME_CONFLICT}: name "${patch.name}" already exists (id=${id})`,
            'JobSchedule'
          )
      }
    )
    const row = result[0]
    if (!row) return null
    logger.info('JobSchedule updated', { id })
    return this.rowToSnapshot(row)
  }

  update(id: string, patch: UpdateJobScheduleDto): JobScheduleSnapshot | null {
    if (patch.name) this.assertValidName(patch.name)
    return this.updateTx(application.get('DbService').getDb(), id, patch)
  }

  setEnabledTx(tx: DbOrTx, id: string, enabled: boolean): boolean {
    const updateData: Partial<InsertJobScheduleRow> = { enabled, updatedAt: Date.now() }
    if (!enabled) updateData.nextRun = null
    const result = tx.update(jobScheduleTable).set(updateData).where(eq(jobScheduleTable.id, id)).run()
    return result.changes > 0
  }

  /**
   * Transactional metadata checkpoint write for schedule owners (e.g. externally
   * driven triggers). `silent: true` updates only `metadata` without bumping
   * `updatedAt` or logging on high-frequency cursor/occurrence checkpoints.
   */
  setMetadataTx(tx: DbOrTx, id: string, metadata: Record<string, unknown>, opts?: { silent?: boolean }): boolean {
    const patch: Partial<InsertJobScheduleRow> = opts?.silent ? { metadata } : { metadata, updatedAt: Date.now() }
    const result = tx.update(jobScheduleTable).set(patch).where(eq(jobScheduleTable.id, id)).run()
    return result.changes > 0
  }

  setEnabled(id: string, enabled: boolean): boolean {
    return this.setEnabledTx(application.get('DbService').getDb(), id, enabled)
  }

  deleteTx(tx: DbOrTx, id: string): boolean {
    const result = tx.delete(jobScheduleTable).where(eq(jobScheduleTable.id, id)).run()
    logger.info('JobSchedule deleted', { id, deleted: result.changes > 0 })
    return result.changes > 0
  }

  delete(id: string): boolean {
    return this.deleteTx(application.get('DbService').getDb(), id)
  }

  /**
   * Record a fire event: set lastRun to the fire timestamp reported by the
   * caller and nextRun to the next expected fire (or null for terminal
   * one-shot / no-more-runs). Called after automatic fires and when an overdue
   * once trigger is consumed manually. The natural-fire path passes an effective
   * fire time clamped to no earlier than `trigger.at` (see
   * `JobManager.armSchedule`), so lastRun may exceed the wall-clock instant
   * the callback actually ran.
   */
  markFiredTx(tx: DbOrTx, id: string, lastRun: number, nextRun: number | null): void {
    tx.update(jobScheduleTable)
      .set({ lastRun, nextRun, updatedAt: Date.now() })
      .where(eq(jobScheduleTable.id, id))
      .run()
  }

  /** Advance an enabled schedule only while it still owns the occurrence being registered. */
  advanceFireCursorTx(tx: DbOrTx, id: string, scheduledAt: number, nextRun: number | null): boolean {
    const result = tx
      .update(jobScheduleTable)
      .set({ lastRun: scheduledAt, nextRun, updatedAt: Date.now() })
      .where(
        and(eq(jobScheduleTable.id, id), eq(jobScheduleTable.enabled, true), eq(jobScheduleTable.nextRun, scheduledAt))
      )
      .run()
    return result.changes === 1
  }

  markFired(id: string, lastRun: number, nextRun: number | null): void {
    this.markFiredTx(application.get('DbService').getDb(), id, lastRun, nextRun)
  }

  setNextRunTx(tx: DbOrTx, id: string, nextRun: number | null): void {
    tx.update(jobScheduleTable).set({ nextRun, updatedAt: Date.now() }).where(eq(jobScheduleTable.id, id)).run()
  }

  setNextRun(id: string, nextRun: number | null): void {
    this.setNextRunTx(application.get('DbService').getDb(), id, nextRun)
  }

  setLastRunTx(tx: DbOrTx, id: string, lastRun: number): void {
    tx.update(jobScheduleTable).set({ lastRun, updatedAt: Date.now() }).where(eq(jobScheduleTable.id, id)).run()
  }

  setLastRun(id: string, lastRun: number): void {
    this.setLastRunTx(application.get('DbService').getDb(), id, lastRun)
  }

  // ---------------- Row → Entity ----------------

  /**
   * Row → entity mapping. Like JobService.rowToSnapshot, this is written
   * explicitly rather than via `{...nullsToUndefined(row)}` because the
   * snapshot fields are `.nullable()` (not `.optional()`) to keep the IPC
   * boundary clean. See JobService.rowToSnapshot for the rationale.
   */
  rowToSnapshot(row: JobScheduleRow): JobScheduleSnapshot {
    // Drizzle's `text({ mode: 'json' })` columns return parsed JS values.
    // `validateTrigger` / `validateCatchUpPolicy` still apply for **shape**
    // validation — they guard against schema drift between app versions, a
    // class of corruption JSON-syntax-parsing cannot catch.
    return {
      id: row.id,
      type: row.type,
      // Map the internal singleton sentinel `''` back to `null` so the external
      // snapshot contract (string | null) is preserved.
      name: row.name === '' ? null : row.name,
      trigger: this.validateTrigger(row.id, row.trigger),
      jobInputTemplate: row.jobInputTemplate,
      enabled: row.enabled,
      // A paused managed plan keeps its original cursor to account for missed occurrences on resume.
      nextRun:
        (row.enabled || isPaPlanMetadata(row.metadata)) && row.nextRun != null ? timestampToISO(row.nextRun) : null,
      lastRun: row.lastRun != null ? timestampToISO(row.lastRun) : null,
      catchUpPolicy: this.validateCatchUpPolicy(row.id, row.catchUpPolicy),
      metadata: row.metadata,
      createdAt: timestampToISO(row.createdAt),
      updatedAt: timestampToISO(row.updatedAt)
    }
  }

  /**
   * Best-effort validate a row's trigger shape. A row that fails validation
   * (schema drift across app versions, manual DB edit) logs a warn and falls
   * back to a sentinel `once`-at-epoch trigger so SchedulerService does not
   * silently default to `interval` with `ms: undefined` (its else branch).
   * The sentinel will fire immediately on next arm — visible.
   */
  private validateTrigger(id: string, parsed: unknown): Trigger {
    const result = TriggerSchema.safeParse(parsed)
    if (result.success) return result.data
    logger.warn('JobSchedule trigger failed schema validation — using once-at-epoch sentinel', {
      id,
      issues: result.error.issues.map((i) => i.message)
    })
    return { kind: 'once', at: 0 }
  }

  private validateCatchUpPolicy(id: string, parsed: unknown): CatchUpPolicy {
    const result = CatchUpPolicySchema.safeParse(parsed)
    if (result.success) return result.data
    logger.warn('JobSchedule catchUpPolicy failed schema validation — defaulting to skip-missed', {
      id,
      issues: result.error.issues.map((i) => i.message)
    })
    return { kind: 'skip-missed' }
  }
}

export const jobScheduleService = new JobScheduleService()
