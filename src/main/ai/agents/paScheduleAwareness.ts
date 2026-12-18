import { createHash } from 'node:crypto'

import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import { application } from '@application'
import { agentTable as agents } from '@data/db/schemas/agent'
import { agentSessionTable as sessions } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable as runs, type AgentTaskRunRow } from '@data/db/schemas/agentTaskRun'
import { jobScheduleTable as schedules } from '@data/db/schemas/job'
import type { DbOrTx } from '@data/db/types'
import { agentSessionMessageService as messageService } from '@data/services/AgentSessionMessageService'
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

export const PA_SCHEDULE_WAKE_INPUT = 'A scheduled run has settled. Read the internal status attached to this input.'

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

function ownerRunsTx(tx: DbOrTx, sessionId: string, pending?: 'next_turn' | 'wake') {
  return tx
    .select({ run: runs })
    .from(runs)
    .innerJoin(schedules, eq(schedules.id, runs.taskId))
    .where(
      and(
        isNotNull(runs.planRevision),
        pending ? isNull(runs.ownerAwarenessInputId) : undefined,
        pending ? isNotNull(runs.finishedAt) : undefined,
        pending ? sql`${schedules.metadata} ->> '$.paPlan.awareness' = ${pending}` : undefined,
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

function readOwnerInputPlanTx(tx: DbOrTx, plan: PaPlan, input: OwnerInput) {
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

function statusFact(run: AgentTaskRunRow, owner: string, inputId: string): ScheduleRunStatus {
  const ref = createHash('sha256')
    .update(JSON.stringify([owner, inputId, run.taskId, run.planRevision, run.id]))
    .digest('base64url')
  return { ref: 'r' + ref.slice(0, 12), scheduledAt: run.scheduledAt, status: run.status }
}

/** Scope comes from the live root input; the reader never grants plan management. */
export function listOwnerScheduleRunStatus(input: OwnerInput): ScheduleRunStatus[] {
  const tx = application.get('DbService').getDb()
  if (!ownerAgentTx(tx, input.sessionId)) return []
  return ownerRunsTx(tx, input.sessionId)
    .reverse()
    .flatMap((run) => {
      const plan = readOwnerPlanTx(tx, run)
      return plan &&
        plan.ownerSessionId === input.sessionId &&
        run.operationKind !== 'initialize' &&
        readOwnerInputPlanTx(tx, plan, input)
        ? [statusFact(run, input.sessionId, input.inputId)]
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

/** Called once on a fresh native submission, while the Product input owns its reply. */
export function claimNextTurnScheduleAwareness(input: OwnerInput) {
  const db = application.get('DbService')
  db.withWriteTx((tx) => {
    if (!ownerAgentTx(tx, input.sessionId)) return
    let claimed = 0
    for (const run of ownerRunsTx(tx, input.sessionId, 'next_turn')) {
      if (run.ownerAwarenessInputId !== null || run.finishedAt === null) continue
      const plan = readManagedScheduleTx(tx, run)
      if (
        !plan ||
        plan.ownerSessionId !== input.sessionId ||
        pendingPolicyTx(tx, run, plan) !== 'next_turn' ||
        !readOwnerInputPlanTx(tx, plan, input)
      )
        continue
      if (claimTx(tx, run, input.inputId) && ++claimed === MAX_STATUS_FACTS) break
    }
  })
}

/** Read the committed status for this root input. Generation never selects a pending run. */
export function readOwnerScheduleAwareness(sessionId: string, inputId: string, contextId: string): ScheduleRunStatus[] {
  const tx = application.get('DbService').getDb()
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
      return plan?.ownerSessionId === sessionId && anchor && isOwnerBranchTx(tx, plan, anchor)
        ? [statusFact(run, sessionId, inputId)]
        : []
    })
}

export function eligibleOwnerScheduleWakeTx(tx: DbOrTx, sessionId: string) {
  const candidates = ownerRunsTx(tx, sessionId, 'wake')
  if (!candidates.length) return
  const agentId = ownerAgentTx(tx, sessionId)
  if (!agentId) return
  const head = getAgentSessionHead(tx, sessionId)
  if (!head) return
  for (const run of candidates) {
    if (run.ownerAwarenessInputId !== null || run.finishedAt === null) continue
    const plan = readManagedScheduleTx(tx, run)
    if (
      plan?.ownerSessionId === sessionId &&
      pendingPolicyTx(tx, run, plan) === 'wake' &&
      isOwnerBranchTx(tx, plan, head)
    )
      return { run, plan, agentId, readyAt: run.finishedAt }
  }
  return undefined
}

export function assertOwnerScheduleWakeTx(tx: DbOrTx, sessionId: string, runId: string, replay?: OwnerReply) {
  if (!replay) {
    const candidate = eligibleOwnerScheduleWakeTx(tx, sessionId)
    if (candidate?.run.id !== runId) return unavailable()
    return candidate
  }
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

export function claimOwnerScheduleWakeTx(
  tx: DbOrTx,
  sessionId: string,
  runId: string,
  refs: { userMessageId: string; assistantMessageId: string }
) {
  const { run } = assertOwnerScheduleWakeTx(tx, sessionId, runId)
  if (!claimTx(tx, run, refs.userMessageId)) return unavailable()
  messageService.linkReplyTx(tx, sessionId, [refs.userMessageId], refs.assistantMessageId)
  tx.update(messages)
    .set({ data: sql`json_set(${messages.data}, '$.coordinatedWork', json('true'))` })
    .where(
      and(eq(messages.sessionId, sessionId), sql`${messages.id} IN (${refs.userMessageId}, ${refs.assistantMessageId})`)
    )
    .run()
  tx.update(messages)
    .set({ data: sql`json_set(${messages.data}, '$.paScheduleWake', ${runId})` })
    .where(and(eq(messages.sessionId, sessionId), eq(messages.id, refs.userMessageId)))
    .run()
}

export function ownerScheduleWakeTargetsTx(tx: DbOrTx): string[] {
  return tx
    .select({ owner: sql<string>`${schedules.metadata} ->> '$.paPlan.ownerSessionId'` })
    .from(runs)
    .innerJoin(schedules, eq(schedules.id, runs.taskId))
    .leftJoin(messages, eq(messages.id, runs.ownerAwarenessInputId))
    .leftJoin(replies, eq(replies.id, messages.replyId))
    .where(
      and(
        isNotNull(runs.planRevision),
        isNotNull(runs.finishedAt),
        sql`${schedules.metadata} ->> '$.paPlan.revision' = ${runs.planRevision}`,
        sql`${schedules.metadata} ->> '$.paPlan.awareness' = 'wake'`,
        sql`(${runs.ownerAwarenessInputId} IS NULL OR ${replies.status} = 'pending')`
      )
    )
    .groupBy(sql`${schedules.metadata} ->> '$.paPlan.ownerSessionId'`)
    .all()
    .map(({ owner }) => owner)
    .filter(Boolean)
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

/** The queue rereads the committed outcome after this best-effort wakeup. */
export function wakeSettledOwner(run: AgentTaskRunRow) {
  const tx = application.get('DbService').getDb()
  const plan = readManagedScheduleTx(tx, run)
  if (plan && pendingPolicyTx(tx, run, plan) === 'wake')
    publishCoordinatorEvent({ kind: 'schedule', sessionId: plan.ownerSessionId, ref: run.id })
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
          sql`${messages.data} ->> '$.paScheduleWake' IS NULL`
        )
      )
      .get()
    if (source)
      tx.update(runs).set({ ownerAwarenessInputId: null }).where(eq(runs.ownerAwarenessInputId, source.id)).run()
  })
}

/** Historical private wake replies must stay out of inherited child requests. */
export function isOwnerScheduleWakeInput(sessionId: string, inputId: string, contextId: string): boolean {
  const tx = application.get('DbService').getDb()
  return Boolean(
    tx
      .select({ id: runs.id })
      .from(runs)
      .innerJoin(messages, and(eq(messages.id, runs.ownerAwarenessInputId), eq(messages.sessionId, sessionId)))
      .where(
        and(
          eq(messages.id, inputId),
          eq(messages.inputContextId, contextId),
          sql`${messages.data} ->> '$.paScheduleWake' = ${runs.id}`
        )
      )
      .get()
  )
}
