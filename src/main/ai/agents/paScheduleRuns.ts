import { createHash } from 'node:crypto'

import { Cron } from 'croner'

import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import type { ManagedScheduleScope } from '@data/services/managedScheduleContext'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { isPaSchedulingEnabled } from '@main/ai/agents/paScheduleAvailability'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { JobScheduleSnapshot, Trigger } from '@shared/data/api/schemas/jobs'
import { readPaPlan } from '@shared/data/api/schemas/paSchedules'

import { notifyPaPlanCards } from './paScheduleNotifications'
import { verifyPaPlanTx } from './paSchedulePolicy'

export type PaScheduleJobInput = { paPlanId: string }

export type PlanFire =
  | { kind: 'schedule'; scheduledForUtc: number }
  | { kind: 'initialize' | 'manual'; operationId: string }

/** Treat even a malformed managed marker as private. */
export function isPaScheduleJobInput(input: unknown): input is { paPlanId: unknown } {
  return typeof input === 'object' && input !== null && Object.hasOwn(input, 'paPlanId')
}

/** Calculate the next occurrence against the calendar, using the original fire as the anchor. */
export function nextPaScheduleOccurrence(trigger: Trigger, after: number): number | null {
  switch (trigger.kind) {
    case 'external':
      return null
    case 'once':
      return trigger.at > after ? trigger.at : null
    case 'interval':
      return after + trigger.ms
    case 'cron': {
      const cron = new Cron(trigger.expr, { timezone: trigger.timezone })
      return cron.nextRun(new Date(after))?.getTime() ?? null
    }
  }
}

export function readManagedScheduleTx(tx: DbOrTx, run: { taskId: string; planRevision: number | null }) {
  const schedule = jobScheduleService.getByIdTx(tx, run.taskId)
  if (!schedule?.enabled || schedule.type !== 'agent.task' || schedule.trigger.kind === 'external') return null
  const plan = readPaPlan(schedule.metadata)
  return plan && plan.revision === run.planRevision && verifyPaPlanTx(tx, schedule, plan) ? plan : null
}

export function requireScheduledScopeTx(tx: DbOrTx, sessionId: string, runId: string): ManagedScheduleScope {
  if (!isPaSchedulingEnabled()) throw DataApiErrorFactory.notFound('Schedule run')
  const run = agentTaskRunService.getManagedRunTx(tx, runId)
  const plan = run && readManagedScheduleTx(tx, run)
  if (!run || !plan || run.handoffAt === null) throw DataApiErrorFactory.notFound('Scheduled run')
  const executing = run.status === 'queued' || run.status === 'running'
  if (executing) {
    if (
      plan.execution === 'remind' ||
      plan.targetSessionId !== sessionId ||
      run.targetSessionId !== sessionId ||
      run.agentId !== plan.targetAgentId
    )
      throw DataApiErrorFactory.notFound('Schedule executor')
  } else if (
    plan.awareness !== 'wake' ||
    plan.ownerSessionId !== sessionId ||
    run.finishedAt === null ||
    run.trigger === 'missed' ||
    run.operationKind === 'initialize'
  )
    throw DataApiErrorFactory.notFound('Schedule owner')

  // Keep a revision's authorized scope stable across runs. A new grant or execution profile invalidates the root.
  const scopeKey = createHash('sha256')
    .update(
      JSON.stringify([
        executing ? 'executor' : 'owner',
        sessionId,
        plan.originSessionId,
        plan.ownerSessionId,
        plan.targetAuthoritySessionId,
        plan.workspaceId,
        plan.targetWorkspaceId,
        plan.targetAgentId,
        plan.targetSessionId,
        plan.targetEnvironmentId,
        plan.targetCheckoutIdentity,
        plan.targetGrantId,
        plan.targetBranch,
        plan.targetWorkRef,
        plan.sources
      ])
    )
    .digest('base64url')
  return { taskId: run.taskId, planRevision: plan.revision, scopeKey }
}

