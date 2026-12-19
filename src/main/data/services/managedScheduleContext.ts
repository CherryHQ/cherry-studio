import { randomUUID } from 'node:crypto'

import { and, eq, isNull, sql } from 'drizzle-orm'

import { application } from '@application'
import {
  agentSessionContextTable as contexts,
  type AgentSessionContextRow,
  type ManagedScheduleScope
} from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { assistantWorkTable as works } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { ensureAgentSessionRootTx } from '@data/services/agentSessionMessageTree'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { type PaPlan, readPaPlan } from '@shared/data/api/schemas/paSchedules'

export { isManagedScheduleContext, type ManagedScheduleScope } from '@data/db/schemas/agentSessionContext'

function unavailable(): never {
  throw DataApiErrorFactory.notFound('Scheduled conversation context')
}

function privateRootTx(tx: DbOrTx, sessionId: string, scope: ManagedScheduleScope) {
  const roots = tx
    .select()
    .from(contexts)
    .where(
      and(
        eq(contexts.sessionId, sessionId),
        isNull(contexts.parentContextId),
        sql`json_type(${contexts.projectionState}, '$.managedSchedule') IS NOT NULL`
      )
    )
    .all()
  const matches = roots.filter(({ projectionState }) => {
    const marker = projectionState?.managedSchedule
    return marker?.taskId === scope.taskId && marker.planRevision === scope.planRevision
  })
  if (matches.length > 1) unavailable()
  const root = matches[0]
  if (!root) return
  const marker = root.projectionState?.managedSchedule
  if (
    marker?.v !== 1 ||
    marker.retired !== undefined ||
    marker.scopeKey !== scope.scopeKey ||
    !scope.scopeKey ||
    root.status === 'reclaimable' ||
    root.runtimeKind !== 'pi-durable' ||
    !root.durableStoreId ||
    root.handoffStatus !== 'none' ||
    root.handoffCutoffMessageId
  )
    unavailable()
  return root
}

// Use ancestry rather than timestamps. Both reservations can share the same millisecond.
function privateTipTx(tx: DbOrTx, sessionId: string, contextId: string) {
  const tips = tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.contextId, contextId),
        isNull(messages.delivery),
        sql`NOT EXISTS (SELECT 1 FROM agent_session_message child WHERE child.session_id = ${sessionId} AND child.parent_id = ${messages.id} AND child.delivery IS NULL)`
      )
    )
    .limit(2)
    .all()
  const tip = tips[0]
  if (tips.length !== 1 || tip.role !== 'assistant' || !tip.data.coordinatedWork || !tip.data.managedScheduleRunId)
    unavailable()
  return tip
}

/** Scope comes from the current Main authorization inside the admission transaction. */
export function reserveManagedScheduleContextTx(tx: DbOrTx, sessionId: string, scope: ManagedScheduleScope) {
  if (!scope.taskId || !scope.scopeKey || !Number.isSafeInteger(scope.planRevision) || scope.planRevision < 1)
    unavailable()
  const existing = privateRootTx(tx, sessionId, scope)
  if (existing) {
    const tip = privateTipTx(tx, sessionId, existing.id)
    if (tip.status === 'pending') unavailable()
    return { contextId: existing.id, parentId: tip.id }
  }
  const parentId = ensureAgentSessionRootTx(tx, sessionId)
  const store = agentSessionContextService.createDurableStoreTx(tx, `${randomUUID()}.sqlite`, 'creating')
  const context = agentSessionContextService.reserveBranchTx(tx, {
    sessionId,
    runtimeKind: 'pi-durable',
    durableStoreId: store.id,
    projectionState: {
      managedSchedule: { v: 1, taskId: scope.taskId, planRevision: scope.planRevision, scopeKey: scope.scopeKey }
    }
  })
  return { contextId: context.id, parentId }
}

export function requireManagedScheduleContextTx(
  tx: DbOrTx,
  sessionId: string,
  scope: ManagedScheduleScope,
  inputMessageId: string,
  assistantMessageId: string
): AgentSessionContextRow {
  const root = privateRootTx(tx, sessionId, scope)
  if (!root) unavailable()
  assertStoredSchedulePairTx(tx, root, inputMessageId, assistantMessageId)
  return root
}

/** Historical verification never reopens a retired context for execution. */
export function assertStoredSchedulePairTx(
  tx: DbOrTx,
  root: AgentSessionContextRow,
  inputMessageId: string,
  assistantMessageId: string,
  runId?: string
) {
  const sessionId = root.sessionId
  const tip = privateTipTx(tx, sessionId, root.id)
  const input = tx
    .select()
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.id, inputMessageId)))
    .get()
  if (
    tip.id !== assistantMessageId ||
    tip.parentId !== inputMessageId ||
    !input ||
    input.role !== 'user' ||
    input.status !== 'success' ||
    input.contextId !== root.id ||
    (input.inputContextId !== null && input.inputContextId !== root.id) ||
    !input.data.coordinatedWork ||
    input.data.managedScheduleRunId !== tip.data.managedScheduleRunId ||
    (runId !== undefined && (input.inputContextId !== root.id || tip.data.managedScheduleRunId !== runId)) ||
    input.replyId !== assistantMessageId
  )
    unavailable()
}

export function retireManagedScheduleContextsTx(tx: DbOrTx, sessionId: string, taskId?: string) {
  agentSessionContextService.retireManagedScheduleContextsTx(tx, sessionId, taskId)
}

