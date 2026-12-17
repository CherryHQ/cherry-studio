import { and, eq, isNotNull, or, sql } from 'drizzle-orm'

import { application } from '@application'
import { agentSessionMessageTable as messageRows } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable as runs } from '@data/db/schemas/agentTaskRun'
import { jobScheduleTable as schedulesTable } from '@data/db/schemas/job'
import type { DbOrTx } from '@data/db/types'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { findProjectTx } from '@data/services/assistantProjects'
import { jobScheduleService as schedules } from '@data/services/JobScheduleService'
import { retireManagedScheduleContextsTx } from '@data/services/managedScheduleContext'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { isPaSchedulingEnabled } from '@main/ai/agents/paScheduleAvailability'
import { publishCoordinatorEvent } from '@main/ai/agentSession/coordinatorEvents'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { JobScheduleSnapshot, TimeTrigger } from '@shared/data/api/schemas/jobs'
import { PA_PLAN_METADATA_KEY, type PaPlan, readPaPlan } from '@shared/data/api/schemas/paSchedules'
import type { ProjectScope } from '@shared/data/api/schemas/personalAssistant'

import { notifyPaPlanCards } from './paScheduleNotifications'
import { verifyPaPlanTx } from './paSchedulePolicy'
import { nextPaScheduleOccurrence, registerRunTx } from './paScheduleRuns'

type ProjectState = ProjectScope['state']
type MissReason = 'project-paused' | 'project-archived' | 'plan-paused' | 'app-not-running' | 'authority-unavailable'

const MAX_CRON_OCCURRENCES_PER_PASS = 1024
const processStartedAt = Math.floor(Date.now() - process.uptime() * 1000)

function protectedSchedule(tx: DbOrTx, planId: string) {
  const schedule = schedules.getByIdTx(tx, planId)
  const plan = schedule && readPaPlan(schedule.metadata)
  return schedule?.type === 'agent.task' && plan && !plan.removed && schedule.trigger.kind !== 'external'
    ? { schedule, plan, trigger: schedule.trigger }
    : null
}

export function readPaPlanProjectSuspension(
  tx: DbOrTx,
  plan: PaPlan
): 'project-paused' | 'project-archived' | undefined {
  for (const workspaceId of new Set([plan.workspaceId, plan.targetWorkspaceId])) {
    if (!workspaceId) continue
    const state = findProjectTx(tx, workspaceId)?.state
    if (state === 'archived') return 'project-archived'
    if (state === 'paused') return 'project-paused'
  }
  return undefined
}

function elapsedOccurrences(trigger: TimeTrigger, first: number, until: number) {
  if (first >= until) return { count: 0, next: first }
  if (trigger.kind === 'once') return { count: 1, next: null }
  if (trigger.kind === 'interval') {
    const count = Math.ceil((until - first) / trigger.ms)
    return { count, next: first + count * trigger.ms }
  }
  let count = 0
  let next: number | null = first
  while (next !== null && next < until && count < MAX_CRON_OCCURRENCES_PER_PASS) {
    count++
    next = nextPaScheduleOccurrence(trigger, next)
  }
  return { count, next }
}

/** Atomically move past elapsed calendar occurrences without creating a Job. */
function recordMissesTx(
  tx: DbOrTx,
  row: NonNullable<ReturnType<typeof protectedSchedule>>,
  until: number,
  reason: MissReason
): boolean {
  const { schedule, trigger, plan } = row
  if (schedule.nextRun === null) return false
  const start = Date.parse(schedule.nextRun)
  if (!Number.isFinite(start)) return false
  const agentId = plan.targetAgentId ?? pa.getCoordinatorBindingTx(tx, plan.reportSessionId)?.agentId
  if (!agentId) return false
  const { count, next } = elapsedOccurrences(trigger, start, until)
  if (count === 0) return false
  tx.insert(runs)
    .values({
      taskId: schedule.id,
      agentId,
      trigger: 'missed',
      status: 'missed',
      planRevision: plan.revision,
      scheduledAt: start,
      missedCount: count,
      reasonCode: reason,
      finishedAt: until
    })
    .onConflictDoNothing()
    .run()

  schedules.setNextRunTx(tx, schedule.id, next)
  if (trigger.kind === 'once') schedules.setMetadataTx(tx, schedule.id, { ...schedule.metadata, paMissedOnceAt: start })
  return true
}

