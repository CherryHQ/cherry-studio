import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import { application } from '@application'
import { agentTable as agents } from '@data/db/schemas/agent'
import { agentSessionTable as sessions } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable as runs, type AgentTaskRunRow } from '@data/db/schemas/agentTaskRun'
import { jobScheduleTable as schedules } from '@data/db/schemas/job'
import type { DbOrTx } from '@data/db/types'
import { getAgentSessionHead, readAgentSessionAncestry } from '@data/services/agentSessionMessageTree'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { assistantWorkService as works } from '@data/services/AssistantWorkService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { type PaPlan, readPaPlan } from '@shared/data/api/schemas/paSchedules'

import { publishCoordinatorEvent } from '../agentSession/coordinatorEvents'
import { pendingScheduleAwareness, type ScheduleRunStatus } from './paScheduleAwarenessPolicy'
import { scopeAllowsPlanTx, verifyPaPlanTx } from './paSchedulePolicy'
import { readManagedScheduleTx } from './paScheduleRuns'

const replies = alias(messages, 'pa_awareness_reply')
const MAX_STATUS_FACTS = 12

type OwnerInput = { sessionId: string; inputId: string; turnRef?: string; interactive: boolean }
type RunFilter = { plan_id?: string; run_id?: string }
type OwnerReply = { inputMessageId: string; assistantMessageId: string }

function unavailable(): never {
  throw DataApiErrorFactory.notFound('Scheduled run status')
}

function ownerAgentTx(tx: DbOrTx, sessionId: string) {
  return tx
    .select({ agentId: agents.id })
    .from(sessions)
    .innerJoin(agents, eq(agents.id, sessions.agentId))
    .where(
      and(
        eq(sessions.id, sessionId),
        isNull(sessions.deletedAt),
        isNull(agents.deletedAt),
        eq(agents.type, 'pi-durable')
      )
    )
    .get()?.agentId
}

function readOwnerPlanTx(tx: DbOrTx, run: AgentTaskRunRow) {
  const schedule = jobScheduleService.getByIdTx(tx, run.taskId)
  if (!schedule || schedule.trigger.kind === 'external') return null
  const plan = readPaPlan(schedule.metadata)
  return plan && plan.revision === run.planRevision && verifyPaPlanTx(tx, schedule, plan) ? plan : null
}

function awarenessSessionId(plan: PaPlan) {
  return plan.owner === 'work' ? plan.reportSessionId : plan.ownerSessionId
}

function isOwnerBranchTx(tx: DbOrTx, plan: PaPlan, head: string) {
  if (!plan.ownerWorkRef) return true
  const work = works.currentTx(tx, plan.ownerWorkRef)
  return Boolean(
    work &&
    work.sessionId === plan.ownerSessionId &&
    readAgentSessionAncestry(tx, plan.ownerSessionId, head).some(({ id }) => id === work.deliveryId)
  )
}

function coordinatorScopeTx(tx: DbOrTx, input: OwnerInput, claiming: boolean) {
  const binding = pa.getCoordinatorBindingTx(tx, input.sessionId)
  if (!binding) return
  const row = tx
    .select({ data: messages.data, replyId: messages.replyId })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, input.sessionId),
        eq(messages.id, input.inputId),
        eq(messages.role, 'user'),
        eq(messages.status, 'success'),
        sql`${messages.data} ->> '$.paScheduleWake' IS NULL`
      )
    )
    .get()
  if (
    !row?.replyId ||
    (claiming && row.data.paReminder !== undefined) ||
    (input.turnRef && row.replyId !== input.turnRef) ||
    row.data.wakeupKind ||
    row.data.locallyHandled ||
    row.data.stagedFollowup
  )
    return
  if (!input.interactive) {
    if (!binding.workspaceId || !pa.projectTurnTx(tx, input.sessionId, input.inputId, row.replyId)) return
  } else {
    const active = application.getExisting('AgentSessionRuntimeService')?.inspect(input.sessionId)
    if (active?.status !== 'active' || active.assistantMessageId !== row.replyId) return
    if (binding.workspaceId) {
      if (!pa.isProjectUserInputTx(tx, binding, input.inputId)) return
    } else if (!pa.isCoordinatorUserInput(input.sessionId, input.inputId, tx)) return
  }
  return { global: !binding.workspaceId, workspaceId: binding.workspaceId ?? row.data.paInput?.project?.workspaceId }
}

