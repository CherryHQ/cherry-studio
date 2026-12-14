import { and, eq, ne } from 'drizzle-orm'
import { v4 as uuid } from 'uuid'

import { application } from '@application'
import { agentSessionContextTable as bindings } from '@data/db/schemas/agentSessionContext'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { ensureAgentSessionRootTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import {
  asProductMessageId,
  resolveBranchOwnershipTx,
  resolveExecutionTransition,
  resolvePreTurnBranchHeadTx
} from '@main/ai/agentSession/threadOwnership'

export function allocateDurableBackendTx(tx: DbOrTx) {
  return contexts.createDurableStoreTx(tx, `${uuid()}.sqlite`, 'creating')
}

export function reserveDurableBranchTx(
  tx: DbOrTx,
  sessionId: string,
  anchorMessageId: string,
  nativeId: string,
  contextId?: string
) {
  if (!contextId) {
    return contexts.reserveBranchTx(tx, {
      id: nativeId,
      sessionId,
      runtimeKind: 'pi-durable',
      durableStoreId: allocateDurableBackendTx(tx).id
    })
  }
  const parent = resolveBranchOwnershipTx(tx, sessionId, anchorMessageId, 'pi-durable').branchContext?.row
  if (parent?.runtimeKind !== 'pi-durable' || !parent.durableStoreId) {
    throw new Error('Durable edit requires an existing native backend')
  }
  return contexts.reserveBranchTx(tx, {
    id: contextId,
    sessionId,
    runtimeKind: 'pi-durable',
    durableStoreId: parent.durableStoreId,
    nativeThreadId: nativeId
  })
}

export function reserveClearedDurableContextTx(
  tx: DbOrTx,
  params: {
    id: string
    sessionId: string
    durableStoreId: string
    nativeThreadId: string
    handoffCutoffMessageId: string
  }
) {
  return contexts.reserveBranchTx(tx, {
    id: params.id,
    sessionId: params.sessionId,
    runtimeKind: 'pi-durable',
    durableStoreId: params.durableStoreId,
    nativeThreadId: params.nativeThreadId,
    status: 'active',
    handoffCutoffMessageId: params.handoffCutoffMessageId,
    handoffStatus: 'delivered'
  })
}

export function prepareDurableBranch(sessionId: string, messageId?: string, missingContextId?: string) {
  agentSessionService.assertIndependentSession(sessionId)
  let detached: AgentSessionContextRow | undefined
  const reserved = application.get('DbService').withWriteTx((tx) => {
    const root = ensureAgentSessionRootTx(tx, sessionId)
    // A pending edit already owns its fork even before native submission binds the user.
    const reservedHead =
      messageId &&
      !missingContextId &&
      tx
        .select({ id: messages.id })
        .from(messages)
        .innerJoin(bindings, eq(bindings.id, messages.contextId))
        .where(
          and(
            eq(messages.id, messageId),
            eq(messages.sessionId, sessionId),
            eq(messages.role, 'assistant'),
            eq(messages.status, 'pending'),
            eq(bindings.runtimeKind, 'pi-durable'),
            ne(bindings.status, 'reclaimable')
          )
        )
        .get()
    const branchHead = reservedHead ? reservedHead.id : resolvePreTurnBranchHeadTx(tx, sessionId, messageId ?? root)
    const resolution = resolveBranchOwnershipTx(tx, sessionId, branchHead, 'pi-durable')
    const existing = resolution.branchContext?.row
    if (existing) {
      if (existing.id === missingContextId) {
        detached = contexts.detachBranchTx(tx, existing.id)
      } else if (existing.runtimeKind === 'pi-durable' && existing.status !== 'reclaimable') {
        return existing
      }
    }
    const plan = resolveExecutionTransition({
      target: { kind: 'pi-durable', agentId: '', agentUpdatedAt: '' },
      branchContext: existing?.id === missingContextId ? undefined : resolution.branchContext,
      branchHead: asProductMessageId(branchHead),
      hasVisibleHistory: resolution.hasVisibleHistory
    })
    const cutoff =
      plan.kind === 'create_fresh' && plan.handoffCutoffMessageId
        ? plan.handoffCutoffMessageId
        : resolution.hasVisibleHistory
          ? branchHead
          : null
    const store = allocateDurableBackendTx(tx)
    return contexts.reserveBranchTx(tx, {
      sessionId,
      runtimeKind: 'pi-durable',
      durableStoreId: store.id,
      status: 'pending',
      handoffCutoffMessageId: cutoff,
      handoffStatus: cutoff ? 'pending' : 'none',
      projectionState: { referenceHistory: true }
    })
  })
  if (detached) contexts.notifyReclaimable([detached])
  return reserved
}
