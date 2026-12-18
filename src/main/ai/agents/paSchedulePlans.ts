import { createHash } from 'node:crypto'

import { and, eq, isNotNull, sql } from 'drizzle-orm'

import { application } from '@application'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import type { DbOrTx } from '@data/db/types'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { readMaterialSourcePartsTx } from '@data/services/assistantMaterials'
import { readProjectTx } from '@data/services/assistantProjects'
import { jobScheduleService as schedules } from '@data/services/JobScheduleService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { isPaSchedulingEnabled } from '@main/ai/agents/paScheduleAvailability'
import { selectedProjectTx } from '@main/ai/agentSession/coordinatorProjects'
import { assertCoordinatorTurn, type TrustedTurn } from '@main/ai/agentSession/paAccess'
import { readPaPlanSourceTx } from '@main/ai/messages/coordinatorAttachments'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { isActiveAgentTaskRunStatus } from '@shared/data/api/schemas/agentTaskRuns'
import { type JobScheduleSnapshot, type TimeTrigger, triggersEqual } from '@shared/data/api/schemas/jobs'
import {
  PA_PLAN_METADATA_KEY,
  type PaPlan,
  type PlanCardData,
  type PlanInput,
  PlanInputSchema,
  readPaPlan
} from '@shared/data/api/schemas/paSchedules'

import { notifyPaPlanCards } from './paScheduleNotifications'
import { firstPaObservedAtTx } from './paScheduleObservation'
import {
  assertPaPlanScopeTx,
  planTargetTx,
  planTargetNameTx,
  resolveOwnersTx,
  verifyPaPlanTx
} from './paSchedulePolicy'
import { readPaPlanProjectSuspension } from './paScheduleRecovery'
import { nextPaScheduleOccurrence, registerRunTx } from './paScheduleRuns'

const AGENT_TASK = 'agent.task' as const

function conflict(): never {
  throw DataApiErrorFactory.conflict('Refresh the plan and retry the intended change.', 'Plan')
}