function finishPauseWindowTx(
  tx: DbOrTx,
  row: NonNullable<ReturnType<typeof protectedSchedule>>,
  until: number,
  reason: MissReason
): boolean {
  const changed = recordMissesTx(tx, row, until, reason)
  const saved = schedules.getByIdTx(tx, row.schedule.id)
  if (!saved) return changed
  const metadata = { ...saved.metadata }
  if (saved.nextRun !== null && Date.parse(saved.nextRun) < until) metadata.paPauseWindow = { until, reason }
  else delete metadata.paPauseWindow
  if (metadata.paPauseWindow || saved.metadata.paPauseWindow) schedules.setMetadataTx(tx, saved.id, metadata)
  return changed
}

/** Used by JobManager before arming or doing generic overdue recovery. */
export function recoverPaSchedule(schedule: JobScheduleSnapshot, now: number): boolean {
  const result = application.get('DbService').withWriteTx((tx) => {
    const row = protectedSchedule(tx, schedule.id)
    if (!row?.schedule.enabled) return { allowed: false, changed: false }
    const cancelled = tx
      .update(runs)
      .set({ status: 'cancelled', reasonCode: 'plan-revised', finishedAt: now })
      .where(
        and(
          eq(runs.taskId, row.schedule.id),
          eq(runs.status, 'queued'),
          sql`${runs.planRevision} <> ${row.plan.revision}`
        )
      )
      .run()
    let changed = cancelled.changes > 0
    const pending = row.schedule.metadata.paPauseWindow
    if (
      pending &&
      typeof pending === 'object' &&
      'until' in pending &&
      typeof pending.until === 'number' &&
      'reason' in pending &&
      (pending.reason === 'plan-paused' || pending.reason === 'project-paused' || pending.reason === 'project-archived')
    ) {
      changed = finishPauseWindowTx(tx, row, pending.until, pending.reason) || changed
      const saved = protectedSchedule(tx, schedule.id)
      if (!saved || saved.schedule.metadata.paPauseWindow) return { allowed: false, changed }
    }
    const current = protectedSchedule(tx, schedule.id)
    if (!current) return { allowed: false, changed }
    const state = readPaPlanProjectSuspension(tx, current.plan)
    const allowed = !state && verifyPaPlanTx(tx, current.schedule, current.plan)
    const missed = recordMissesTx(tx, current, now, state ?? (allowed ? 'app-not-running' : 'authority-unavailable'))
    return { allowed, changed: changed || missed }
  })
  if (result.changed) notifyPaPlanCards(schedule.id)
  return result.allowed
}

export function accountBlockedPaFire(schedule: JobScheduleSnapshot, now: number): void {
  const changed = application.get('DbService').withWriteTx((tx) => {
    const row = protectedSchedule(tx, schedule.id)
    if (!row?.schedule.enabled || verifyPaPlanTx(tx, row.schedule, row.plan)) return false
    return recordMissesTx(tx, row, now + 1, readPaPlanProjectSuspension(tx, row.plan) ?? 'authority-unavailable')
  })
  if (changed) notifyPaPlanCards(schedule.id)
}

function relatedPlanIdsTx(tx: DbOrTx, workspaceId: string): string[] {
  return tx
    .select({ id: schedulesTable.id })
    .from(schedulesTable)
    .where(
      and(
        eq(schedulesTable.type, 'agent.task'),
        or(
          sql`json_extract(${schedulesTable.metadata}, '$.paPlan.workspaceId') = ${workspaceId}`,
          sql`json_extract(${schedulesTable.metadata}, '$.paPlan.targetWorkspaceId') = ${workspaceId}`
        )
      )
    )
    .all()
    .map(({ id }) => id)
}

/** Apply state in the project writer's transaction, without adopting another owner's enabled flag. */
export function updateProjectPlanTimersTx(
  tx: DbOrTx,
  workspaceId: string,
  previous: ProjectState,
  next: ProjectState,
  now: number
): string[] {
  if (!isPaSchedulingEnabled() || previous === next) return []
  const ids = relatedPlanIdsTx(tx, workspaceId)
  if (previous !== 'active') {
    for (const id of ids) {
      const row = protectedSchedule(tx, id)
      if (row?.schedule.enabled)
        finishPauseWindowTx(tx, row, now, previous === 'paused' ? 'project-paused' : 'project-archived')
    }
  }
  return ids
}

