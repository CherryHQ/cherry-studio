import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm'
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
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { assistantWorkService as works } from '@data/services/AssistantWorkService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { DataApiErrorFactory, ErrorCode, isDataApiError } from '@shared/data/api/errors'
import { type PaPlan, readPaPlan } from '@shared/data/api/schemas/paSchedules'

import { publishCoordinatorEvent } from '../agentSession/coordinatorEvents'
import { pendingScheduleAwareness, type ScheduleRunStatus } from './paScheduleAwarenessPolicy'
import { verifyPaPlanTx } from './paSchedulePolicy'
import { readManagedScheduleTx } from './paScheduleRuns'

const replies = alias(messages, 'pa_awareness_reply')
const MAX_STATUS_FACTS = 12

type OwnerInput = { sessionId: string; inputId: string; turnRef?: string; interactive: boolean }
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
  const plan = schedule && readPaPlan(schedule.metadata)
  return schedule && plan && plan.revision === run.planRevision && verifyPaPlanTx(tx, schedule, plan) ? plan : null
}

function ownerRunsTx(tx: DbOrTx, sessionId: string, pending = false) {
  return tx
    .select({ run: runs })
    .from(runs)
    .innerJoin(schedules, eq(schedules.id, runs.taskId))
    .where(
      and(
        isNotNull(runs.planRevision),
        pending ? isNull(runs.ownerAwarenessInputId) : undefined,
        pending ? isNotNull(runs.finishedAt) : undefined,
        pending ? sql`${schedules.metadata} ->> '$.paPlan.awareness' IN ('next_turn', 'wake')` : undefined,
        sql`${schedules.metadata} ->> '$.paPlan.ownerSessionId' = ${sessionId}`,
        sql`${schedules.metadata} ->> '$.paPlan.revision' = ${runs.planRevision}`
      )
    )
    .orderBy(asc(runs.finishedAt), asc(runs.id))
    .all()
    .map(({ run }) => run)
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

function readOwnerInputPlanTx(tx: DbOrTx, plan: PaPlan, input: OwnerInput, claiming = false) {
  const row = tx
    .select({ data: messages.data, delivery: messages.delivery, replyId: messages.replyId })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, input.sessionId),
        eq(messages.id, input.inputId),
        eq(messages.role, 'user'),
        eq(messages.status, 'success')
      )
    )
    .get()
  if (
    !row?.replyId ||
    (claiming && row.data.paReminder !== undefined) ||
    (input.turnRef && row.replyId !== input.turnRef) ||
    row.data.wakeupKind ||
    row.data.locallyHandled ||
    row.data.stagedFollowup ||
    !isOwnerBranchTx(tx, plan, input.inputId)
  )
    return false
  const binding = pa.getCoordinatorBindingTx(tx, input.sessionId)
  if (binding?.workspaceId) {
    if (!input.interactive) return Boolean(pa.projectTurnTx(tx, input.sessionId, input.inputId, row.replyId))
    const active = application.getExisting('AgentSessionRuntimeService')?.inspect(input.sessionId)
    return (
      active?.status === 'active' &&
      active.assistantMessageId === row.replyId &&
      pa.isProjectUserInputTx(tx, binding, input.inputId)
    )
  }
  if (binding) {
    return (
      input.interactive &&
      pa.isCoordinatorUserInput(input.sessionId, input.inputId, tx) &&
      publications.inputProjectTx(tx, input.sessionId, input.inputId)?.workspaceId === plan.workspaceId
    )
  }
  if (!plan.ownerWorkRef) return false
  if (!row.delivery) return input.interactive && !row.data.coordinatedWork
  try {
    pa.assertWorkDeliveryTx(tx, input.sessionId, input.inputId, 'delivering')
    return true
  } catch (error) {
    if (
      isDataApiError(error) &&
      [ErrorCode.NOT_FOUND, ErrorCode.RESOURCE_LOCKED, ErrorCode.CONFLICT].some((code) => code === error.code)
    ) {
      return false
    }
    throw error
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
  return pendingScheduleAwareness(run, plan.awareness, ownerAlreadyAcceptedTx(tx, run, plan.ownerSessionId))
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
export function listOwnerScheduleRunStatus(
  input: OwnerInput,
  filter: { plan_id?: string; run_id?: string } = {}
): ScheduleRunStatus[] {
  const tx = application.get('DbService').getDb()
  if (!ownerAgentTx(tx, input.sessionId)) return []
  return ownerRunsTx(tx, input.sessionId)
    .filter(
      (run) =>
        (filter.plan_id === undefined || run.taskId === filter.plan_id) &&
        (filter.run_id === undefined || run.id === filter.run_id)
    )
    .reverse()
    .flatMap((run) => {
      const plan = readOwnerPlanTx(tx, run)
      return plan &&
        plan.ownerSessionId === input.sessionId &&
        run.operationKind !== 'initialize' &&
        readOwnerInputPlanTx(tx, plan, input)
        ? [statusFact(run)]
        : []
    })
    .slice(0, MAX_STATUS_FACTS)
}

function claimTx(tx: DbOrTx, run: AgentTaskRunRow, inputId: string) {
  return (
    tx
      .update(runs)
      .set({ ownerAwarenessInputId: inputId })
      .where(and(eq(runs.id, run.id), isNull(runs.ownerAwarenessInputId), isNotNull(runs.finishedAt)))
      .run().changes === 1
  )
}

/** A wake rechecks the queue immediately. Status alone joins the next authorized input, never a synthetic turn. */
export function claimNextTurnScheduleAwareness(input: OwnerInput) {
  const db = application.get('DbService')
  db.withWriteTx((tx) => {
    if (!ownerAgentTx(tx, input.sessionId)) return
    let claimed = 0
    for (const run of ownerRunsTx(tx, input.sessionId, true)) {
      if (run.ownerAwarenessInputId !== null || run.finishedAt === null) continue
      const plan = readManagedScheduleTx(tx, run)
      if (
        !plan ||
        plan.ownerSessionId !== input.sessionId ||
        !pendingPolicyTx(tx, run, plan) ||
        !readOwnerInputPlanTx(tx, plan, input, true)
      )
        continue
      if (claimTx(tx, run, input.inputId) && ++claimed === MAX_STATUS_FACTS) break
    }
  })
}

/** Read the committed status for this root input. Generation never selects a pending run. */
export function readOwnerScheduleAwareness(
  sessionId: string,
  inputId: string,
  contextId: string,
  tx: DbOrTx = application.get('DbService').getDb()
): ScheduleRunStatus[] {
  const source = tx
    .select({
      id: messages.id,
      wake: sql<string | null>`${messages.data} ->> '$.paScheduleWake'`,
      contextId: messages.contextId
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.id, inputId),
        eq(messages.role, 'user'),
        eq(messages.inputContextId, contextId)
      )
    )
    .get()
  if (!source) return []
  return tx
    .select()
    .from(runs)
    .where(eq(runs.ownerAwarenessInputId, inputId))
    .orderBy(asc(runs.finishedAt), asc(runs.id))
    .all()
    .flatMap((run) => {
      const plan = readOwnerPlanTx(tx, run)
      const anchor = source.wake ? getAgentSessionHead(tx, sessionId) : inputId
      if (source.wake && (source.wake !== run.id || source.contextId !== contextId)) return []
      return plan?.ownerSessionId === sessionId && anchor && isOwnerBranchTx(tx, plan, anchor) ? [statusFact(run)] : []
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
  if (plan && pendingPolicyTx(tx, run, plan) === 'wake') sessions.add(plan.ownerSessionId)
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