function unavailable(): never {
  throw DataApiErrorFactory.notFound('Plan scope or target')
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function readPaPlanCountsTx(tx: DbOrTx, id: string, revision: number) {
  const run = agentTaskRunTable
  const totals = tx
    .select({
      queuedCount: sql<number>`coalesce(sum(case when ${run.status} = 'queued' and ${run.planRevision} = ${revision} then 1 else 0 end), 0)`,
      runningCount: sql<number>`coalesce(sum(case when ${run.status} = 'running' then 1 else 0 end), 0)`,
      missedCount: sql<number>`coalesce(sum(case when ${run.status} = 'missed' then coalesce(${run.missedCount}, 1) else 0 end), 0)`
    })
    .from(run)
    .where(and(eq(run.taskId, id), isNotNull(run.planRevision)))
    .get()
  return totals ?? { queuedCount: 0, runningCount: 0, missedCount: 0 }
}

function calendarStateTx(tx: DbOrTx, schedule: JobScheduleSnapshot, revision: number): PlanCardData['state'] {
  const { trigger, metadata } = schedule
  if (schedule.nextRun !== null) return 'active'
  if (trigger.kind !== 'once') return trigger.kind === 'cron' && metadata.paCronRemaining === 0 ? 'completed' : 'active'

  // A timer can advance without registering a PA run. Only the natural occurrence consumes this once.
  const occurrenceRevision = metadata.paOnceRevision ?? revision
  if (
    typeof occurrenceRevision !== 'number' ||
    !Number.isSafeInteger(occurrenceRevision) ||
    occurrenceRevision < 1 ||
    occurrenceRevision > revision
  )
    return 'blocked'
  const occurrence = agentTaskRunService.findManagedRunTx(tx, schedule.id, {
    revision: occurrenceRevision,
    scheduledAt: trigger.at
  })
  if (!occurrence || (occurrence.trigger !== 'schedule' && occurrence.trigger !== 'missed')) return 'blocked'
  if (occurrence.status === 'missed') return 'missed'
  if (occurrence.trigger !== 'schedule') return 'blocked'
  if (isActiveAgentTaskRunStatus(occurrence.status)) return 'active'
  return occurrence.status === 'completed' ? 'completed' : 'blocked'
}

export function paPlanActions(schedule: JobScheduleSnapshot, available: boolean): PlanCardData['actions'] {
  if (!available) return schedule.enabled ? ['pause', 'remove'] : ['remove']
  return schedule.enabled ? ['edit', 'pause', 'run', 'remove'] : ['edit', 'resume', 'remove']
}

export function toPlanCard(tx: DbOrTx, schedule: JobScheduleSnapshot, plan: PaPlan): PlanCardData {
  if (schedule.trigger.kind === 'external') return unavailable()
  const available = verifyPaPlanTx(tx, schedule, plan)
  const firstObservedAt = available ? firstPaObservedAtTx(tx, schedule.id, plan) : undefined
  const { revision, owner, workspaceId, execution, timezone, awareness, delivery, condition, instruction } = plan
  const calendar = calendarStateTx(tx, schedule, revision)
  const paused = !schedule.enabled || Boolean(readPaPlanProjectSuspension(tx, plan))
  return {
    id: schedule.id,
    revision,
    owner,
    workspaceId,
    ...(workspaceId && { projectName: readProjectTx(tx, workspaceId).scope.name }),
    execution,
    timezone,
    awareness,
    delivery,
    condition,
    instruction,
    target: available ? planTargetNameTx(tx, plan) : undefined,
    sources: available ? plan.sources.map(({ ref, name }) => ({ ref, name })) : [],
    trigger: schedule.trigger,
    nextRun: schedule.nextRun,
    firstObservedAt,
    actions: paPlanActions(schedule, available),
    ...readPaPlanCountsTx(tx, schedule.id, revision),
    state: calendar === 'missed' ? 'missed' : paused ? 'paused' : available ? calendar : 'blocked',
    blocker: paused
      ? undefined
      : !available
        ? 'binding'
        : calendar === 'blocked'
          ? 'unavailable'
          : plan.observeOnCreate && firstObservedAt === undefined
            ? 'observation'
            : undefined
  }
}

function scheduleTrigger(input: PlanInput): TimeTrigger {
  return input.trigger.kind === 'cron' ? { ...input.trigger, timezone: input.timezone } : input.trigger
}

export function paPlanMetadata(
  schedule: JobScheduleSnapshot | null,
  plan: PaPlan,
  trigger: TimeTrigger,
  rearm: boolean
): Record<string, unknown> {
  const metadata: Record<string, unknown> = { ...schedule?.metadata, [PA_PLAN_METADATA_KEY]: plan }
  if (!rearm) {
    // Editing the time zone of an exhausted once changes the plan revision, not the occurrence.
    if (trigger.kind === 'once' && schedule?.nextRun === null) metadata.paOnceRevision ??= plan.revision - 1
    return metadata
  }
  const previous = schedule?.trigger
  delete metadata.paOnceRevision
  delete metadata.paPauseWindow
  const remaining = metadata.paCronRemaining
  delete metadata.paCronRemaining
  if (
    previous?.kind === 'cron' &&
    previous.limit !== undefined &&
    trigger.kind === 'cron' &&
    trigger.limit !== undefined &&
    typeof remaining === 'number'
  ) {
    const used = Math.max(0, previous.limit - remaining)
    metadata.paCronRemaining = Math.max(0, trigger.limit - used)
  }
  return metadata
}

export function rearmPaPlanTx(tx: DbOrTx, schedule: JobScheduleSnapshot, now: number): void {
  const { trigger, metadata } = schedule
  const exhausted = trigger.kind === 'cron' && metadata.paCronRemaining === 0
  const next = exhausted ? null : trigger.kind === 'once' ? trigger.at : nextPaScheduleOccurrence(trigger, now)
  schedules.setNextRunTx(tx, schedule.id, next)
}

export function savePaPlan(origin: TrustedTurn, request: PlanInput): PlanCardData {
  if (!isPaSchedulingEnabled()) unavailable()
  assertCoordinatorTurn(origin, { interactiveOnly: true })
  const input = PlanInputSchema.parse(request)
  const trigger = scheduleTrigger(input)
  const operationKey = hash([origin.sessionId, origin.sourceRef, input.item ?? 1])
  const scheduleName = 'pa-plan-' + operationKey
  const fingerprint = hash([
    input.owner,
    input.workspaceId,
    input.ownerWorkRef,
    input.execution,
    input.target,
    input.awareness,
    input.delivery,
    input.condition,
    input.instruction,
    input.attachments,
    input.timezone,
    trigger,
    input.observeOnCreate,
    input.hasDependencies,
    input.deadline
  ])
  const jobManager = application.get('JobManager')
  if (application.getExisting('AiStreamManager')?.isWriteQuiesced)
    throw DataApiErrorFactory.resourceLocked('Plan', input.id ?? scheduleName, 'paused write operations')
  const result = application.get('DbService').withWriteTx((tx) => {
    const selected = selectedProjectTx(tx, origin)
    const existing = input.id
      ? schedules.getByIdTx(tx, input.id)
      : schedules.getByTypeAndNameTx(tx, AGENT_TASK, scheduleName)
    const prior = existing?.type === AGENT_TASK ? readPaPlan(existing.metadata) : null

    if (existing && !prior) unavailable()
    if (input.id && !prior) unavailable()
    const notifyCoordinatorCreated =
      !existing &&
      selected !== undefined &&
      ((input.owner === 'project' &&
        input.workspaceId === selected &&
        !(input.target?.kind === 'coordinator' && input.target.workspaceId !== undefined)) ||
        (input.execution === 'coordinate' && !input.target && input.workspaceId === selected)) &&
      readProjectTx(tx, selected).scope.binding === 'unbound'
        ? pa.ensureProjectCoordinatorTx(tx, selected)
        : undefined
    const owners = resolveOwnersTx(tx, origin, input, selected)
    if (
      prior &&
      (prior.removed ||
        prior.owner !== input.owner ||
        prior.ownerWorkRef !== input.ownerWorkRef ||
        prior.ownerSessionId !== owners.ownerSessionId ||
        prior.workspaceId !== owners.workspaceId)
    )
      unavailable()
    if (!input.id && existing && prior) {
      if (prior.intentDigest !== fingerprint) conflict()
      if (!verifyPaPlanTx(tx, existing, prior)) unavailable()
      return { card: toPlanCard(tx, existing, prior), rearm: false, changed: false }
    }
    if (prior && prior.revision !== input.expectedRevision) conflict()
    if (prior && existing && !verifyPaPlanTx(tx, existing, prior)) unavailable()

    const sourceText = readMaterialSourcePartsTx(tx, origin)
    for (const text of [
      prior?.instruction === input.instruction ? undefined : input.instruction,
      prior?.condition === input.condition ? undefined : input.condition
    ]) {
      if (text && !sourceText.some((part) => part.type === 'text' && part.text.includes(text))) unavailable()
    }
    const sources =
      input.attachments === undefined && prior
        ? prior.sources
        : [...new Set(input.attachments)].map((ref) =>
            readPaPlanSourceTx(tx, origin.sessionId, origin.sourceRef, ref, owners.workspaceId)
          )
    const target = planTargetTx(tx, origin, input, owners)
    if (
      target?.targetSessionId &&
      input.execution === 'work' &&
      schedules.isPaTargetReservedTx(tx, target.targetSessionId, existing?.id)
    )
      conflict()

    const plan: PaPlan = {
      operationKey: prior?.operationKey ?? operationKey,
      intentDigest: prior?.intentDigest ?? fingerprint,
      originSessionId: prior?.originSessionId ?? origin.sessionId,
      originSourceRef: prior?.originSourceRef ?? origin.sourceRef,
      targetAuthoritySessionId: origin.sessionId,
      revision: (prior?.revision ?? 0) + 1,
      ...owners,
      owner: input.owner,
      ownerWorkRef: input.ownerWorkRef,
      execution: input.execution,
      ...target,
      ...(prior?.targetBranch &&
        prior.targetSessionId === target?.targetSessionId && { targetBranch: prior.targetBranch }),
      awareness: input.awareness,
      delivery: input.delivery,
      condition: input.condition,
      instruction: input.instruction,
      timezone: input.timezone,
      sources,
      observeOnCreate: input.observeOnCreate ?? false,
      hasDependencies: input.hasDependencies,
      deadline: input.deadline
    }
    assertPaPlanScopeTx(tx, plan)

    const rearm = !existing || !triggersEqual(existing.trigger, trigger)
    const metadata = paPlanMetadata(existing, plan, trigger, rearm)
    const id =
      existing?.id ??
      jobManager.registerJobScheduleTx(tx, {
        type: AGENT_TASK,
        name: scheduleName,
        trigger,
        jobInputTemplate: { paPlanId: operationKey },
        metadata,
        catchUpPolicy: { kind: 'skip-missed' }
      }).id
    const saved = jobManager.updateJobScheduleTx(tx, id, {
      ...(existing ? { metadata } : { jobInputTemplate: { paPlanId: id } }),
      ...(existing && rearm ? { trigger } : {})
    })
    if (!saved) unavailable()
    if (rearm) rearmPaPlanTx(tx, saved, Date.now())
    if (!prior && plan.observeOnCreate) {
      if (!registerRunTx(tx, id, plan.revision, { kind: 'initialize', operationId: operationKey })) unavailable()
    }
    const schedule = schedules.getByIdTx(tx, id)
    if (!schedule) unavailable()
    return { card: toPlanCard(tx, schedule, plan), rearm, changed: true, notifyCoordinatorCreated }
  })
  result.notifyCoordinatorCreated?.()
  if (result.rearm) jobManager.syncJobScheduleTimerById(result.card.id)
  if (result.changed) notifyPaPlanCards(result.card.id, input.id ? 'projection' : 'membership')
  return result.card
}
