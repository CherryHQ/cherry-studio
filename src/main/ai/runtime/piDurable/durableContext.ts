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
  planSessionTransitionTx,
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
    const resolution = resolveBranchOwnershipTx(tx, sessionId, branchHead, 'pi-durable')
    const existing = resolution.branchContext?.row
    if (existing) {
      if (existing.id === missingContextId) {
        detached = contexts.detachBranchTx(tx, existing.id)
      } else if (
        existing.runtimeKind === 'pi-durable' &&
        existing.status !== 'reclaimable' &&
        !existing.projectionState?.nativePrefixDiverged
      ) {
        return existing
      }
    }
    let transition = planSessionTransitionTx(
      tx,
      sessionId,
      { kind: 'pi-durable', agentId: '', agentUpdatedAt: '' },
      branchHead
    )
    if (
      (transition.plan.kind === 'reuse' || transition.plan.kind === 'resume_with_delta') &&
      transition.plan.context.id === missingContextId
    ) {
      detached = contexts.detachBranchTx(tx, missingContextId)
      transition = planSessionTransitionTx(
        tx,
        sessionId,
        { kind: 'pi-durable', agentId: '', agentUpdatedAt: '' },
        branchHead
      )
    }
    if (transition.plan.kind === 'reuse' || transition.plan.kind === 'resume_with_delta') {
      return contexts.contextTx(tx, transition.plan.context.id)
    }
    const cutoff =
      transition.plan.kind === 'create_fresh' && transition.plan.handoffCutoffMessageId
        ? transition.plan.handoffCutoffMessageId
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
