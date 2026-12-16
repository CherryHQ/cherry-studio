/**
 * Audit records for scheduled agent task runs (`agent_task_run`).
 *
 * The `agent.task` handler writes one record per job at enqueue, start and
 * settlement, and one record per startup miss detection. Heartbeat runs are
 * not audited: they fire every few minutes and are not tasks the user manages. Writes are
 * best-effort observers of the job lifecycle, so a startup pass reconciles
 * records against the job rows that survive GC.
 */

import { and, eq, inArray, isNotNull, isNull, notExists, or } from 'drizzle-orm'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskRunTable, type InsertAgentTaskRunRow } from '@data/db/schemas/agentTaskRun'
import { jobTable } from '@data/db/schemas/job'
import type { DbOrTx } from '@data/db/types'
import { HEARTBEAT_PROMPT_SENTINEL } from '@data/services/agentTaskDefaults'
import { jobService } from '@data/services/JobService'
import {
  ACTIVE_AGENT_TASK_RUN_STATUSES,
  type AgentTaskRunStatus,
  type AgentTaskRunTrigger,
  isActiveAgentTaskRunStatus
} from '@shared/data/api/schemas/agentTaskRuns'
import type { JobSnapshot } from '@shared/data/api/schemas/jobs'

const AGENT_TASK_TYPE = 'agent.task'

/** Idempotency-key prefix of the manual run that replaces a missed one-shot task. */
export const MISSED_TASK_RUN_IDEMPOTENCY_PREFIX = 'agent-task-missed:'

export type AgentTaskRunJobFacts = {
  jobId: string
  taskId: string
  agentId: string
  trigger: AgentTaskRunTrigger
  scheduledAt: number
  /** The job's enqueue time, so a record backfilled at startup sorts with its real history. */
  createdAt: number
}

export type AgentTaskRunOutcome = {
  status: AgentTaskRunStatus
  reasonCode: string | null
  reason: string | null
  startedAt: number | null
  finishedAt: number | null
  runSessionId: string | null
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

/** Whether an `agent.task` input or schedule template belongs to an agent heartbeat. */
export function isHeartbeatTaskInput(input: unknown): boolean {
  return isPlainRecord(input) && input.prompt === HEARTBEAT_PROMPT_SENTINEL
}

/** The facts an audit record needs from an `agent.task` job, or null for an ad-hoc job or a heartbeat. */
export function agentTaskRunFactsFromJob(
  job: Pick<
    JobSnapshot,
    'id' | 'type' | 'scheduleId' | 'input' | 'scheduledAt' | 'createdAt' | 'status' | 'idempotencyKey'
  >,
  trigger?: AgentTaskRunTrigger
): AgentTaskRunJobFacts | null {
  if (job.type !== AGENT_TASK_TYPE || !job.scheduleId || isHeartbeatTaskInput(job.input)) return null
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
  const base = { startedAt, finishedAt: parseTime(job.finishedAt), runSessionId, reasonCode: null, reason: null }

  switch (job.status) {
    case 'pending':
    case 'delayed':
      return { ...base, status: 'queued', startedAt: null }
    case 'running':
      return { ...base, status: 'running' }
    case 'completed':
      return output?.kind === 'skipped'
        ? {
            ...base,
            status: 'skipped',
            reasonCode: stringField(output, 'reasonCode'),
            reason: stringField(output, 'result')
          }
        : { ...base, status: 'completed' }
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

export class AgentTaskRunService {
  /** Record an enqueued run. A job that already has a record keeps it. */
  recordQueuedTx(tx: DbOrTx, facts: AgentTaskRunJobFacts): void {
    tx.insert(agentTaskRunTable)
      .values({ ...facts, id: facts.jobId, status: 'queued' })
      .onConflictDoNothing({ target: agentTaskRunTable.id })
      .run()
  }

  /** Mark a run as started, creating its record if the enqueue write was lost. Never reopens a settled run. */
  recordStartedTx(tx: DbOrTx, facts: AgentTaskRunJobFacts, startedAt: number): void {
    tx.insert(agentTaskRunTable)
      .values({ ...facts, id: facts.jobId, status: 'running', startedAt })
      .onConflictDoUpdate({
        target: agentTaskRunTable.id,
        set: { status: 'running', startedAt },
        setWhere: inArray(agentTaskRunTable.status, [...ACTIVE_AGENT_TASK_RUN_STATUSES])
      })
      .run()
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
      runSessionId: this.existingSessionIdTx(tx, outcome.runSessionId)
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
          runSessionId: values.runSessionId
        }
      })
      .run()
  }

  /** One record per detection: `missedCount` carries how many fires were missed. Nothing runs. */
  recordMissedTx(
    tx: DbOrTx,
    input: { taskId: string; agentId: string; missedCount: number; lastFireAt: number | null; detectedAt: number }
  ): void {
    tx.insert(agentTaskRunTable)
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
      .run()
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
          notExists(tx.select({ id: jobTable.id }).from(jobTable).where(eq(jobTable.id, agentTaskRunTable.jobId)))
        )
      )
      .run()
    return changed + lost.changes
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

export const agentTaskRunService = new AgentTaskRunService()