export function readScheduledTurnTx(tx: DbOrTx, sessionId: string, inputId: string, assistantMessageId: string) {
  if (!isPaSchedulingEnabled()) return null
  const run = agentTaskRunService.getManagedTurnRunTx(tx, sessionId, assistantMessageId)
  if (!run || run.status !== 'running' || run.inputMessageId !== inputId) return null
  const plan = readManagedScheduleTx(tx, run)
  if (!plan || plan.targetSessionId !== sessionId) return null
  return { run, plan }
}

export function registerDuePaRun(schedule: JobScheduleSnapshot, now: number): string | null {
  if (!schedule.enabled || schedule.trigger.kind === 'external' || schedule.nextRun === null) return null
  const plan = readPaPlan(schedule.metadata)
  const scheduledForUtc = Date.parse(schedule.nextRun)
  if (!plan || !Number.isFinite(scheduledForUtc) || scheduledForUtc > now) return null
  const runId = application
    .get('DbService')
    .withWriteTx((tx) => registerRunTx(tx, schedule.id, plan.revision, { kind: 'schedule', scheduledForUtc }))
  if (runId) notifyPaPlanCards(schedule.id)
  return runId
}

/** Compose with plan creation for initialization or use a standalone write transaction for a fire. */
export function registerRunTx(tx: DbOrTx, planId: string, revision: number, fire: PlanFire): string | null {
  const now = Date.now()
  const natural = fire.kind === 'schedule'
  if (!natural && fire.operationId.length === 0) return null
  const scheduledAt = natural ? fire.scheduledForUtc : now
  const key = natural ? { revision, scheduledAt } : { operationId: fire.operationId }
  const replay = agentTaskRunService.findManagedRunTx(tx, planId, key)
  if (replay) {
    return natural || (replay.operationKind === fire.kind && replay.planRevision === revision) ? replay.id : null
  }

  const schedule = jobScheduleService.getByIdTx(tx, planId)
  if (!schedule?.enabled || schedule.type !== 'agent.task' || schedule.trigger.kind === 'external') return null
  const plan = readPaPlan(schedule.metadata)
  if (plan?.revision !== revision || !verifyPaPlanTx(tx, schedule, plan)) return null
  if (fire.kind === 'initialize' && !plan.observeOnCreate) return null
  if (natural && (schedule.nextRun === null || Date.parse(schedule.nextRun) !== scheduledAt || scheduledAt > now)) {
    return null
  }

  const agentId =
    plan.targetAgentId ?? personalAssistantService.getCoordinatorBindingTx(tx, plan.reportSessionId)?.agentId
  if (!agentId) return null

  const job = application.get('JobManager').enqueueTx(
    tx,
    'agent.task',
    { paPlanId: planId },
    {
      scheduleId: planId,
      // Only the local handoff is retryable. A session owns execution once the receipt commits.
      maxAttempts: 2,
      scheduledAt
    }
  )
  agentTaskRunService.recordManagedQueuedTx(
    tx,
    {
      jobId: job.id,
      taskId: planId,
      agentId,
      trigger: natural ? 'schedule' : 'manual',
      scheduledAt,
      createdAt: Date.parse(job.snapshot.createdAt)
    },
    {
      revision,
      targetSessionId: plan.targetSessionId ?? plan.reportSessionId,
      operation: natural ? undefined : { id: fire.operationId, kind: fire.kind },
      workRef: plan.targetWorkRef
    }
  )
  if (!natural) return job.id

  let nextRun = nextPaScheduleOccurrence(schedule.trigger, scheduledAt)
  if (schedule.trigger.kind === 'cron' && schedule.trigger.limit !== undefined) {
    const saved = schedule.metadata.paCronRemaining
    const remaining = typeof saved === 'number' ? saved : schedule.trigger.limit
    if (remaining <= 1) nextRun = null
    jobScheduleService.setMetadataTx(tx, planId, { ...schedule.metadata, paCronRemaining: Math.max(0, remaining - 1) })
  }
  if (!jobScheduleService.advanceFireCursorTx(tx, planId, scheduledAt, nextRun)) {
    throw new Error('Managed schedule cursor changed while registering its fire')
  }
  return job.id
}