// Lookup follows management scope for the global coordinator. Automatic facts stay with one recipient.
function ownerRunsTx(tx: DbOrTx, input: OwnerInput, filter?: RunFilter): AgentTaskRunRow[] {
  const pending = filter === undefined
  const scope = coordinatorScopeTx(tx, input, pending)
  if (!scope) return []
  const recipientOnly = pending || !scope.global
  const session = recipientOnly
    ? sql`CASE ${schedules.metadata} ->> '$.paPlan.owner'
        WHEN 'work' THEN ${schedules.metadata} ->> '$.paPlan.reportSessionId'
        ELSE ${schedules.metadata} ->> '$.paPlan.ownerSessionId' END`
    : sql`${schedules.metadata} ->> '$.paPlan.originSessionId'`
  const candidates = tx
    .select({ run: runs })
    .from(runs)
    .innerJoin(schedules, eq(schedules.id, runs.taskId))
    .where(
      and(
        isNotNull(runs.planRevision),
        sql`${runs.operationKind} IS NOT 'initialize'`,
        filter?.plan_id !== undefined ? eq(runs.taskId, filter.plan_id) : undefined,
        filter?.run_id !== undefined ? eq(runs.id, filter.run_id) : undefined,
        pending ? isNull(runs.ownerAwarenessInputId) : undefined,
        pending ? isNotNull(runs.finishedAt) : undefined,
        pending ? sql`${schedules.metadata} ->> '$.paPlan.awareness' IN ('next_turn', 'wake')` : undefined,
        sql`${session} = ${input.sessionId}`,
        recipientOnly || scope.workspaceId !== undefined
          ? sql`${schedules.metadata} ->> '$.paPlan.workspaceId' IS ${scope.workspaceId ?? null}`
          : undefined,
        sql`${schedules.metadata} ->> '$.paPlan.revision' = ${runs.planRevision}`
      )
    )
    .orderBy(...(pending ? [asc(runs.finishedAt), asc(runs.id)] : [desc(runs.scheduledAt), desc(runs.id)]))
    .limit(MAX_STATUS_FACTS)
    .offset(sql.placeholder('offset'))
    .prepare()

  // All matching runs share the current revision. Recheck each plan once per call.
  const plans = new Map<string, PaPlan | null>()
  const authorized: AgentTaskRunRow[] = []
  for (let offset = 0; ; offset += MAX_STATUS_FACTS) {
    const page = candidates.all({ offset })
    for (const { run } of page) {
      let plan = plans.get(run.taskId)
      if (plan === undefined) {
        plan = pending ? readManagedScheduleTx(tx, run) : readOwnerPlanTx(tx, run)
        if (plan && scope.global && !scopeAllowsPlanTx(tx, plan, scope.workspaceId)) plan = null
        if (
          plan &&
          recipientOnly &&
          (awarenessSessionId(plan) !== input.sessionId || plan.workspaceId !== scope.workspaceId)
        )
          plan = null
        plans.set(run.taskId, plan)
      }
      if (!plan || (pending && !pendingPolicyTx(tx, run, plan))) continue
      authorized.push(run)
      if (authorized.length === MAX_STATUS_FACTS) return authorized
    }
    if (page.length < MAX_STATUS_FACTS) return authorized
  }
}

function ownerAlreadyAcceptedTx(tx: DbOrTx, run: AgentTaskRunRow, owner: string) {
  if (run.targetSessionId !== owner || !run.inputMessageId || !run.assistantMessageId) return false
  return Boolean(
    tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, owner),
          eq(messages.id, run.inputMessageId),
          eq(messages.replyId, run.assistantMessageId),
          eq(messages.role, 'user'),
          isNotNull(messages.inputContextId),
          sql`(${messages.nativeInputId} IS NOT NULL OR ${messages.data} ->> '$.nativePlaced' = 1 OR ${run.resultRef} = ${run.assistantMessageId})`
        )
      )
      .get()
  )
}

