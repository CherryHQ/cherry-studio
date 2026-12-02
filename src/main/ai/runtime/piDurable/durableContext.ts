import { v4 as uuid } from 'uuid'

import { application } from '@application'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import type { DbOrTx } from '@data/db/types'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { ensureAgentSessionRootTx, getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import {
  asProductMessageId,
  resolveBranchOwnershipTx,
  resolveExecutionTransition,
  resolvePreTurnBranchHeadTx
} from '@main/ai/agentSession/threadOwnership'

export function allocateDurableBackendTx(tx: DbOrTx) {
  return contexts.ensureBackendTx(tx, { version: 1, kind: 'pi-durable', fileName: `${uuid()}.sqlite` }, 'creating')
}

export function reserveDurableBranchTx(
  tx: DbOrTx,
  sessionId: string,
  anchorMessageId: string,
  nativeId: string,
  contextId?: string
) {
  if (!contextId)
    return contexts.reserveBranchTx(tx, {
      id: nativeId,
      sessionId,
      backendId: allocateDurableBackendTx(tx).id,
      anchorMessageId
    })
  const parent = contexts.branchTx(tx, sessionId, anchorMessageId)
  if (!parent || contexts.backendTx(tx, parent.backendId).locator.kind !== 'pi-durable')
    throw new Error('Durable edit requires an existing native backend')
  return contexts.reserveBranchTx(tx, {
    id: contextId,
    sessionId,
    backendId: parent.backendId,
    anchorMessageId,
    nativeThreadId: nativeId
  })
}

export function prepareDurableBranch(sessionId: string, messageId?: string, missingContextId?: string) {
  agentSessionService.assertIndependentSession(sessionId)
  let detached: AgentSessionContextRow | undefined
  const reserved = application.get('DbService').withWriteTx((tx) => {
    const root = ensureAgentSessionRootTx(tx, sessionId)
    const branchHead = resolvePreTurnBranchHeadTx(tx, sessionId, messageId ?? root)
    const resolution = resolveBranchOwnershipTx(tx, sessionId, branchHead, 'pi-durable')
    const existing = resolution.branchContext?.row ?? contexts.branchTx(tx, sessionId, branchHead)
    if (existing) {
      const existingBackend = contexts.backendTx(tx, existing.backendId)
      if (existing.id === missingContextId) {
        detached = contexts.detachBranchTx(tx, existing.id)
      } else if (existingBackend.locator.kind === 'pi-durable' && existing.status !== 'reclaimable') {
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
    const effectiveHead = resolvePreTurnBranchHeadTx(tx, sessionId, getAgentSessionHead(tx, sessionId) ?? branchHead)
    const anchorTarget =
      messageId !== undefined
        ? branchHead
        : contexts.hasSessionAnchorTx(tx, sessionId, branchHead)
          ? effectiveHead
          : branchHead
    const anchorMessageId = contexts.hasSessionAnchorTx(tx, sessionId, anchorTarget) ? null : anchorTarget
    const backend = allocateDurableBackendTx(tx)
    return contexts.reserveBranchTx(tx, {
      sessionId,
      backendId: backend.id,
      anchorMessageId,
      status: 'pending',
      handoffCutoffMessageId: cutoff,
      handoffStatus: cutoff ? 'pending' : 'none',
      checkpointMapping: { referenceHistory: true }
    })
  })
  if (detached) contexts.notifyReclaimable([detached])
  return reserved
}
