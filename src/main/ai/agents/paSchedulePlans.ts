import { createHash } from 'node:crypto'

import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'

import { application } from '@application'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import type { DbOrTx } from '@data/db/types'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { readProjectTx } from '@data/services/assistantProjects'
import { jobScheduleService as schedules } from '@data/services/JobScheduleService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { selectedProjectTx } from '@main/ai/agentSession/coordinatorProjects'
import { assertCoordinatorTurn, type TrustedTurn } from '@main/ai/agentSession/paAccess'
import { readPaPlanSourceTx, resolveMaterialSelections } from '@main/ai/messages/coordinatorAttachments'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { isActiveAgentTaskRunStatus } from '@shared/data/api/schemas/agentTaskRuns'
import type { JobScheduleSnapshot, TimeTrigger } from '@shared/data/api/schemas/jobs'
import {
  PA_PLAN_METADATA_KEY,
  type PaPlan,
  type PlanCardData,
  type PlanInput,
  PlanInputSchema,
  type PlanRunReceipt,
  readPaPlan
} from '@shared/data/api/schemas/paSchedules'

import { notifyPaPlanCards } from './paScheduleNotifications'
import { paScheduleSourceReferences } from './paScheduleObservation'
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

function readPaRunSummaryTx(tx: DbOrTx, id: string, revision: number) {
  const run = agentTaskRunTable
  const totals = tx
    .select({
      initialCheckFinishedAt: sql<
        number | null
      >`min(case when ${run.operationKind} = 'initialize' and ${run.status} = 'completed' then ${run.finishedAt} end)`,
      queuedCount: sql<number>`coalesce(sum(case when ${run.status} = 'queued' and ${run.planRevision} = ${revision} then 1 else 0 end), 0)`,
      runningCount: sql<number>`coalesce(sum(case when ${run.status} = 'running' then 1 else 0 end), 0)`,
      missedCount: sql<number>`coalesce(sum(case when ${run.status} = 'missed' then coalesce(${run.missedCount}, 1) else 0 end), 0)`
    })
    .from(run)
    .where(and(eq(run.taskId, id), isNotNull(run.planRevision)))
    .get()
  return totals ?? { initialCheckFinishedAt: null, queuedCount: 0, runningCount: 0, missedCount: 0 }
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

function readRecentPlanRunsTx(tx: DbOrTx, taskId: string): PlanRunReceipt[] {
  const run = agentTaskRunTable
  const rows = tx
    .select({
      id: run.id,
      status: run.status,
      reasonCode: run.reasonCode,
      workRef: run.workRef,
      report: run.report,
      localPublicationId: run.localPublicationId,
      requestedDelivery: run.requestedDelivery,
      summary: run.summary,
      scheduledAt: run.scheduledAt,
      finishedAt: run.finishedAt
    })
    .from(run)
    .where(
      and(
        eq(run.taskId, taskId),
        isNotNull(run.planRevision),
        or(isNull(run.operationKind), ne(run.operationKind, 'initialize')),
        or(isNull(run.report), ne(run.report, 'pending')),
        inArray(run.status, ['completed', 'failed', 'skipped', 'missed'])
      )
    )
    .orderBy(desc(sql`coalesce(${run.finishedAt}, ${run.scheduledAt})`), desc(run.id))
    .limit(5)
    .all()
  return rows.map((row): PlanRunReceipt => {
    let outcome: PlanRunReceipt['outcome']
    if (row.status === 'missed') {
      outcome = 'missed'
    } else if (row.reasonCode === 'quiet-hours-buffered') {
      outcome = 'quiet_hours'
    } else if (
      row.status === 'failed' ||
      row.reasonCode === 'condition-unavailable' ||
      row.reasonCode === 'delivery-unconfirmed'
    ) {
      outcome = 'failed'
    } else if (row.workRef) {
      outcome = 'dispatched_work'
    } else if (row.report === 'relayed' || row.localPublicationId !== null) {
      outcome = 'notified'
    } else {
      outcome = 'no_change'
    }
    const summary = row.summary?.trim().slice(0, 120) || undefined
    return {
      id: row.id,
      at: row.finishedAt ?? row.scheduledAt,
      outcome,
      ...(outcome === 'dispatched_work' && row.workRef && { workRef: row.workRef }),
      ...(summary && { summary })
    }
  })
}

export function toPlanCard(tx: DbOrTx, schedule: JobScheduleSnapshot, plan: PaPlan): PlanCardData {
  if (schedule.trigger.kind === 'external') return unavailable()
  const available = verifyPaPlanTx(tx, schedule, plan)
  const { initialCheckFinishedAt, ...counts } = readPaRunSummaryTx(tx, schedule.id, plan.revision)
  const recentRuns = readRecentPlanRunsTx(tx, schedule.id)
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
    ...(plan.notifyDuringQuietHours && { notifyDuringQuietHours: true }),
    target: available ? planTargetNameTx(tx, plan) : undefined,
    sources: available ? paScheduleSourceReferences(plan) : [],
    trigger: schedule.trigger,
    nextRun: schedule.nextRun,
    initialCheckFinishedAt: available && plan.observeOnCreate ? (initialCheckFinishedAt ?? undefined) : undefined,
    actions: paPlanActions(schedule, available),
    ...counts,
    ...(recentRuns.length > 0 && { recentRuns }),
    state: calendar === 'missed' ? 'missed' : paused ? 'paused' : available ? calendar : 'blocked',
    blocker: paused ? undefined : !available ? 'binding' : calendar === 'blocked' ? 'unavailable' : undefined
  }
}

