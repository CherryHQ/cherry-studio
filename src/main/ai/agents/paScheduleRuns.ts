import { Cron } from 'croner'

import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import type { JobScheduleSnapshot, Trigger } from '@shared/data/api/schemas/jobs'
import { readPaPlan } from '@shared/data/api/schemas/paSchedules'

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

export function registerDuePaRun(schedule: JobScheduleSnapshot, now: number): string | null {
  if (!schedule.enabled || schedule.trigger.kind === 'external' || schedule.nextRun === null) return null
  const plan = readPaPlan(schedule.metadata)
  const scheduledForUtc = Date.parse(schedule.nextRun)
  if (!plan || !Number.isFinite(scheduledForUtc) || scheduledForUtc > now) return null
  return application
    .get('DbService')
    .withWriteTx((tx) => registerRunTx(tx, schedule.id, plan.revision, { kind: 'schedule', scheduledForUtc }))
}

/** Compose with plan creation for initialization or use a standalone write transaction for a fire. */
export function registerRunTx(tx: DbOrTx, planId: string, revision: number, fire: PlanFire): string | null {
  const now = Date.now()
  const natural = fire.kind === 'schedule'
  if (!natural && fire.operationId.length === 0) return null
  const scheduledAt = natural ? fire.scheduledForUtc : now
  const key = natural ? { revision, scheduledAt } : { operationId: fire.operationId }
  const replay = agentTaskRunService.findManagedRunIdTx(tx, planId, key)
  if (replay) return replay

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