/** A project executor is confined to its project. A global executor keeps the plan's project restriction. */
export function coordinatorDispatchWorkspace(plan: PaPlan) {
  if (plan.workspaceId && plan.targetWorkspaceId && plan.workspaceId !== plan.targetWorkspaceId) unavailable()
  return plan.targetWorkspaceId ?? plan.workspaceId
}

type ScheduleRoute =
  | { kind: 'dispatch'; workspaceId: string; purpose: 'coordinator' | 'worker' | 'ordinary' }
  | { kind: 'review' | 'receipt'; deliveryId: string; peerSessionId: string }

/** A receipt may outlive the plan. Only its original delivery can still append to that private turn. */
export function managedCoordinatorAnchorTx(tx: DbOrTx, sessionId: string, anchorId: string, route: ScheduleRoute) {
  const anchor = tx
    .select()
    .from(messages)
    .where(and(eq(messages.id, anchorId), eq(messages.sessionId, sessionId)))
    .get()
  if (!anchor) unavailable()
  const runId = anchor.data.managedScheduleRunId
  const original =
    route.kind === 'dispatch'
      ? undefined
      : tx
          .select({ work: works, start: messages })
          .from(works)
          .innerJoin(messages, eq(messages.id, works.deliveryId))
          .where(eq(works.deliveryId, route.deliveryId))
          .get()
  if (!runId) {
    if (anchor.contextId && agentSessionContextService.contextTx(tx, anchor.contextId).projectionState?.managedSchedule)
      unavailable()
    if (
      original &&
      tx
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.id, original.work.sourceId),
            eq(messages.sessionId, sessionId),
            sql`json_type(${messages.data},'$.managedScheduleRunId') IS NOT NULL`
          )
        )
        .get()
    )
      unavailable()
    return
  }
  const run = agentTaskRunService.getManagedRunTx(tx, runId)
  if (
    !run ||
    run.targetSessionId !== sessionId ||
    run.assistantMessageId !== anchor.id ||
    !run.inputMessageId ||
    run.executionStartedAt === null ||
    run.operationKind === 'initialize' ||
    anchor.role !== 'assistant' ||
    anchor.parentId !== run.inputMessageId ||
    !anchor.data.coordinatedWork ||
    !anchor.contextId ||
    anchor.delivery ||
    anchor.inputContextId
  )
    unavailable()
  const root = agentSessionContextService.contextTx(tx, anchor.contextId)
  const marker = root.projectionState?.managedSchedule
  const input = tx
    .select()
    .from(messages)
    .where(and(eq(messages.id, run.inputMessageId), eq(messages.sessionId, sessionId)))
    .get()
  if (
    marker?.v !== 1 ||
    marker.taskId !== run.taskId ||
    marker.planRevision !== run.planRevision ||
    root.sessionId !== sessionId ||
    root.runtimeKind !== 'pi-durable' ||
    root.parentContextId ||
    !root.nativeThreadId ||
    !input ||
    input.role !== 'user' ||
    input.status !== 'success' ||
    input.delivery ||
    input.replyId !== anchorId ||
    input.contextId !== root.id ||
    input.inputContextId !== root.id ||
    input.data.managedScheduleRunId !== run.id ||
    !input.data.coordinatedWork
  )
    unavailable()
  if (route.kind !== 'dispatch') {
    const envelope = original?.start.delivery
    if (
      !original ||
      original.work.sourceId !== input.id ||
      original.work.ownerSessionId !== sessionId ||
      original.work.sessionId !== route.peerSessionId ||
      original.work.sessionId !== original.start.sessionId ||
      original.start.role !== 'user' ||
      original.start.data.deliveryReplyAnchor !== anchorId ||
      original.start.deliverySenderSessionId !== sessionId ||
      original.start.deliveryInReplyTo !== null ||
      !envelope?.coordinated ||
      envelope.projectEvent ||
      envelope.scheduledRun ||
      envelope.delegation ||
      envelope.sender.agentId !== run.agentId ||
      envelope.sender.sessionId !== sessionId ||
      envelope.receiver.sessionId !== original.work.sessionId ||
      envelope.receiver.agentId !== original.work.agentId
    )
      unavailable()
  }
  if (route.kind !== 'receipt') {
    const jobs = application.getExisting('AgentJobsService')
    const task = jobScheduleService.getByIdTx(tx, run.taskId)
    const plan = task && readPaPlan(task.metadata)
    if (
      !jobs ||
      run.status !== 'running' ||
      plan?.execution !== 'coordinate' ||
      root.status !== 'active' ||
      (route.kind === 'dispatch' && anchor.status !== 'pending')
    )
      unavailable()
    if (route.kind === 'dispatch') {
      if (run.reasonCode === 'reviewing-work' || run.reasonCode === 'awaiting-work') unavailable()
      const workspaceId = coordinatorDispatchWorkspace(plan)
      if (workspaceId) {
        if (route.workspaceId !== workspaceId) unavailable()
      } else if (
        route.purpose !== 'worker' ||
        !tx
          .select({ id: agentWorkspaceTable.id })
          .from(agentWorkspaceTable)
          .where(and(eq(agentWorkspaceTable.id, route.workspaceId), eq(agentWorkspaceTable.type, 'system')))
          .get()
      )
        unavailable()
    }
    const scope = jobs.requireScheduledScopeTx(tx, sessionId, runId)
    if (requireManagedScheduleContextTx(tx, sessionId, scope, input.id, anchorId).id !== root.id) unavailable()
  }
  return { parentId: anchorId, contextId: root.id, managedScheduleRunId: runId }
}