/** Existing owner loops recover native receipts, dispatch and publication from their durable records. */
export function recoverPlan(planId: string, now: number, rearm = false): void {
  const db = application.get('DbService').getDb()
  const row = protectedSchedule(db, planId)
  if (!row) return
  const jobManager = application.get('JobManager')
  const armed = jobManager.isOwnedScheduleArmed(planId)
  const shouldSync = rearm || !armed
  const ready = shouldSync
    ? recoverPaSchedule(row.schedule, now)
    : row.schedule.enabled && verifyPaPlanTx(db, row.schedule, row.plan)
  if (shouldSync) jobManager.syncJobScheduleTimerById(planId)
  if (!ready) return
  for (const sessionId of new Set([row.plan.targetSessionId, row.plan.reportSessionId])) {
    if (sessionId) publishCoordinatorEvent({ kind: 'schedule', sessionId, ref: planId })
  }
}

export function syncRecoveredProjectPlans(ids: readonly string[]): void {
  const now = Date.now()
  for (const id of ids) recoverPlan(id, now, true)
}

export function recoverPaPlans(now = Date.now()): void {
  const db = application.get('DbService').getDb()
  const ids = db
    .select({ id: schedulesTable.id })
    .from(schedulesTable)
    .where(
      and(
        eq(schedulesTable.type, 'agent.task'),
        sql`json_type(${schedulesTable.metadata}, ${'$.' + PA_PLAN_METADATA_KEY}) IS NOT NULL`
      )
    )
    .all()
  for (const { id } of ids) recoverPlan(id, now)
}

type RecoveredScheduleInput = {
  sessionId: string
  runId: string
  inputMessageId: string
  assistantMessageId: string
  wake?: boolean
}

function replayStateTx(tx: DbOrTx, input: RecoveredScheduleInput) {
  const run = agentTaskRunService.getManagedRunTx(tx, input.runId)
  if (
    !run ||
    (input.wake
      ? run.ownerAwarenessInputId !== input.inputMessageId
      : run.status !== 'running' ||
        run.targetSessionId !== input.sessionId ||
        run.inputMessageId !== input.inputMessageId ||
        run.assistantMessageId !== input.assistantMessageId)
  )
    return 'gone'
  const row = protectedSchedule(tx, run.taskId)
  if (!row || row.plan.revision !== run.planRevision) return 'retired'
  if (!row.schedule.enabled || readPaPlanProjectSuspension(tx, row.plan)) return 'paused'
  if (!verifyPaPlanTx(tx, row.schedule, row.plan)) return 'retired'
  return 'ready'
}

/** Release the session queue while paused. A superseded input can settle but must never run again. */
export async function holdOrRetireScheduleInput(input: RecoveredScheduleInput): Promise<boolean> {
  const db = application.get('DbService')
  const runtime = application.get('AgentSessionRuntimeService')
  const { sessionId, inputMessageId, assistantMessageId, runId } = input
  const state = replayStateTx(db.getDb(), input)
  if (state === 'ready') return false
  if (state === 'gone') return true
  const bound = messages.inputBinding(sessionId, inputMessageId)
  if (bound && agentTaskRunService.getManagedRunTx(db.getDb(), runId)?.reasonCode !== 'awaiting-work')
    await runtime.recoverPendingReplies({ sessionId, runId: assistantMessageId })
  if (
    state === 'paused' ||
    runtime.isSessionBusy(sessionId) ||
    runtime.isDeliverySettlementPending(sessionId, assistantMessageId)
  )
    return true
  const planId = db.withWriteTx((tx) => {
    if (replayStateTx(tx, input) !== 'retired') return
    const closed = tx
      .update(messageRows)
      .set({ status: 'paused', updatedAt: Date.now() })
      .where(
        and(
          eq(messageRows.sessionId, sessionId),
          eq(messageRows.id, assistantMessageId),
          eq(messageRows.parentId, inputMessageId),
          eq(messageRows.role, 'assistant'),
          eq(messageRows.status, 'pending'),
          sql`${messageRows.data} ->> '$.managedScheduleRunId' = ${runId}`
        )
      )
      .run()
    const run = agentTaskRunService.getManagedRunTx(tx, runId)!
    if (input.wake || (!closed.changes && run.reasonCode !== 'awaiting-work')) return
    const unknown = Boolean(bound || run.executionStartedAt !== null)
    const settled = agentTaskRunService.finishManagedRunTx(
      tx,
      run,
      unknown ? 'interrupted' : 'cancelled',
      unknown ? 'native-outcome-unknown' : 'authorization-retired'
    )
    return settled ? run.taskId : undefined
  })
  if (planId) notifyPaPlanCards(planId)
  return true
}

