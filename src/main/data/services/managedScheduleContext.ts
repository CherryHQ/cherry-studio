import { randomUUID } from 'node:crypto'

import { and, eq, isNull, sql } from 'drizzle-orm'

import {
  agentSessionContextTable as contexts,
  type AgentSessionContextRow,
  type ManagedScheduleScope
} from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { ensureAgentSessionRootTx } from '@data/services/agentSessionMessageTree'
import { DataApiErrorFactory } from '@shared/data/api/errors'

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
        sql`NOT EXISTS (SELECT 1 FROM agent_session_message child WHERE child.session_id = ${sessionId} AND child.parent_id = ${messages.id})`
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
