/**
 * Job handler for `agent.task` — scheduled agent prompts.
 *
 * Thin metadata + execute wrapper; business logic lives in `./runAgentTask`.
 * Failure backstop: after three consecutive failed terminal jobs on the same
 * schedule, pauses the schedule (atomic `enabled=false` + circuit-breaker
 * marker, then a post-commit timer sync). The
 * `jobTable` rows are the single source of truth — no in-memory counter
 * (the legacy `SchedulerService.consecutiveErrors` map reset on every process
 * restart, making the breaker effectively unreachable in practice).
 *
 * Every lifecycle step also writes the run's audit record (`agent_task_run`),
 * which outlives job GC. Audit writes are best-effort: a failure is logged and
 * repaired by `AgentTaskRunService.reconcileWithJobsTx` at the next startup.
 */

import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import {
  agentTaskRunFactsFromJob,
  agentTaskRunOutcomeFromJob,
  agentTaskRunService
} from '@data/services/AgentTaskRunService'
import { agentTaskService, writeCircuitBreakerPaused } from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { loggerService } from '@logger'
import type { JobHandler, JobMissEvent } from '@main/core/job/types'
import { AGENT_TASK_RUN_COALESCED_REASON } from '@shared/data/api/schemas/agentTaskRuns'
import { isTerminalStatus, type JobSnapshot } from '@shared/data/api/schemas/jobs'

import { publishScheduledTaskResult } from './agentTaskNotification'
import { type AgentTaskInput, runAgentTask } from './runAgentTask'

declare module '@main/core/job/jobRegistry' {
  interface JobRegistry {
    'agent.task': {
      agentId: string
      prompt: string
      workspace?: AgentTaskInput['workspace']
      reuseRevision: number
      /** Fire-time precondition; absent on rows written before guards existed. */
      guard?: AgentTaskInput['guard']
      /** Per-task timeout in minutes. Enforced inside `runAgentTask`; handler-level
       *  `defaultTimeoutMs` is intentionally unset so each task may set its own value. */
      timeoutMinutes: number
    }
  }
}

const logger = loggerService.withContext('agentTaskJobHandler')

const RECENT_TERMINAL_WINDOW = 3

const pendingManualFires = new Set<string>()

/**
 * Run `trigger` so that the job it enqueues for `scheduleId` is audited as a
 * manual run. The schedule fire path cannot tell a manual fire apart, and both
 * callers serialize triggers per schedule.
 */
export async function runManualFire<T>(scheduleId: string, trigger: () => Promise<T>): Promise<T> {
  pendingManualFires.add(scheduleId)
  try {
    return await trigger()
  } finally {
    pendingManualFires.delete(scheduleId)
  }
}

function writeRunAudit<T>(operation: string, jobId: string | null, write: (tx: DbOrTx) => T): T | undefined {
  try {
    return application.get('DbService').withWriteTx(write)
  } catch (error) {
    logger.warn('Failed to write task run audit record', { operation, jobId, error })
    return undefined
  }
}

function recordRunQueued(snapshot: JobSnapshot): void {
  const manual = snapshot.scheduleId !== null && pendingManualFires.delete(snapshot.scheduleId)
  const facts = agentTaskRunFactsFromJob(snapshot, manual ? 'manual' : undefined)
  if (!facts) return
  writeRunAudit('enqueue', snapshot.id, (tx) => agentTaskRunService.recordQueuedTx(tx, facts))
}

/** A failed audit write lets the run start: the audit observes runs and never blocks one. */
function recordRunStarted(job: JobSnapshot): 'started' | 'coalesced' {
  const facts = agentTaskRunFactsFromJob(job)
  if (!facts) return 'started'
  return writeRunAudit('start', job.id, (tx) => agentTaskRunService.recordStartedTx(tx, facts, Date.now())) ?? 'started'
}

function recordRunSettled(jobId: string): void {
  const job = jobService.getById(jobId)
  const facts = job && agentTaskRunFactsFromJob(job)
  if (!job || !facts) return
  writeRunAudit('settle', jobId, (tx) =>
    agentTaskRunService.recordOutcomeTx(tx, facts, agentTaskRunOutcomeFromJob(job))
  )
}

function recordRunsMissed(event: JobMissEvent): void {
  const template = jobScheduleService.getById(event.scheduleId)?.jobInputTemplate
  const agentId =
    typeof template === 'object' && template !== null ? (template as { agentId?: unknown }).agentId : undefined
  if (typeof agentId !== 'string') return
  const runId = writeRunAudit('missed', null, (tx) =>
    agentTaskRunService.recordMissedTx(tx, {
      taskId: event.scheduleId,
      agentId,
      missedCount: event.missedCount,
      lastFireAt: event.lastFireAt,
      detectedAt: Date.now()
    })
  )
  if (runId) agentTaskService.notifyRunChange(event.scheduleId, runId, 'membership')
}

