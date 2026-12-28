/**
 * Audit records for scheduled agent task runs (`agent_task_run`).
 *
 * The `agent.task` handler writes one record per job at enqueue, start and
 * settlement, and one record per startup miss detection. Writes are
 * best-effort observers of the job lifecycle, so a startup pass reconciles
 * records against the job rows that survive GC.
 */

import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notExists,
  notInArray,
  or,
  type SQL,
  sql
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { type AgentSessionType, agentSessionTable } from '@data/db/schemas/agentSession'
import {
  AGENT_TASK_RUN_CONTEXT_SOURCES,
  AGENT_TASK_RUN_FRESH_REASONS,
  type AgentTaskRunContext,
  type AgentTaskRunContextSource,
  type AgentTaskRunFreshReason,
  type AgentTaskRunRow,
  agentTaskRunTable,
  type InsertAgentTaskRunRow,
  type ManagedPlanDelivery
} from '@data/db/schemas/agentTaskRun'
import { jobScheduleTable, jobTable } from '@data/db/schemas/job'
import { notificationRecordTable } from '@data/db/schemas/notificationRecord'
import type { DbOrTx } from '@data/db/types'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { NOTIFICATION_RETENTION_MS } from '@data/services/NotificationRecordService'
import { countFiresBetween } from '@main/core/job/runtime/catchUp'
import type { AgentTaskRunAttention, TaskRecentOutcomes } from '@shared/data/api/schemas/agents'
import {
  ACTIVE_AGENT_TASK_RUN_STATUSES,
  AGENT_TASK_RUN_COALESCED_REASON,
  AGENT_TASK_RUN_PROBLEM_STATUSES,
  type AgentTaskRunFilter,
  type AgentTaskRunStatus,
  type AgentTaskRunTrigger,
  isActiveAgentTaskRunStatus
} from '@shared/data/api/schemas/agentTaskRuns'
import type { JobSnapshot } from '@shared/data/api/schemas/jobs'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'

const AGENT_TASK_TYPE = 'agent.task'

/** Idempotency-key prefix of the manual run that replaces a missed one-shot task. */
export const MISSED_TASK_RUN_IDEMPOTENCY_PREFIX = 'agent-task-missed:'

/** How long the session of a run that did not complete stays readable from its run record. */
export const RETAINED_RUN_SESSION_MS = 7 * 86_400_000

/** When retention clears a settled run's session; null while active or released immediately on settle. */
export function runSessionClearsAt(
  run: Pick<AgentTaskRunRecord, 'status' | 'report' | 'finishedAt' | 'scheduledAt'>
): number | null {
  if (isActiveAgentTaskRunStatus(run.status)) return null
  if (run.status === 'completed' && run.report !== 'undelivered') return null
  return (run.finishedAt ?? run.scheduledAt) + RETAINED_RUN_SESSION_MS
}

export type AgentTaskRunJobFacts = {
  jobId: string
  taskId: string
  agentId: string
  trigger: AgentTaskRunTrigger
  scheduledAt: number
  /** The job's enqueue time, so a record backfilled at startup sorts with its real history. */
  createdAt: number
}

/** An audit record as read models see it. */
export type AgentTaskRunRecord = AgentTaskRunRow & {
  /** A live cancel request on the run's job; a settled run carries its outcome in `status` instead. */
  cancelRequested: boolean
  cancelRequestedAt: number | null
  /** Whether the conversation the report reached can be opened; an archived one cannot. */
  reportSessionOpen: boolean
  /**
   * What `runSessionId` points to: the run's own background session, or, for a run from before
   * background sessions, the conversation it ran in while that is not archived.
   */
  runSessionKind: 'background' | 'conversation' | null
}

export type AgentTaskRunListOptions = {
  limit?: number
  offset?: number
  excludeStatuses?: readonly AgentTaskRunStatus[]
}