function scheduleTrigger(input: PlanInput): TimeTrigger {
  return input.trigger.kind === 'cron' ? { ...input.trigger, timezone: input.timezone } : input.trigger
}

export function paPlanMetadata(
  schedule: JobScheduleSnapshot,
  plan: PaPlan,
  trigger: TimeTrigger,
  rearm: boolean
): Record<string, unknown> {
  const metadata: Record<string, unknown> = { ...schedule.metadata, [PA_PLAN_METADATA_KEY]: plan }
  if (!rearm) {
    // Preserve the original occurrence across edits to an exhausted one-time plan.
    if (trigger.kind === 'once' && schedule.nextRun === null) metadata.paOnceRevision ??= plan.revision - 1
    return metadata
  }
  const previous = schedule.trigger
  delete metadata.paOnceRevision
  delete metadata.paPauseWindow
  const remaining = metadata.paCronRemaining
  delete metadata.paCronRemaining
  if (
    previous.kind === 'cron' &&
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

export class InvalidPlanInputError extends Error {
  constructor(readonly fields: readonly PropertyKey[]) {
    super('Invalid plan input')
  }
}

export function savePaPlan(origin: TrustedTurn, request: PlanInput): PlanCardData {
  assertCoordinatorTurn(origin, { interactiveOnly: true })
  const parsed = PlanInputSchema.safeParse(request)
  if (!parsed.success) throw new InvalidPlanInputError(parsed.error.issues.map(({ path }) => path[0]))
  const input = parsed.data
  const attachments = resolveMaterialSelections(origin, input.attachments)
  const trigger = scheduleTrigger(input)
  const operationKey = hash([origin.sessionId, origin.sourceRef, input.item ?? 1])
  const scheduleName = 'pa-plan-' + operationKey
  const fingerprint = hash([
    input.owner,
    input.workspaceId,
    input.ownerWorkRef,
    input.ownerWorkRevision,
    input.execution,
    input.target,
    input.awareness,
    input.delivery,
    input.condition,
    input.instruction,
    attachments,
    input.timezone,
    input.onceDelaySeconds !== undefined ? { kind: 'once', delaySeconds: input.onceDelaySeconds } : trigger,
    input.observeOnCreate,
    input.hasDependencies,
    input.deadline,
    ...(input.notifyDuringQuietHours !== undefined ? [input.notifyDuringQuietHours] : [])
  ])
  const jobManager = application.get('JobManager')
  if (application.getExisting('AiStreamManager')?.isWriteQuiesced)
    throw DataApiErrorFactory.resourceLocked('Plan', scheduleName, 'paused write operations')
  const result = application.get('DbService').withWriteTx((tx) => {
    const selected = selectedProjectTx(tx, origin)
    const existing = schedules.getByTypeAndNameTx(tx, AGENT_TASK, scheduleName)
    const project = selected ?? (input.owner === 'project' ? input.workspaceId : undefined)
    // A named coordinator must already exist. Only the owner or implicit target can be provisioned.
    const fixedCoordinator = input.target?.kind === 'coordinator' && input.target.workspaceId !== undefined
    const notifyCoordinatorCreated =
      !existing &&
      project !== undefined &&
      input.workspaceId === project &&
      ((input.owner === 'project' && !fixedCoordinator) ||
        (input.execution === 'coordinate' && !input.target && readProjectTx(tx, project).scope.binding === 'unbound'))
        ? pa.ensureProjectCoordinatorTx(tx, project).notifyCreated
        : undefined
    const { ownerWorkRevision, ...owners } = resolveOwnersTx(tx, origin, input, selected)
    if (existing) {
      const prior = readPaPlan(existing.metadata)
      if (
        !prior ||
        prior.removed ||
        prior.owner !== input.owner ||
        prior.ownerWorkRef !== input.ownerWorkRef ||
        prior.ownerSessionId !== owners.ownerSessionId ||
        prior.workspaceId !== owners.workspaceId
      )
        unavailable()
      if (prior.intentDigest !== fingerprint) conflict()
      if (!verifyPaPlanTx(tx, existing, prior)) unavailable()
      return { card: toPlanCard(tx, existing, prior), created: false }
    }

    // A retry checks the original selection above. Only a new plan binds the current work revision.
    if (input.ownerWorkRevision !== undefined && input.ownerWorkRevision !== ownerWorkRevision) conflict()
    const sources = [...new Set(attachments ?? [])].map((ref) =>
      readPaPlanSourceTx(tx, origin.sessionId, origin.sourceRef, ref, owners.workspaceId)
    )
    const target = planTargetTx(tx, origin, input, owners)
    if (
      target?.targetSessionId &&
      input.execution === 'work' &&
      schedules.isPaTargetReservedTx(tx, target.targetSessionId)
    )
      conflict()

    const plan: PaPlan = {
      operationKey,
      intentDigest: fingerprint,
      originSessionId: origin.sessionId,
      originSourceRef: origin.sourceRef,
      targetAuthoritySessionId: origin.sessionId,
      revision: 1,
      ...owners,
      owner: input.owner,
      ownerWorkRef: input.ownerWorkRef,
      execution: input.execution,
      ...target,
      awareness: input.awareness,
      delivery: input.delivery,
      condition: input.condition,
      instruction: input.instruction,
      timezone: input.timezone,
      ...(input.onceDelaySeconds !== undefined && { onceDelaySeconds: input.onceDelaySeconds }),
      sources,
      observeOnCreate: input.observeOnCreate ?? false,
      hasDependencies: input.hasDependencies,
      deadline: input.deadline,
      ...(input.notifyDuringQuietHours !== undefined && { notifyDuringQuietHours: input.notifyDuringQuietHours })
    }
    assertPaPlanScopeTx(tx, plan)

    const { id } = jobManager.registerJobScheduleTx(tx, {
      type: AGENT_TASK,
      name: scheduleName,
      trigger,
      jobInputTemplate: { paPlanId: operationKey },
      metadata: { [PA_PLAN_METADATA_KEY]: plan },
      catchUpPolicy: { kind: 'skip-missed' }
    })
    const saved = jobManager.updateJobScheduleTx(tx, id, { jobInputTemplate: { paPlanId: id } })
    if (!saved) unavailable()
    rearmPaPlanTx(tx, saved, Date.now())
    if (plan.observeOnCreate) {
      if (!registerRunTx(tx, id, plan.revision, { kind: 'initialize', operationId: operationKey })) unavailable()
    }
    const schedule = schedules.getByIdTx(tx, id)
    if (!schedule) unavailable()
    return { card: toPlanCard(tx, schedule, plan), created: true, notifyCoordinatorCreated }
  })
  result.notifyCoordinatorCreated?.()
  if (result.created) {
    jobManager.syncJobScheduleTimerById(result.card.id)
    notifyPaPlanCards(result.card.id, 'membership')
  }
  return result.card
}