export const agentTaskJobHandler: JobHandler<AgentTaskInput> = {
  /** Preserve the existing at-least-once recovery contract; reuse mode inherits its crash-replay limitation. */
  recovery: 'retry',
  retainTerminalHistoryForTtl: true,

  /** Bound same-agent parallelism to limit subprocess and workspace contention. */
  defaultQueue: (input) => `agent:${input.agentId}`,

  defaultConcurrency: 3,

  /**
   * Schedule-driven tasks do not retry inside the Job runtime — failure
   * surfaces to `onSettled` and the circuit breaker decides whether to pause.
   * Re-attempting an LLM call automatically is rarely helpful and can rack
   * up token spend without diagnostic value.
   */
  defaultRetryPolicy: { maxAttempts: 1, backoff: 'none', baseDelayMs: 0, maxDelayMs: 0 },

  onEnqueued(snapshot) {
    if (snapshot.scheduleId) {
      recordRunQueued(snapshot)
      agentTaskService.notifyRunChange(snapshot.scheduleId, snapshot.id, 'membership')
    }
  },

  async execute(ctx) {
    // The row is already `running` here; publish so open task lists leave the
    // previous run's state. JobContext carries no scheduleId — resolve the row.
    const job = jobService.getById(ctx.jobId)
    const start = job ? recordRunStarted(job) : 'started'
    const scheduleId = job?.scheduleId
    if (scheduleId) {
      agentTaskService.notifyRunChange(scheduleId, ctx.jobId, 'projection')
    }
    if (start === 'coalesced') {
      return {
        kind: 'skipped',
        result: 'Skipped (another run is running)',
        reasonCode: AGENT_TASK_RUN_COALESCED_REASON
      }
    }
    return await runAgentTask(ctx)
  },

  /** Records missed fires only; `skip-missed` never runs them. */
  onMissed(event) {
    recordRunsMissed(event)
  },

  async onSettled(event) {
    recordRunSettled(event.jobId)
    // onSettled also runs when the terminal write itself failed (finalizeJob
    // synthesizes a failed snapshot to free the slot; the row stays
    // non-terminal and restart recovery replays it). Clear membership only
    // against the durable row state, or that replay would re-face the guard
    // against its own watermark and be converted into a completed skip. A
    // cleanup failure only leaves a dead entry (a terminal job never
    // replays), so it must not break the remaining settle handling.
    if (event.scheduleId) {
      try {
        const row = jobService.getById(event.jobId)
        if (row && isTerminalStatus(row.status)) {
          application.get('AgentJobsService').clearTaskAdmission({
            scheduleId: event.scheduleId,
            jobId: event.jobId
          })
        }
      } catch (error) {
        logger.warn('Failed to clear the admitted-job record on settle', {
          scheduleId: event.scheduleId,
          jobId: event.jobId,
          error: (error as Error).message
        })
      }
    }
    if (event.status === 'completed' && event.scheduleId) {
      application
        .get('DbService')
        .withWriteTx((tx) =>
          agentTaskService.completeMissedRunTx(tx, event.scheduleId!, event.jobId, Date.now(), event.output)
        )
      application.get('AgentJobsService').releaseRunSession(event.jobId)
    }
    // Settling moves the run into or out of filtered run lists, such as the problems list.
    if (event.scheduleId) {
      agentTaskService.notifyRunChange(event.scheduleId, event.jobId, 'membership')
    }
    if (event.scheduleId) {
      try {
        await publishScheduledTaskResult(event.jobId)
      } catch (error) {
        logger.warn('Failed to publish settled task result', { jobId: event.jobId, error })
      }
    }
    if (event.status !== 'failed' || !event.scheduleId) return
    // Captured once — closure capture would lose the narrowing above.
    const scheduleId = event.scheduleId

    const recent = jobService.listRecentTerminalByScheduleId(scheduleId, RECENT_TERMINAL_WINDOW, {
      excludeOutputReasonCode: AGENT_TASK_RUN_COALESCED_REASON
    })
    if (recent.length < RECENT_TERMINAL_WINDOW) return
    if (!recent.every((j) => j.status === 'failed')) return

    logger.warn('Agent task schedule failed in last N terminal runs — pausing', {
      scheduleId,
      window: RECENT_TERMINAL_WINDOW
    })
    try {
      // Pause and mark in one transaction, so no schedule write lands between
      // the pause and its marker. The post-commit timer sync disposes the armed timer (same two-step pattern
      // as the other schedule mutations).
      application.get('DbService').withWriteTx((tx) => {
        const snapshot = jobScheduleService.getByIdTx(tx, scheduleId)
        application.get('JobManager').updateJobScheduleTx(tx, scheduleId, {
          enabled: false,
          metadata: writeCircuitBreakerPaused(snapshot?.metadata, true)
        })
      })
      application.get('JobManager').syncJobScheduleTimerById(scheduleId)
    } catch (err) {
      logger.error('Failed to pause schedule after consecutive failures', err as Error, {
        scheduleId
      })
    }
  }
}