function pendingPolicyTx(tx: DbOrTx, run: AgentTaskRunRow, plan: PaPlan) {
  if (
    run.handoffAt === null ||
    run.trigger === 'missed' ||
    (plan.execution !== 'remind' && run.executionStartedAt === null)
  )
    return
  return pendingScheduleAwareness(run, plan.awareness, ownerAlreadyAcceptedTx(tx, run, awarenessSessionId(plan)))
}

function statusFact(run: AgentTaskRunRow): ScheduleRunStatus {
  if (run.planRevision === null) unavailable()
  return {
    plan_id: run.taskId,
    run_id: run.id,
    plan_revision: run.planRevision,
    scheduled_at: run.scheduledAt,
    status: run.status,
    report: run.report,
    reason_code: run.reasonCode
  }
}

/** Scope comes from the live root input; the reader never grants plan management. */
export function listOwnerScheduleRunStatus(input: OwnerInput, filter: RunFilter = {}): ScheduleRunStatus[] {
  const tx = application.get('DbService').getDb()
  return ownerRunsTx(tx, input, filter).map(statusFact)
}

/** A wake rechecks the queue immediately. Status alone joins the next authorized input, never a synthetic turn. */
export function claimNextTurnScheduleAwareness(input: OwnerInput) {
  const db = application.get('DbService')
  db.withWriteTx((tx) => {
    const ids = ownerRunsTx(tx, input).map((run) => run.id)
    if (ids.length)
      tx.update(runs)
        .set({ ownerAwarenessInputId: input.inputId })
        .where(and(inArray(runs.id, ids), isNull(runs.ownerAwarenessInputId), isNotNull(runs.finishedAt)))
        .run()
  })
}

/** Read the committed status for this root input. Generation never selects a pending run. */
export function readOwnerScheduleAwareness(
  sessionId: string,
  inputId: string,
  contextId: string,
  tx: DbOrTx = application.get('DbService').getDb()
): ScheduleRunStatus[] {
  return tx
    .select({
      run: runs,
      wake: sql<string | null>`${messages.data} ->> '$.paScheduleWake'`,
      sourceContextId: messages.contextId
    })
    .from(messages)
    .innerJoin(runs, eq(runs.ownerAwarenessInputId, messages.id))
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.id, inputId),
        eq(messages.role, 'user'),
        eq(messages.inputContextId, contextId)
      )
    )
    .orderBy(asc(runs.finishedAt), asc(runs.id))
    .all()
    .flatMap(({ run, wake, sourceContextId }) => {
      const plan = readOwnerPlanTx(tx, run)
      if (!plan) return []
      if (!wake) return awarenessSessionId(plan) === sessionId ? [statusFact(run)] : []
      // Older clients reserved private wakes on the original work branch.
      if (wake !== run.id || sourceContextId !== contextId || plan.ownerSessionId !== sessionId) return []
      const anchor = getAgentSessionHead(tx, sessionId)
      return anchor && isOwnerBranchTx(tx, plan, anchor) ? [statusFact(run)] : []
    })
}

// Only reservations accepted by an older client may recover a private status turn.
export function assertOwnerScheduleWakeTx(tx: DbOrTx, sessionId: string, runId: string, replay?: OwnerReply) {
  if (!replay) return unavailable()
  const run = agentTaskRunService.getManagedRunTx(tx, runId)
  const plan = run && readManagedScheduleTx(tx, run)
  const agentId = ownerAgentTx(tx, sessionId)
  const input = tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.id, replay.inputMessageId),
        eq(messages.replyId, replay.assistantMessageId),
        eq(messages.role, 'user'),
        sql`${messages.data} ->> '$.paScheduleWake' = ${runId}`
      )
    )
    .get()
  if (
    !run ||
    !agentId ||
    !input ||
    plan?.ownerSessionId !== sessionId ||
    plan.awareness !== 'wake' ||
    run.ownerAwarenessInputId !== input.id ||
    !isOwnerBranchTx(tx, plan, getAgentSessionHead(tx, sessionId) ?? '')
  )
    return unavailable()
  return { run, plan, agentId }
}

