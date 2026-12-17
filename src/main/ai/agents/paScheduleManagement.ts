import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { findProjectTx } from '@data/services/assistantProjects'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { isPaSchedulingEnabled } from '@main/ai/agents/paScheduleAvailability'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { type JobScheduleSnapshot, triggersEqual } from '@shared/data/api/schemas/jobs'
import {
  PA_PLAN_METADATA_KEY,
  type PaPlan,
  type PlanCardData,
  type PlanChangeInput,
  readPaPlan
} from '@shared/data/api/schemas/paSchedules'

import { notifyPaPlanCards } from './paScheduleNotifications'
import { paPlanActions, toPlanCard } from './paSchedulePlans'
import { verifyPaPlanTx } from './paSchedulePolicy'
import { changePaScheduleTx, recoverPlan } from './paScheduleRecovery'
import { nextPaScheduleOccurrence } from './paScheduleRuns'

function scopeAllowsPlanTx(tx: DbOrTx, plan: PaPlan, requestedWorkspaceId?: string): boolean {
  const global = pa.getGlobalBindingTx(tx)
  return Boolean(
    global &&
    plan.originSessionId === global.mainSessionId &&
    (requestedWorkspaceId === undefined || requestedWorkspaceId === plan.workspaceId) &&
    (plan.workspaceId === undefined || findProjectTx(tx, plan.workspaceId))
  )
}

export function listPaPlansTx(tx: DbOrTx, workspaceId?: string): PlanCardData[] {
  if (!isPaSchedulingEnabled()) return []
  if (workspaceId !== undefined && !findProjectTx(tx, workspaceId))
    throw DataApiErrorFactory.notFound('Project', workspaceId)
  return jobScheduleService.listAllTx(tx, { type: 'agent.task' }).flatMap((schedule) => {
    const plan = readPaPlan(schedule.metadata)
    return plan && !plan.removed && schedule.trigger.kind !== 'external' && scopeAllowsPlanTx(tx, plan, workspaceId)
      ? [toPlanCard(tx, schedule, plan)]
      : []
  })
}

export function listPaPlans(workspaceId?: string): PlanCardData[] {
  if (!isPaSchedulingEnabled()) return []
  return listPaPlansTx(application.get('DbService').getDb(), workspaceId)
}

function stale(): never {
  throw DataApiErrorFactory.conflict('Refresh the plan and retry the intended change.', 'Plan')
}

function editPlanTx(
  tx: DbOrTx,
  schedule: JobScheduleSnapshot,
  plan: PaPlan,
  patch: Extract<PlanChangeInput, { action: 'edit' }>['patch'],
  now: number
): { changed: boolean; rearm: boolean } {
  if (schedule.trigger.kind === 'external') throw DataApiErrorFactory.notFound('Plan', schedule.id)
  const requested = patch.trigger ?? schedule.trigger
  const timezone =
    patch.timezone ?? (patch.trigger?.kind === 'cron' ? patch.trigger.timezone : undefined) ?? plan.timezone
  const trigger = requested.kind === 'cron' ? { ...requested, timezone } : requested
  const rearm = !triggersEqual(schedule.trigger, trigger)
  if (!rearm && timezone === plan.timezone) return { changed: false, rearm: false }
  const current = { ...plan, timezone, revision: plan.revision + 1 }
  const metadata: Record<string, unknown> = { ...schedule.metadata, [PA_PLAN_METADATA_KEY]: current }
  if (rearm) {
    delete metadata.paCronRemaining
    delete metadata.paMissedOnceAt
    delete metadata.paPauseWindow
  }
  delete metadata.paExecutionFailures
  const saved = application.get('JobManager').updateJobScheduleTx(tx, schedule.id, {
    metadata,
    ...(rearm && { trigger })
  })
  if (!saved) throw DataApiErrorFactory.notFound('Plan', schedule.id)
  if (rearm)
    jobScheduleService.setNextRunTx(
      tx,
      schedule.id,
      trigger.kind === 'once' ? trigger.at : nextPaScheduleOccurrence(trigger, now)
    )
  return { changed: true, rearm }
}

/** The transport proves the caller. Main independently checks the plan and permitted action inside its write. */
export function applyPaPlanChange(
  input: PlanChangeInput,
  authorize: (tx: DbOrTx, plan: PaPlan) => boolean
): PlanCardData | null {
  if (!isPaSchedulingEnabled()) throw DataApiErrorFactory.notFound('Personal Assistant schedules')
  const db = application.get('DbService')
  const now = Date.now()
  const result = db.withWriteTx((tx) => {
    const schedule = jobScheduleService.getByIdTx(tx, input.id)
    const plan = schedule?.type === 'agent.task' && readPaPlan(schedule.metadata)
    if (
      !schedule ||
      !plan ||
      schedule.trigger.kind === 'external' ||
      !scopeAllowsPlanTx(tx, plan) ||
      !authorize(tx, plan)
    )
      throw DataApiErrorFactory.notFound('Plan', input.id)

    if (input.action === 'run') {
      const id = agentTaskRunService.findManagedRunIdTx(tx, input.id, { operationId: input.operationId })
      if (id) {
        const receipt = agentTaskRunService.getManagedRunTx(tx, id)
        if (receipt?.operationKind !== 'manual' || receipt.planRevision !== input.expectedRevision) stale()
        return { changed: false, rearm: false }
      }
    }
    if (plan.removed) throw DataApiErrorFactory.notFound('Plan', input.id)
    if (plan.revision !== input.expectedRevision) stale()
    if (application.getExisting('AiStreamManager')?.isWriteQuiesced)
      throw DataApiErrorFactory.resourceLocked('Plan', input.id, 'paused write operations')
    const actions = paPlanActions(schedule, verifyPaPlanTx(tx, schedule, plan))
    if (!actions.includes(input.action))
      throw DataApiErrorFactory.resourceLocked('Plan', input.id, 'action unavailable')
    if (input.action === 'edit') return editPlanTx(tx, schedule, plan, input.patch, now)
    changePaScheduleTx(tx, input, () => true, now)
    return { changed: true, rearm: input.action !== 'run' }
  })
  if (result.rearm) {
    if (input.action === 'resume') recoverPlan(input.id, now, true)
    else application.get('JobManager').syncJobScheduleTimerById(input.id)
  }
  if (result.changed) notifyPaPlanCards(input.id, input.action === 'remove' ? 'membership' : 'projection')
  const tx = db.getDb()
  const saved = jobScheduleService.getByIdTx(tx, input.id)
  const plan = saved && readPaPlan(saved.metadata)
  return saved && plan && !plan.removed ? toPlanCard(tx, saved, plan) : null
}
