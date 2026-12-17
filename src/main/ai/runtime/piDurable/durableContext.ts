import { and, eq } from 'drizzle-orm'
import { v4 as uuid } from 'uuid'

import { application } from '@application'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { ensureAgentSessionRootTx, getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import {
  resolveBranchContextAllocationTx,
  resolveBranchOwnershipTx,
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
    const parentId = tx
      .select({ parentId: agentSessionMessageTable.parentId })
      .from(agentSessionMessageTable)
      .where(and(eq(agentSessionMessageTable.sessionId, sessionId), eq(agentSessionMessageTable.id, anchorMessageId)))
      .get()?.parentId
    const hasVisibleHistory =
      parentId !== null && parentId !== undefined
        ? resolveBranchOwnershipTx(tx, sessionId, parentId, 'pi-durable').hasVisibleHistory
        : false
    return contexts.reserveBranchTx(tx, {
      id: nativeId,
      sessionId,
      runtimeKind: 'pi-durable',
      durableStoreId: allocateDurableBackendTx(tx).id,
      ...(hasVisibleHistory && parentId
        ? {
            handoffCutoffMessageId: parentId,
            handoffStatus: 'pending' as const,
            projectionState: { referenceHistory: true }
          }
        : {})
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
    const branchHead = resolvePreTurnBranchHeadTx(
      tx,
      sessionId,
      messageId ?? getAgentSessionHead(tx, sessionId) ?? root
    )
    const allocation = resolveBranchContextAllocationTx(tx, sessionId, { kind: 'pi-durable' }, branchHead, {
      replaceContextId: missingContextId
    })
    detached = allocation.detached
    if (allocation.kind === 'reuse') {
      return allocation.context
    }
    const cutoff = allocation.cutoffMessageId ?? (allocation.hasVisibleHistory ? branchHead : null)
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