export type AgentTaskRunOutcome = {
  status: AgentTaskRunStatus
  reasonCode: string | null
  reason: string | null
  startedAt: number | null
  finishedAt: number | null
  runSessionId: string | null
  contextSource: AgentTaskRunContextSource | null
  contextReason: AgentTaskRunFreshReason | null
  /** The completed run's summary for the user; null without a valid result. */
  summary: string | null
  /** Set when delivery acceptance failed so settlement still preserves the run session even if the inline audit write failed. */
  reportUndelivered?: boolean
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseTime(iso: string | null): number | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

function stringField(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** The facts an audit record needs from an `agent.task` job, or null for an ad-hoc job. */
export function agentTaskRunFactsFromJob(
  job: Pick<
    JobSnapshot,
    'id' | 'type' | 'scheduleId' | 'input' | 'scheduledAt' | 'createdAt' | 'status' | 'idempotencyKey'
  >,
  trigger?: AgentTaskRunTrigger
): AgentTaskRunJobFacts | null {
  if (job.type !== AGENT_TASK_TYPE || !job.scheduleId) return null
  const agentId = isPlainRecord(job.input) ? stringField(job.input, 'agentId') : null
  if (!agentId) return null
  return {
    jobId: job.id,
    taskId: job.scheduleId,
    agentId,
    trigger:
      trigger ??
      (job.idempotencyKey?.startsWith(MISSED_TASK_RUN_IDEMPOTENCY_PREFIX)
        ? 'manual'
        : job.status === 'delayed'
          ? 'catch-up'
          : 'schedule'),
    scheduledAt: parseTime(job.scheduledAt) ?? Date.now(),
    createdAt: parseTime(job.createdAt) ?? Date.now()
  }
}

/** Map a job's lifecycle state onto the audit vocabulary. */
export function agentTaskRunOutcomeFromJob(job: JobSnapshot): AgentTaskRunOutcome {
  const output = isPlainRecord(job.output) ? job.output : null
  const metadata = isPlainRecord(job.metadata) ? job.metadata : null
  const startedAt = parseTime(job.startedAt)
  const runSessionId = stringField(metadata, 'sessionId') ?? stringField(output, 'sessionId')
  const contextSource = stringField(metadata, 'contextSource')
  const contextReason = stringField(metadata, 'contextReason')
  const base = {
    startedAt,
    finishedAt: parseTime(job.finishedAt),
    runSessionId,
    contextSource: AGENT_TASK_RUN_CONTEXT_SOURCES.find((source) => source === contextSource) ?? null,
    contextReason: AGENT_TASK_RUN_FRESH_REASONS.find((reason) => reason === contextReason) ?? null,
    reasonCode: null,
    reason: null,
    summary: null
  }

  switch (job.status) {
    case 'pending':
    case 'delayed':
      return { ...base, status: 'queued', startedAt: null }
    case 'running':
      return { ...base, status: 'running' }
    case 'completed':
      if (output?.kind !== 'skipped') {
        // Output from before result schemas has no summary key; its stored reply excerpt is what users saw.
        const summary =
          output && !('summary' in output) ? stringField(output, 'result') : stringField(output, 'summary')
        return {
          ...base,
          status: 'completed',
          summary,
          ...(output?.reportUndelivered === true ? { reportUndelivered: true } : {})
        }
      }
      // Older readers see a coalesced run as skipped; the audit keeps it apart because it never started.
      return stringField(output, 'reasonCode') === AGENT_TASK_RUN_COALESCED_REASON
        ? {
            ...base,
            status: 'coalesced',
            startedAt: null,
            reasonCode: AGENT_TASK_RUN_COALESCED_REASON,
            reason: stringField(output, 'result')
          }
        : {
            ...base,
            status: 'skipped',
            reasonCode: stringField(output, 'reasonCode'),
            reason: stringField(output, 'result')
          }
    case 'cancelled':
      // A cancelled run ends at the cancel request; recovery stamps finishedAt at sweep time.
      // Without a request the app ended it, which run notifications already report as interrupted.
      return {
        ...base,
        status: job.cancelRequested ? 'cancelled' : 'interrupted',
        reason: job.error?.message ?? null,
        finishedAt: parseTime(job.cancelRequestedAt) ?? base.finishedAt
      }
    case 'failed': {
      // A user stop or a lost turn ends the job as failed; the run records why.
      const paused = metadata?.taskResultStatus
      return {
        ...base,
        status: paused === 'interrupted' || paused === 'cancelled' ? paused : 'failed',
        reasonCode: metadata?.taskFailureReason === 'timeout' ? 'timeout' : (job.error?.code ?? null),
        reason: job.error?.message ?? null
      }
    }
  }
}

/** Visible unread task-result notifications driving run-level unread flags. */
function unreadNotificationWhere(cutoff: number): SQL {
  const n = notificationRecordTable
  return and(
    eq(n.kind, 'task-result'),
    isNull(n.readAt),
    isNull(n.dismissedAt),
    gt(n.createdAt, cutoff),
    sql`json_extract(${n.target}, '$.kind') = 'scheduled-task'`
  )!
}

function toRunRecord(row: {
  run: AgentTaskRunRow
  cancelRequested: boolean | null
  cancelRequestedAt: number | null
  openReportSessionId: string | null
  runSessionType: AgentSessionType | null
  runSessionDeletedAt: number | null
}): AgentTaskRunRecord {
  const pending = isActiveAgentTaskRunStatus(row.run.status) && row.cancelRequested === true
  return {
    ...row.run,
    cancelRequested: pending,
    cancelRequestedAt: pending ? row.cancelRequestedAt : null,
    reportSessionOpen: row.openReportSessionId !== null,
    runSessionKind:
      row.runSessionType === 'background'
        ? 'background'
        : row.runSessionType === 'conversation' && row.runSessionDeletedAt === null
          ? 'conversation'
          : null
  }
}

export function taskReadModelEffects(
  entityIds: string[],
  kind: 'membership' | 'projection' = 'projection'
): DataApiDataChangeEffect[] {
  return [
    { endpoint: '/agent-tasks', kind, entityIds },
    { endpoint: '/agents/:agentId/tasks', kind, entityIds },
    { endpoint: '/agent-tasks/:taskId', entityIds },
    { endpoint: '/agents/:agentId/tasks/:taskId', entityIds },
    { endpoint: '/agent-task-conversations', kind: 'membership' }
  ]
}

const runSession = alias(agentSessionTable, 'run_session')

/** Joins the conversation a run's report reached while it is not archived. */
const openReportSession = and(
  eq(agentSessionTable.id, agentTaskRunTable.reportSessionId),
  isNull(agentSessionTable.deletedAt)
)

// Managed plan runs share the audit table but are readable only through their dedicated queries.
const ordinaryRun = isNull(agentTaskRunTable.planRevision)

export type ManagedTaskRunKey = { revision: number; scheduledAt: number } | { operationId: string }

export class AgentTaskRunService {
  getManagedRunTx(tx: DbOrTx, runId: string): AgentTaskRunRow | null {
    return (
      tx
        .select()
        .from(agentTaskRunTable)
        .where(and(eq(agentTaskRunTable.id, runId), isNotNull(agentTaskRunTable.planRevision)))
        .get() ?? null
    )
  }

  findManagedRunTx(tx: DbOrTx, taskId: string, key: ManagedTaskRunKey) {
    const occurrence =
      'operationId' in key
        ? and(isNotNull(agentTaskRunTable.planRevision), eq(agentTaskRunTable.operationId, key.operationId))
        : and(
            eq(agentTaskRunTable.planRevision, key.revision),
            eq(agentTaskRunTable.scheduledAt, key.scheduledAt),
            isNull(agentTaskRunTable.operationId)
          )
    return (
      tx
        .select({
          id: agentTaskRunTable.id,
          status: agentTaskRunTable.status,
          trigger: agentTaskRunTable.trigger,
          operationKind: agentTaskRunTable.operationKind,
          planRevision: agentTaskRunTable.planRevision
        })
        .from(agentTaskRunTable)
        .where(and(eq(agentTaskRunTable.taskId, taskId), occurrence))
        .get() ?? null
    )
  }

  recordManagedQueuedTx(
    tx: DbOrTx,
    facts: AgentTaskRunJobFacts,
    plan: {
      revision: number
      targetSessionId: string
      operation?: { id: string; kind: 'initialize' | 'manual' }
      workRef?: string
    }
  ): void {
    tx.insert(agentTaskRunTable)
      .values({
        ...facts,
        id: facts.jobId,
        status: 'queued',
        planRevision: plan.revision,
        operationId: plan.operation?.id,
        operationKind: plan.operation?.kind,
        targetSessionId: plan.targetSessionId,
        workRef: plan.workRef
      })
      .run()
  }

  acceptManagedHandoffTx(tx: DbOrTx, runId: string, now: number): boolean {
    return (
      tx
        .update(agentTaskRunTable)
        .set({ handoffAt: now })
        .where(
          and(
            eq(agentTaskRunTable.id, runId),
            isNotNull(agentTaskRunTable.planRevision),
            eq(agentTaskRunTable.status, 'queued'),
            isNull(agentTaskRunTable.handoffAt)
          )
        )
        .run().changes === 1
    )
  }

  /** A terminal job proves handoff failure only when it matches the still-unaccepted run. */
  private failedManagedHandoffsTx(tx: DbOrTx, jobId?: string) {
    const run = agentTaskRunTable
    return tx
      .select({ run, status: jobTable.status })
      .from(run)
      .innerJoin(jobTable, eq(jobTable.id, run.jobId))
      .where(
        and(
          jobId === undefined ? undefined : eq(run.id, jobId),
          eq(run.id, run.jobId),
          eq(jobTable.type, AGENT_TASK_TYPE),
          eq(jobTable.scheduleId, run.taskId),
          sql`json_extract(${jobTable.input}, '$.paPlanId') = ${run.taskId}`,
          inArray(jobTable.status, ['failed', 'cancelled']),
          isNotNull(run.planRevision),
          eq(run.status, 'queued'),
          isNull(run.handoffAt)
        )
      )
  }

  hasFailedManagedHandoffsTx(tx: DbOrTx, jobId?: string): boolean {
    return this.failedManagedHandoffsTx(tx, jobId).limit(1).get() !== undefined
  }

  reconcileManagedHandoffsTx(tx: DbOrTx, jobId?: string): string[] {
    const candidates = this.failedManagedHandoffsTx(tx, jobId).all()
    const changed = new Set<string>()
    for (const { run, status } of candidates) {
      if (status !== 'failed' && status !== 'cancelled') continue
      if (this.finishManagedRunTx(tx, run, status, `handoff-${status}`)) changed.add(run.taskId)
    }
    return [...changed]
  }

  listManagedRunsForTargetTx(tx: DbOrTx, sessionId: string, status: 'queued' | 'running'): AgentTaskRunRow[] {
    return tx
      .select()
      .from(agentTaskRunTable)
      .where(
        and(
          eq(agentTaskRunTable.targetSessionId, sessionId),
          eq(agentTaskRunTable.status, status),
          isNotNull(agentTaskRunTable.planRevision),
          isNotNull(agentTaskRunTable.handoffAt)
        )
      )
      .orderBy(asc(agentTaskRunTable.handoffAt), asc(agentTaskRunTable.createdAt), asc(agentTaskRunTable.id))
      .all()
  }

  listDueManagedSchedulesByTargetTx(tx: DbOrTx, sessionId: string, now: number) {
    const schedule = jobScheduleTable
    return tx
      .select({ id: schedule.id })
      .from(schedule)
      .where(
        and(
          eq(schedule.type, AGENT_TASK_TYPE),
          eq(schedule.enabled, true),
          sql`${schedule.nextRun} <= ${now}`,
          sql`json_extract(${schedule.metadata}, '$.paPlan.targetSessionId') = ${sessionId}`
        )
      )
      .all()
  }

  listManagedRunTargetsTx(tx: DbOrTx): string[] {
    return tx
      .select({ sessionId: agentTaskRunTable.targetSessionId })
      .from(agentTaskRunTable)
      .where(
        and(
          inArray(agentTaskRunTable.status, ['queued', 'running']),
          isNotNull(agentTaskRunTable.planRevision),
          isNotNull(agentTaskRunTable.handoffAt)
        )
      )
      .groupBy(agentTaskRunTable.targetSessionId)
      .all()
      .flatMap(({ sessionId }) => (sessionId ? [sessionId] : []))
  }

  getManagedTurnRunTx(tx: DbOrTx, sessionId: string, assistantMessageId: string): AgentTaskRunRow | null {
    return (
      tx
        .select()
        .from(agentTaskRunTable)
        .where(
          and(
            eq(agentTaskRunTable.targetSessionId, sessionId),
            eq(agentTaskRunTable.assistantMessageId, assistantMessageId),
            isNotNull(agentTaskRunTable.planRevision)
          )
        )
        .get() ?? null
    )
  }

  hasRunningManagedPlanTx(tx: DbOrTx, taskId: string): boolean {
    return !!tx
      .select({ id: agentTaskRunTable.id })
      .from(agentTaskRunTable)
      .where(
        and(
          eq(agentTaskRunTable.taskId, taskId),
          isNotNull(agentTaskRunTable.planRevision),
          eq(agentTaskRunTable.status, 'running')
        )
      )
      .get()
  }

  latestFinishedManagedPlanAtTx(tx: DbOrTx, taskId: string): number | null {
    return (
      tx
        .select({ finishedAt: sql<number | null>`max(${agentTaskRunTable.finishedAt})` })
        .from(agentTaskRunTable)
        .where(
          and(
            eq(agentTaskRunTable.taskId, taskId),
            isNotNull(agentTaskRunTable.planRevision),
            isNotNull(agentTaskRunTable.finishedAt),
            ne(agentTaskRunTable.status, 'missed')
          )
        )
        .get()?.finishedAt ?? null
    )
  }

  claimManagedRunTx(
    tx: DbOrTx,
    run: AgentTaskRunRow,
    refs: { userMessageId: string; assistantMessageId: string },
    now: number
  ): boolean {
    if (this.hasRunningManagedPlanTx(tx, run.taskId)) return false
    return (
      tx
        .update(agentTaskRunTable)
        .set({
          status: 'running',
          startedAt: now,
          inputMessageId: refs.userMessageId,
          assistantMessageId: refs.assistantMessageId
        })
        .where(
          and(
            eq(agentTaskRunTable.id, run.id),
            eq(agentTaskRunTable.status, 'queued'),
            isNotNull(agentTaskRunTable.handoffAt),
            isNull(agentTaskRunTable.assistantMessageId)
          )
        )
        .run().changes === 1
    )
  }

  /** Original receipt IDs remain authoritative until all accepted work has returned. */
  waitForManagedWorkTx(tx: DbOrTx, run: AgentTaskRunRow): boolean {
    if (!run.inputMessageId || !run.assistantMessageId || run.planRevision === null) return false
    return (
      tx
        .update(agentTaskRunTable)
        .set({ reasonCode: 'awaiting-work', requestedDelivery: null })
        .where(
          and(
            eq(agentTaskRunTable.id, run.id),
            eq(agentTaskRunTable.status, 'running'),
            eq(agentTaskRunTable.planRevision, run.planRevision),
            eq(agentTaskRunTable.inputMessageId, run.inputMessageId),
            eq(agentTaskRunTable.assistantMessageId, run.assistantMessageId),
            isNull(agentTaskRunTable.reasonCode),
            isNull(agentTaskRunTable.finishedAt)
          )
        )
        .run().changes === 1
    )
  }

  claimManagedReviewTx(
    tx: DbOrTx,
    run: AgentTaskRunRow,
    refs: { userMessageId: string; assistantMessageId: string }
  ): boolean {
    if (!run.inputMessageId || !run.assistantMessageId || run.planRevision === null) return false
    return (
      tx
        .update(agentTaskRunTable)
        .set({
          inputMessageId: refs.userMessageId,
          assistantMessageId: refs.assistantMessageId,
          reasonCode: 'reviewing-work',
          executionStartedAt: null,
          requestedDelivery: null
        })
        .where(
          and(
            eq(agentTaskRunTable.id, run.id),
            eq(agentTaskRunTable.status, 'running'),
            eq(agentTaskRunTable.planRevision, run.planRevision),
            eq(agentTaskRunTable.reasonCode, 'awaiting-work'),
            eq(agentTaskRunTable.inputMessageId, run.inputMessageId),
            eq(agentTaskRunTable.assistantMessageId, run.assistantMessageId),
            isNull(agentTaskRunTable.finishedAt)
          )
        )
        .run().changes === 1
    )
  }

  cancelRemovedPlanRunsTx(tx: DbOrTx, taskId: string, now: number, includeRunning: boolean) {
    // Workspace deletion has drained its sessions. A normal plan edit leaves the current turn alone.
    tx.update(agentTaskRunTable)
      .set({ status: 'cancelled', reasonCode: 'plan-removed', finishedAt: now })
      .where(
        and(
          eq(agentTaskRunTable.taskId, taskId),
          isNotNull(agentTaskRunTable.planRevision),
          includeRunning
            ? inArray(agentTaskRunTable.status, ['queued', 'running'])
            : eq(agentTaskRunTable.status, 'queued')
        )
      )
      .run()
  }

  finishManagedRunTx(
    tx: DbOrTx,
    run: AgentTaskRunRow,
    status: 'completed' | 'cancelled' | 'failed' | 'skipped' | 'interrupted',
    reasonCode: string | null = null
  ): boolean {
    if (!['queued', 'running'].includes(run.status)) return false
    return (
      tx
        .update(agentTaskRunTable)
        .set({ status, reasonCode, finishedAt: Date.now() })
        .where(
          and(
            eq(agentTaskRunTable.id, run.id),
            eq(agentTaskRunTable.status, run.status),
            isNotNull(agentTaskRunTable.planRevision)
          )
        )
        .run().changes === 1
    )
  }

  markManagedExecutionStartedTx(tx: DbOrTx, runId: string, inputId: string, now: number): void {
    tx.update(agentTaskRunTable)
      .set({ executionStartedAt: now })
      .where(
        and(
          eq(agentTaskRunTable.id, runId),
          eq(agentTaskRunTable.status, 'running'),
          isNotNull(agentTaskRunTable.planRevision),
          eq(agentTaskRunTable.inputMessageId, inputId),
          isNull(agentTaskRunTable.executionStartedAt)
        )
      )
      .run()
  }

  requestManagedDeliveryTx(tx: DbOrTx, run: AgentTaskRunRow, delivery: ManagedPlanDelivery): boolean {
    return (
      tx
        .update(agentTaskRunTable)
        .set({ requestedDelivery: delivery })
        .where(
          and(
            eq(agentTaskRunTable.id, run.id),
            eq(agentTaskRunTable.status, 'running'),
            isNotNull(agentTaskRunTable.planRevision),
            isNull(agentTaskRunTable.requestedDelivery)
          )
        )
        .run().changes === 1
    )
  }

  writeManagedOutcomeTx(
    tx: DbOrTx,
    run: AgentTaskRunRow,
    outcome: Pick<
      InsertAgentTaskRunRow,
      | 'status'
      | 'reasonCode'
      | 'reason'
      | 'finishedAt'
      | 'summary'
      | 'resultRef'
      | 'requestedDelivery'
      | 'report'
      | 'reportSessionId'
    >
  ): boolean {
    if (run.planRevision === null) return false
    return (
      tx
        .update(agentTaskRunTable)
        .set(outcome)
        .where(
          and(
            eq(agentTaskRunTable.id, run.id),
            eq(agentTaskRunTable.status, run.status),
            eq(agentTaskRunTable.planRevision, run.planRevision),
            isNull(agentTaskRunTable.finishedAt)
          )
        )
        .run().changes === 1
    )
  }

  pendingManagedReportsTx(tx: DbOrTx, sessionId: string): AgentTaskRunRow[] {
    return tx
      .select()
      .from(agentTaskRunTable)
      .where(
        and(
          eq(agentTaskRunTable.reportSessionId, sessionId),
          eq(agentTaskRunTable.status, 'completed'),
          eq(agentTaskRunTable.report, 'pending'),
          isNotNull(agentTaskRunTable.planRevision)
        )
      )
      .orderBy(asc(agentTaskRunTable.finishedAt), asc(agentTaskRunTable.id))
      .all()
  }

  pendingManagedReportTargetsTx(tx: DbOrTx): string[] {
    return tx
      .select({ sessionId: agentTaskRunTable.reportSessionId })
      .from(agentTaskRunTable)
      .where(
        and(
          eq(agentTaskRunTable.status, 'completed'),
          eq(agentTaskRunTable.report, 'pending'),
          isNotNull(agentTaskRunTable.planRevision),
          isNotNull(agentTaskRunTable.reportSessionId)
        )
      )
      .groupBy(agentTaskRunTable.reportSessionId)
      .all()
      .flatMap(({ sessionId }) => (sessionId ? [sessionId] : []))
  }

  markManagedReportPublishedTx(
    tx: DbOrTx,
    id: string,
    publicationId: string,
    origin: { sourceId: string; workspaceId?: string }
  ): boolean {
    return (
      tx
        .update(agentTaskRunTable)
        .set({
          report: 'relayed',
          localPublicationId: publicationId,
          requestedDelivery: sql`json_set(${agentTaskRunTable.requestedDelivery}, '$.publication', json(${JSON.stringify({ ...origin, at: Date.now() })}))`
        })
        .where(
          and(
            eq(agentTaskRunTable.id, id),
            eq(agentTaskRunTable.report, 'pending'),
            isNotNull(agentTaskRunTable.planRevision),
            isNull(agentTaskRunTable.localPublicationId)
          )
        )
        .run().changes === 1
    )
  }

  /** Record an enqueued run. A job that already has a record keeps it. */
  recordQueuedTx(tx: DbOrTx, facts: AgentTaskRunJobFacts): void {
    tx.insert(agentTaskRunTable)
      .values({ ...facts, id: facts.jobId, status: 'queued' })
      .onConflictDoNothing({ target: agentTaskRunTable.id })
      .run()
  }

  /**
   * Mark a run as started, creating its record if the enqueue write was lost. Never reopens a settled run.
   * A run of a task whose other run is still running is recorded as coalesced instead and must not start;
   * the check and the mark share one write so two starts of a task cannot both pass.
   */
  recordStartedTx(tx: DbOrTx, facts: AgentTaskRunJobFacts, startedAt: number): 'started' | 'coalesced' {
    const coalesced = this.hasOtherRunningRunTx(tx, facts)
    const values = coalesced
      ? { status: 'coalesced' as const, reasonCode: AGENT_TASK_RUN_COALESCED_REASON, finishedAt: startedAt }
      : { status: 'running' as const, startedAt }
    tx.insert(agentTaskRunTable)
      .values({ ...facts, id: facts.jobId, ...values })
      .onConflictDoUpdate({
        target: agentTaskRunTable.id,
        set: values,
        setWhere: inArray(agentTaskRunTable.status, [...ACTIVE_AGENT_TASK_RUN_STATUSES])
      })
      .run()
    return coalesced ? 'coalesced' : 'started'
  }

  /** A record left `running` by a lost write does not count: its job must still be running too. */
  private hasOtherRunningRunTx(tx: DbOrTx, facts: AgentTaskRunJobFacts): boolean {
    return Boolean(
      tx
        .select({ id: agentTaskRunTable.id })
        .from(agentTaskRunTable)
        .innerJoin(jobTable, eq(jobTable.id, agentTaskRunTable.jobId))
        .where(
          and(
            ordinaryRun,
            eq(agentTaskRunTable.taskId, facts.taskId),
            eq(agentTaskRunTable.status, 'running'),
            ne(agentTaskRunTable.id, facts.jobId),
            eq(jobTable.status, 'running')
          )
        )
        .limit(1)
        .get()
    )
  }

  /** Write the run's settled outcome, creating its record if earlier writes were lost. */
  recordOutcomeTx(tx: DbOrTx, facts: AgentTaskRunJobFacts, outcome: AgentTaskRunOutcome): void {
    const values: InsertAgentTaskRunRow = {
      ...facts,
      id: facts.jobId,
      status: outcome.status,
      reasonCode: outcome.reasonCode,
      reason: outcome.reason,
      startedAt: outcome.startedAt,
      finishedAt: outcome.finishedAt,
      runSessionId: this.existingSessionIdTx(tx, outcome.runSessionId),
      contextSource: outcome.contextSource,
      contextReason: outcome.contextReason,
      summary: outcome.summary,
      ...(outcome.reportUndelivered ? { report: 'undelivered' as const } : {})
    }
    tx.insert(agentTaskRunTable)
      .values(values)
      .onConflictDoUpdate({
        target: agentTaskRunTable.id,
        set: {
          status: values.status,
          reasonCode: values.reasonCode,
          reason: values.reason,
          startedAt: values.startedAt,
          finishedAt: values.finishedAt,
          runSessionId: values.runSessionId,
          contextSource: values.contextSource,
          contextReason: values.contextReason,
          summary: values.summary,
          ...(outcome.reportUndelivered
            ? {
                report: sql`CASE WHEN ${agentTaskRunTable.report} = 'none' THEN 'undelivered' ELSE ${agentTaskRunTable.report} END`
              }
            : {})
        }
      })
      .run()
  }

  /**
   * Link a running run to the session it runs in, before its first turn connects.
   *
   * @returns the run session this link replaced, when a run replayed after a crash opened a new one.
   */
  recordRunSessionTx(tx: DbOrTx, jobId: string, sessionId: string, context: AgentTaskRunContext | null): string | null {
    const previous = tx
      .select({ id: agentSessionTable.id })
      .from(agentTaskRunTable)
      .innerJoin(
        agentSessionTable,
        and(eq(agentSessionTable.id, agentTaskRunTable.runSessionId), eq(agentSessionTable.type, 'background'))
      )
      .where(and(eq(agentTaskRunTable.id, jobId), ne(agentSessionTable.id, sessionId)))
      .get()
    const linked = tx
      .update(agentTaskRunTable)
      .set({
        runSessionId: sessionId,
        contextSource: context?.source ?? null,
        contextReason: context?.source === 'fresh' ? context.reason : null
      })
      .where(
        and(eq(agentTaskRunTable.id, jobId), inArray(agentTaskRunTable.status, [...ACTIVE_AGENT_TASK_RUN_STATUSES]))
      )
      .run()
    return linked.changes > 0 ? (previous?.id ?? null) : null
  }

  /** Read the delivered report link recorded for a run, if any. */
  getReportDeliveryTx(
    tx: DbOrTx,
    runId: string
  ): { reportSessionId: string | null; reportMessageId: string | null } | null {
    return (
      tx
        .select({
          reportSessionId: agentTaskRunTable.reportSessionId,
          reportMessageId: agentTaskRunTable.reportMessageId
        })
        .from(agentTaskRunTable)
        .where(and(ordinaryRun, eq(agentTaskRunTable.id, runId)))
        .limit(1)
        .all()[0] ?? null
    )
  }

  /** Link a run to the delivery that carries its report, in the transaction that accepts it. */
  recordReportAcceptedTx(tx: DbOrTx, runId: string, report: { sessionId: string; messageId: string }): void {
    tx.update(agentTaskRunTable)
      .set({ report: 'pending', reportSessionId: report.sessionId, reportMessageId: report.messageId })
      .where(eq(agentTaskRunTable.id, runId))
      .run()
  }

  /** Settle a run's report once its relay turn ends, or as undelivered when its delivery was not accepted. */
  recordReportOutcomeTx(tx: DbOrTx, runId: string, report: 'relayed' | 'relay-failed' | 'undelivered'): void {
    tx.update(agentTaskRunTable).set({ report }).where(eq(agentTaskRunTable.id, runId)).run()
  }

  /** Publish task and run-list projections after a run record or report state commits. */
  notifyRunChange(taskId: string, runId: string, kind: 'membership' | 'projection'): void {
    notifyDataApiDataChange([
      ...taskReadModelEffects([taskId]),
      { endpoint: '/agents/:agentId/tasks/:taskId/logs', kind, routeParams: { taskId }, entityIds: [runId] },
      { endpoint: '/agent-task-runs', kind, entityIds: [runId] },
      { endpoint: '/agent-task-runs/attention' }
    ])
  }

  /**
   * Whether a session is a task run's own background session. Runtimes enforce
   * the run result schema there; conversations a run once used are not run sessions.
   */
  isRunSession(sessionId: string): boolean {
    return (
      application
        .get('DbService')
        .getDb()
        .select({ id: agentTaskRunTable.id })
        .from(agentTaskRunTable)
        .innerJoin(agentSessionTable, eq(agentSessionTable.id, agentTaskRunTable.runSessionId))
        .where(
          and(ordinaryRun, eq(agentTaskRunTable.runSessionId, sessionId), eq(agentSessionTable.type, 'background'))
        )
        .limit(1)
        .all().length > 0
    )
  }

  /**
   * The session of a completed run whose report was accepted for delivery, or that ended without
   * one. It is deleted right after the run; a report that never reached a conversation keeps it.
   */
  getReleasableRunSession(runId: string): { runId: string; taskId: string; sessionId: string } | null {
    const row = this.selectRunSessions(application.get('DbService').getDb())
      .where(and(eq(agentTaskRunTable.id, runId), releasableRun()))
      .get()
    return row ?? null
  }

  /**
   * Run sessions retention deletes: those of releasable runs, and those of other settled runs that
   * finished before `retainedBefore`. Ordered by run id; pass the last one as `afterRunId`.
   */
  listExpiredRunSessions(
    retainedBefore: number,
    options: { afterRunId?: string; limit: number }
  ): Array<{ runId: string; taskId: string; sessionId: string }> {
    return this.selectRunSessions(application.get('DbService').getDb())
      .where(
        and(
          options.afterRunId ? gt(agentTaskRunTable.id, options.afterRunId) : undefined,
          notInArray(agentTaskRunTable.status, [...ACTIVE_AGENT_TASK_RUN_STATUSES]),
          or(
            releasableRun(),
            lt(agentTaskRunTable.finishedAt, retainedBefore),
            and(isNull(agentTaskRunTable.finishedAt), lt(agentTaskRunTable.scheduledAt, retainedBefore))
          )
        )
      )
      .orderBy(asc(agentTaskRunTable.id))
      .limit(options.limit)
      .all()
  }

  /**
   * Live background task run sessions no audit record points to anymore (for example, a
   * replaced crash-replay session whose immediate discard failed or ran during shutdown).
   */
  listOrphanedRunSessions(createdBefore: number, options: { afterSessionId?: string; limit: number }): string[] {
    const db = application.get('DbService').getDb()
    return db
      .select({ id: agentSessionTable.id })
      .from(agentSessionTable)
      .where(
        and(
          eq(agentSessionTable.type, 'background'),
          isNotNull(agentSessionTable.taskId),
          isNull(agentSessionTable.ownerSessionId),
          isNull(agentSessionTable.deletedAt),
          lt(agentSessionTable.createdAt, createdBefore),
          notExists(
            db
              .select({ id: agentTaskRunTable.id })
              .from(agentTaskRunTable)
              .where(
                or(
                  eq(agentTaskRunTable.runSessionId, agentSessionTable.id),
                  and(
                    isNotNull(agentTaskRunTable.planRevision),
                    eq(agentTaskRunTable.targetSessionId, agentSessionTable.id)
                  )
                )
              )
          ),
          options.afterSessionId ? gt(agentSessionTable.id, options.afterSessionId) : undefined
        )
      )
      .orderBy(asc(agentSessionTable.id))
      .limit(options.limit)
      .all()
      .map((row) => row.id)
  }

  /**
   * Delete up to `limit` records planned before `cutoffMs` whose run session is gone. A record of a run
   * from before run sessions points at a conversation, which retention never deletes, so it goes as well.
   */
  purgeExpiredTx(tx: DbOrTx, cutoffMs: number, limit: number): Array<{ id: string; taskId: string }> {
    const rows = tx
      .select({ id: agentTaskRunTable.id, taskId: agentTaskRunTable.taskId })
      .from(agentTaskRunTable)
      .where(
        and(
          lt(agentTaskRunTable.scheduledAt, cutoffMs),
          // Managed observations, admissions and duplicate prevention outlive ordinary audit retention.
          ordinaryRun,
          notExists(
            tx
              .select({ id: agentSessionTable.id })
              .from(agentSessionTable)
              .where(
                and(eq(agentSessionTable.id, agentTaskRunTable.runSessionId), eq(agentSessionTable.type, 'background'))
              )
          )
        )
      )
      .limit(limit)
      .all()
    if (rows.length > 0)
      tx.delete(agentTaskRunTable)
        .where(
          inArray(
            agentTaskRunTable.id,
            rows.map((row) => row.id)
          )
        )
        .run()
    return rows
  }

  /**
   * One record per detection: `missedCount` carries how many fires were missed. Nothing runs.
   *
   * @returns the new record's id.
   */
  recordMissedTx(
    tx: DbOrTx,
    input: { taskId: string; agentId: string; missedCount: number; lastFireAt: number | null; detectedAt: number }
  ): string {
    return tx
      .insert(agentTaskRunTable)
      .values({
        taskId: input.taskId,
        agentId: input.agentId,
        trigger: 'missed',
        status: 'missed',
        reasonCode: 'app-not-running',
        missedCount: input.missedCount,
        lastFireAt: input.lastFireAt,
        scheduledAt: input.detectedAt
      })
      .returning({ id: agentTaskRunTable.id })
      .get().id
  }

  /**
   * Repair records against surviving `agent.task` job rows: create a record a
   * lost write never created, settle an active record whose job settled or
   * has a requested stop, and settle as interrupted an active record whose job row is gone.
   *
   * @returns how many records were created or changed.
   */
  reconcileWithJobsTx(tx: DbOrTx): number {
    // Join rather than bind job ids: retained job history can exceed SQLite's bound-parameter limit.
    const candidates = tx
      .select({ job: jobTable, status: agentTaskRunTable.status })
      .from(jobTable)
      .leftJoin(agentTaskRunTable, eq(agentTaskRunTable.id, jobTable.id))
      .where(
        and(
          eq(jobTable.type, AGENT_TASK_TYPE),
          isNotNull(jobTable.scheduleId),
          ordinaryRun,
          or(isNull(agentTaskRunTable.id), inArray(agentTaskRunTable.status, [...ACTIVE_AGENT_TASK_RUN_STATUSES]))
        )
      )
      .all()
    let changed = 0
    for (const candidate of candidates) {
      // oxlint-disable-next-line tx-boundary/no-ambient-db-in-tx -- pure row mapping, touches no database
      const job = jobService.rowToSnapshot(candidate.job)
      const facts = agentTaskRunFactsFromJob(job)
      if (!facts) continue
      // Job recovery later cancels a requested stop without settling the run, so settle it here.
      const stopRequested =
        job.cancelRequested && (job.status === 'pending' || job.status === 'delayed' || job.status === 'running')
      const outcome = agentTaskRunOutcomeFromJob(stopRequested ? { ...job, status: 'cancelled' } : job)
      if (candidate.status !== null && isActiveAgentTaskRunStatus(outcome.status)) continue
      this.recordOutcomeTx(tx, facts, outcome)
      changed++
    }
    const lost = tx
      .update(agentTaskRunTable)
      .set({ status: 'interrupted', reasonCode: 'job-lost', finishedAt: Date.now() })
      .where(
        and(
          inArray(agentTaskRunTable.status, [...ACTIVE_AGENT_TASK_RUN_STATUSES]),
          isNotNull(agentTaskRunTable.jobId),
          ordinaryRun,
          notExists(tx.select({ id: jobTable.id }).from(jobTable).where(eq(jobTable.id, agentTaskRunTable.jobId)))
        )
      )
      .run()
    return changed + lost.changes
  }

  /** A task's records, newest planned time first. */
  listByTask(taskId: string, options: AgentTaskRunListOptions = {}): { runs: AgentTaskRunRecord[]; total: number } {
    const db = application.get('DbService').getDb()
    const where = this.taskConditions(taskId, options.excludeStatuses)
    // SQLite uses LIMIT -1 for an unbounded page. Drizzle omits a negative numeric limit unless it is bound.
    const rows = this.selectRecords(db)
      .where(where)
      .orderBy(desc(agentTaskRunTable.scheduledAt), desc(agentTaskRunTable.id))
      .limit(sql.placeholder('limit'))
      .offset(options.offset ?? 0)
      .all({ limit: options.limit ?? -1 })
    const total = db.select({ total: count() }).from(agentTaskRunTable).where(where).get()?.total ?? 0
    return { runs: rows.map(toRunRecord), total }
  }

  /**
   * One Agent's records of a task, newest planned time first, in pages of `limit`. Pass the
   * previous page's `nextCursor` as `cursor`; `statuses` keeps only records in those states.
   */
  listAgentRuns(
    agentId: string,
    taskId: string,
    options: { statuses?: readonly AgentTaskRunStatus[]; cursor?: string; limit: number }
  ): { runs: AgentTaskRunRecord[]; nextCursor: string | null } {
    const after = options.cursor ? parseRunCursor(options.cursor) : null
    const rows = this.selectRecords(application.get('DbService').getDb())
      .where(
        and(
          this.taskConditions(taskId),
          eq(agentTaskRunTable.agentId, agentId),
          options.statuses?.length ? inArray(agentTaskRunTable.status, [...options.statuses]) : undefined,
          after
            ? or(
                lt(agentTaskRunTable.scheduledAt, after.scheduledAt),
                and(eq(agentTaskRunTable.scheduledAt, after.scheduledAt), lt(agentTaskRunTable.id, after.id))
              )
            : undefined
        )
      )
      .orderBy(desc(agentTaskRunTable.scheduledAt), desc(agentTaskRunTable.id))
      .limit(options.limit + 1)
      .all()
    const page = rows.slice(0, options.limit).map(toRunRecord)
    const last = page[page.length - 1]
    return { runs: page, nextCursor: rows.length > options.limit && last ? `${last.scheduledAt}:${last.id}` : null }
  }

  /** Runs with task names, newest start first, falling back to scheduled time for unstarted runs. */
  listAll(options: {
    filter?: AgentTaskRunFilter
    taskId?: string
    includeRunId?: string
    limit: number
    offset?: number
  }): {
    runs: Array<AgentTaskRunRecord & { taskName: string; unread: boolean }>
    total: number
  } {
    const db = application.get('DbService').getDb()
    const where = and(
      ordinaryRun,
      options.filter === 'completed'
        ? eq(agentTaskRunTable.status, 'completed')
        : options.filter === 'problems'
          ? inArray(agentTaskRunTable.status, [...AGENT_TASK_RUN_PROBLEM_STATUSES])
          : undefined,
      options.taskId ? eq(agentTaskRunTable.taskId, options.taskId) : undefined
    )
    const effectiveStartedAt = sql<number>`coalesce(${agentTaskRunTable.startedAt}, ${agentTaskRunTable.scheduledAt})`
    const rows = this.selectListAllRows(db)
      .where(where)
      .orderBy(desc(effectiveStartedAt), desc(agentTaskRunTable.id))
      .limit(options.limit)
      .offset(options.offset ?? 0)
      .all()
    if (
      options.includeRunId &&
      (options.offset ?? 0) === 0 &&
      !rows.some((row) => row.run.id === options.includeRunId)
    ) {
      const focusedRow = this.selectListAllRows(db)
        .where(and(where, eq(agentTaskRunTable.id, options.includeRunId)))
        .limit(1)
        .get()
      if (focusedRow) rows.push(focusedRow)
    }
    const unreadRunIds = this.findUnreadRunIds(
      db,
      rows.filter((row) => row.run.report === 'relayed').map((row) => row.run.id)
    )
    const total = db.select({ total: count() }).from(agentTaskRunTable).where(where).get()?.total ?? 0
    return {
      runs: rows.map((row) => ({ ...toRunRecord(row), taskName: row.taskName, unread: unreadRunIds.has(row.run.id) })),
      total
    }
  }

  private selectListAllRows(db: DbOrTx) {
    return db
      .select({
        run: agentTaskRunTable,
        cancelRequested: jobTable.cancelRequested,
        cancelRequestedAt: jobTable.cancelRequestedAt,
        openReportSessionId: agentSessionTable.id,
        runSessionType: runSession.type,
        runSessionDeletedAt: runSession.deletedAt,
        taskName: jobScheduleTable.name
      })
      .from(agentTaskRunTable)
      .innerJoin(jobScheduleTable, eq(jobScheduleTable.id, agentTaskRunTable.taskId))
      .leftJoin(jobTable, eq(jobTable.id, agentTaskRunTable.jobId))
      .leftJoin(agentSessionTable, openReportSession)
      .leftJoin(runSession, eq(runSession.id, agentTaskRunTable.runSessionId))
  }

  private findUnreadRunIds(db: DbOrTx, runIds: readonly string[]): Set<string> {
    const uniqueIds = [...new Set(runIds)]
    if (uniqueIds.length === 0) return new Set()
    const n = notificationRecordTable
    const runIdExpr = sql<string | null>`json_extract(${n.target}, '$.runId')`
    const cutoff = Date.now() - NOTIFICATION_RETENTION_MS
    const unread = new Set<string>()
    for (let i = 0; i < uniqueIds.length; i += 500) {
      const chunk = uniqueIds.slice(i, i + 500)
      const rows = db
        .select({ runId: runIdExpr })
        .from(n)
        .where(and(unreadNotificationWhere(cutoff), inArray(runIdExpr, chunk)))
        .all()
      for (const row of rows) {
        if (row.runId) unread.add(row.runId)
      }
    }
    return unread
  }

  /** Settled runs of a task fired at or after `since`, by outcome; a missed record counts its fires since then. */
  countOutcomesSince(taskId: string, since: number): TaskRecentOutcomes {
    const db = application.get('DbService').getDb()
    const inWindow = and(this.taskConditions(taskId), gte(agentTaskRunTable.scheduledAt, since))
    const rows = db
      .select({ status: agentTaskRunTable.status, total: count() })
      .from(agentTaskRunTable)
      .where(inWindow)
      .groupBy(agentTaskRunTable.status)
      .all()
    const sum = (...statuses: AgentTaskRunRow['status'][]) =>
      rows.reduce((total, row) => (statuses.includes(row.status) ? total + row.total : total), 0)
    // A missed record is dated when the app noticed it, and its fires can start before the window.
    const trigger = jobScheduleService.getById(taskId)?.trigger
    const missed = db
      .select({ missedCount: agentTaskRunTable.missedCount, detectedAt: agentTaskRunTable.scheduledAt })
      .from(agentTaskRunTable)
      .where(and(inWindow, eq(agentTaskRunTable.status, 'missed')))
      .all()
      .reduce((total, record) => {
        const fires = record.missedCount ?? 1
        return total + (trigger ? countFiresBetween(trigger, since, record.detectedAt, fires) : fires)
      }, 0)
    return { completed: sum('completed'), failed: sum('failed', 'interrupted'), missed }
  }

  /** Unread reports per task, and the tasks with a run still queued or running with its start time, newest first. */
  attention(): AgentTaskRunAttention {
    const db = application.get('DbService').getDb()
    const n = notificationRecordTable
    const unread = db
      .select({
        taskId: agentTaskRunTable.taskId,
        count: sql<number>`count(distinct ${agentTaskRunTable.id})`
      })
      .from(n)
      .innerJoin(
        agentTaskRunTable,
        and(
          eq(agentTaskRunTable.id, sql`json_extract(${n.target}, '$.runId')`),
          ordinaryRun,
          eq(agentTaskRunTable.report, 'relayed')
        )
      )
      .where(unreadNotificationWhere(Date.now() - NOTIFICATION_RETENTION_MS))
      .groupBy(agentTaskRunTable.taskId)
      .all()
    const running = db
      .select({ taskId: agentTaskRunTable.taskId, startedAt: agentTaskRunTable.startedAt })
      .from(agentTaskRunTable)
      .where(and(ordinaryRun, inArray(agentTaskRunTable.status, [...ACTIVE_AGENT_TASK_RUN_STATUSES])))
      .orderBy(
        sql`case when ${agentTaskRunTable.status} = 'running' then 0 else 1 end`,
        desc(agentTaskRunTable.scheduledAt)
      )
      .all()
    return {
      unread: unread.flatMap((row) => (row.taskId ? [{ taskId: row.taskId, count: row.count }] : [])),
      running: running.flatMap(({ taskId, startedAt }) =>
        taskId ? [{ taskId, startedAt: startedAt === null ? null : new Date(startedAt).toISOString() }] : []
      )
    }
  }

  /** One of a task's records, or null when the task has no record with this id. */
  getByTask(taskId: string, runId: string): AgentTaskRunRecord | null {
    const row = this.selectRecords(application.get('DbService').getDb())
      .where(and(this.taskConditions(taskId), eq(agentTaskRunTable.id, runId)))
      .get()
    return row ? toRunRecord(row) : null
  }

  getById(runId: string): AgentTaskRunRecord | null {
    const row = this.selectRecords(application.get('DbService').getDb())
      .where(and(ordinaryRun, eq(agentTaskRunTable.id, runId)))
      .get()
    return row ? toRunRecord(row) : null
  }

  private selectRecords(db: DbOrTx) {
    return db
      .select({
        run: agentTaskRunTable,
        cancelRequested: jobTable.cancelRequested,
        cancelRequestedAt: jobTable.cancelRequestedAt,
        openReportSessionId: agentSessionTable.id,
        runSessionType: runSession.type,
        runSessionDeletedAt: runSession.deletedAt
      })
      .from(agentTaskRunTable)
      .leftJoin(jobTable, eq(jobTable.id, agentTaskRunTable.jobId))
      .leftJoin(agentSessionTable, openReportSession)
      .leftJoin(runSession, eq(runSession.id, agentTaskRunTable.runSessionId))
  }

  /** Records with a live run session. Only background sessions count, so no conversation is ever a run's to delete. */
  private selectRunSessions(db: DbOrTx) {
    return db
      .select({ runId: agentTaskRunTable.id, taskId: agentTaskRunTable.taskId, sessionId: agentSessionTable.id })
      .from(agentTaskRunTable)
      .innerJoin(
        agentSessionTable,
        and(
          ordinaryRun,
          eq(agentSessionTable.id, agentTaskRunTable.runSessionId),
          eq(agentSessionTable.type, 'background'),
          isNull(agentSessionTable.deletedAt)
        )
      )
  }

  private taskConditions(taskId: string, excludeStatuses: readonly AgentTaskRunStatus[] = []): SQL | undefined {
    return and(
      ordinaryRun,
      eq(agentTaskRunTable.taskId, taskId),
      excludeStatuses.length > 0 ? notInArray(agentTaskRunTable.status, [...excludeStatuses]) : undefined
    )
  }

  /** Keep a session reference only while the session row exists; the FK would reject a dangling id. */
  private existingSessionIdTx(tx: DbOrTx, sessionId: string | null): string | null {
    if (!sessionId) return null
    const row = tx
      .select({ id: agentSessionTable.id })
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, sessionId))
      .get()
    return row?.id ?? null
  }
}

function parseRunCursor(cursor: string): { scheduledAt: number; id: string } {
  const separator = cursor.indexOf(':')
  const scheduledAt = Number(cursor.slice(0, separator))
  const id = cursor.slice(separator + 1)
  if (separator <= 0 || !Number.isSafeInteger(scheduledAt) || !id) throw new Error(`Invalid run cursor: ${cursor}`)
  return { scheduledAt, id }
}

/** A completed run whose report reached a conversation, or that had none. */
function releasableRun(): SQL | undefined {
  return and(eq(agentTaskRunTable.status, 'completed'), ne(agentTaskRunTable.report, 'undelivered'))
}

export const agentTaskRunService = new AgentTaskRunService()