/** A registered once that never transferred ownership before process exit cannot start on restart. */
export function expireUnacceptedOnceTx(
  tx: DbOrTx,
  run: {
    id: string
    taskId: string
    status: string
    operationId: string | null
    scheduledAt: number
    handoffAt: number | null
  },
  bootAt = processStartedAt
): boolean {
  if (run.status !== 'queued' || run.operationId || run.handoffAt !== null || run.scheduledAt >= bootAt) return false
  const row = protectedSchedule(tx, run.taskId)
  if (row?.trigger.kind !== 'once') return false
  const missed =
    tx
      .update(runs)
      .set({
        status: 'missed',
        reasonCode: 'expired-before-handoff',
        missedCount: 1,
        finishedAt: Date.now()
      })
      .where(and(eq(runs.id, run.id), eq(runs.status, 'queued'), isNotNull(runs.planRevision)))
      .run().changes === 1
  if (missed && row.trigger.at === run.scheduledAt)
    schedules.setMetadataTx(tx, row.schedule.id, { ...row.schedule.metadata, paMissedOnceAt: run.scheduledAt })
  return missed
}

type PlanOperation = 'pause' | 'resume' | 'remove' | 'run'

/** Call only after the window or real coordinator origin has been independently authorized. */
export function changePaScheduleTx(
  tx: DbOrTx,
  input: { id: string; expectedRevision: number; action: PlanOperation; operationId?: string },
  authorized: (plan: PaPlan) => boolean,
  now: number
): void {
  if (!isPaSchedulingEnabled()) throw DataApiErrorFactory.notFound('Plan', input.id)
  const row = protectedSchedule(tx, input.id)
  if (!row || !authorized(row.plan)) throw DataApiErrorFactory.notFound('Plan', input.id)
  const { schedule, plan } = row
  if (plan.revision !== input.expectedRevision)
    throw DataApiErrorFactory.conflict('Refresh the plan and retry the intended change.', 'Plan')
  if (input.action === 'remove') {
    for (const id of new Set([plan.targetSessionId, plan.ownerSessionId])) {
      if (id) retireManagedScheduleContextsTx(tx, id, schedule.id)
    }
    schedules.updateTx(tx, schedule.id, {
      enabled: false,
      metadata: { ...schedule.metadata, [PA_PLAN_METADATA_KEY]: { ...plan, removed: true } }
    })
    tx.update(runs)
      .set({ status: 'cancelled', reasonCode: 'plan-removed', finishedAt: now })
      .where(and(eq(runs.taskId, schedule.id), eq(runs.status, 'queued'), isNotNull(runs.planRevision)))
      .run()
    return
  }
  if (input.action === 'pause') {
    if (!schedule.enabled) return
    schedules.setEnabledTx(tx, schedule.id, false)
    schedules.setNextRunTx(tx, schedule.id, schedule.nextRun === null ? null : Date.parse(schedule.nextRun))
    return
  }
  if (!verifyPaPlanTx(tx, schedule, plan)) throw DataApiErrorFactory.notFound('Plan authorization')
  if (input.action === 'resume') {
    if (schedule.enabled) return
    finishPauseWindowTx(tx, row, now, 'plan-paused')
    const metadata = { ...schedules.getByIdTx(tx, schedule.id)?.metadata }
    if (metadata.circuitBreakerPaused === true) {
      delete metadata.paExecutionFailures
      metadata.circuitBreakerPaused = false
      schedules.setMetadataTx(tx, schedule.id, metadata)
    }
    schedules.setEnabledTx(tx, schedule.id, true)
    return
  }
  if (
    !input.operationId ||
    !registerRunTx(tx, schedule.id, plan.revision, { kind: 'manual', operationId: input.operationId })
  )
    throw DataApiErrorFactory.resourceLocked('Plan', schedule.id, 'plan unavailable')
}

/** Shared command boundary after the window or a real coordinator origin is authorized. */
export function changePaSchedule(
  input: Parameters<typeof changePaScheduleTx>[1],
  authorized: (plan: PaPlan) => boolean
): void {
  const now = Date.now()
  application.get('DbService').withWriteTx((tx) => changePaScheduleTx(tx, input, authorized, now))
  if (input.action === 'resume') recoverPlan(input.id, now, true)
  else if (input.action !== 'run') application.get('JobManager').syncJobScheduleTimerById(input.id)
}