export function ownerScheduleWakeTargetsTx(tx: DbOrTx): string[] {
  return tx
    .select({ sessionId: messages.sessionId })
    .from(runs)
    .innerJoin(messages, eq(messages.id, runs.ownerAwarenessInputId))
    .innerJoin(replies, eq(replies.id, messages.replyId))
    .where(and(eq(replies.status, 'pending'), sql`${messages.data} ->> '$.paScheduleWake' = ${runs.id}`))
    .groupBy(messages.sessionId)
    .all()
    .map(({ sessionId }) => sessionId)
}

export function pendingOwnerScheduleWakesTx(tx: DbOrTx, sessionId: string) {
  return tx
    .select({ runId: runs.id, inputMessageId: messages.id, assistantMessageId: replies.id })
    .from(runs)
    .innerJoin(messages, and(eq(messages.id, runs.ownerAwarenessInputId), eq(messages.sessionId, sessionId)))
    .innerJoin(replies, and(eq(replies.id, messages.replyId), eq(replies.sessionId, sessionId)))
    .where(
      and(
        isNotNull(runs.planRevision),
        eq(replies.status, 'pending'),
        sql`${messages.data} ->> '$.paScheduleWake' = ${runs.id}`
      )
    )
    .orderBy(asc(replies.createdAt), asc(replies.id))
    .all()
}

/** Restore the confined native profile only from the private Product input and its run receipt. */
export function ownerScheduleWakeRunIdTx(tx: DbOrTx, sessionId: string, inputId: string, replyId: string) {
  return tx
    .select({ id: runs.id })
    .from(runs)
    .innerJoin(messages, and(eq(messages.id, runs.ownerAwarenessInputId), eq(messages.sessionId, sessionId)))
    .where(
      and(
        eq(messages.id, inputId),
        eq(messages.replyId, replyId),
        sql`${messages.data} ->> '$.paScheduleWake' = ${runs.id}`
      )
    )
    .get()?.id
}

// A session may be the execution target, owner and outlet of the same occurrence.
export function publishSettledRun(run: AgentTaskRunRow) {
  const sessions = new Set([run.targetSessionId, run.reportSessionId])
  const tx = application.get('DbService').getDb()
  const plan = readManagedScheduleTx(tx, run)
  if (plan && pendingPolicyTx(tx, run, plan) === 'wake') sessions.add(awarenessSessionId(plan))
  for (const sessionId of sessions) {
    if (sessionId) publishCoordinatorEvent({ kind: 'schedule', sessionId, ref: run.id })
  }
}

/** A native rejection proves the private SR never entered the original transcript. */
export function releaseUnsubmittedScheduleAwareness(sessionId: string, inputId: string) {
  const db = application.get('DbService')
  db.withWriteTx((tx) => {
    const source = tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          eq(messages.id, inputId),
          isNull(messages.nativeInputId),
          sql`${messages.data} ->> '$.paReminder' IS NULL`,
          sql`${messages.data} ->> '$.paScheduleWake' IS NULL`
        )
      )
      .get()
    if (source)
      tx.update(runs).set({ ownerAwarenessInputId: null }).where(eq(runs.ownerAwarenessInputId, source.id)).run()
  })
}

/** The private marker survives run cleanup. Forks must still omit the wake and its reply. */
export function ownerScheduleWakeInputs(
  sessionId: string,
  contextId: string,
  inputIds: readonly string[]
): Set<string> {
  const tx = application.get('DbService').getDb()
  const rows = tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.inputContextId, contextId),
        sql`${messages.id} IN (SELECT value FROM json_each(${JSON.stringify(inputIds)}))`,
        sql`${messages.data} ->> '$.paScheduleWake' IS NOT NULL`
      )
    )
    .all()
  return new Set(rows.map(({ id }) => id))
}
