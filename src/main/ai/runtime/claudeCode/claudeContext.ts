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

export function prepareClaudeBranch(
  sessionId: string,
  configDir: string,
  nativeId?: string,
  messageId?: string,
  opening = false,
  db?: DbOrTx
) {
  agentSessionService.assertIndependentSession(sessionId)
  const reserve = (tx: DbOrTx) => {
    const root = ensureAgentSessionRootTx(tx, sessionId)
    const anchor = resolvePreTurnBranchHeadTx(tx, sessionId, messageId ?? getAgentSessionHead(tx, sessionId) ?? root)
    const resolution = resolveBranchOwnershipTx(tx, sessionId, anchor, 'claude-code')
    const existing = resolution.branchContext?.row ?? contexts.branchTx(tx, sessionId, anchor)
    const backend = contexts.ensureBackendTx(tx, { version: 1, kind: 'claude-code', configDir }, 'bound')
    if (existing && existing.status !== 'reclaimable') {
      const existingKind = contexts.backendTx(tx, existing.backendId).locator.kind
      if (existingKind === 'claude-code') {
        if (existing.backendId !== backend.id) {
          throw new Error('The selected branch belongs to another runtime backend')
        }
        if (opening || !nativeId || existing.nativeThreadId === nativeId) {
          return existing
        }
      }
    }
    const plan = resolveExecutionTransition({
      target: { kind: 'claude-code', agentId: '', agentUpdatedAt: '' },
      branchContext: resolution.branchContext,
      branchHead: asProductMessageId(anchor),
      hasVisibleHistory: resolution.hasVisibleHistory
    })
    const cutoff =
      plan.kind === 'create_fresh' &&
      plan.handoffCutoffMessageId &&
      (Boolean(resolution.branchContext) || !nativeId || opening)
        ? plan.handoffCutoffMessageId
        : opening && !nativeId && resolution.hasVisibleHistory
          ? anchor
          : null
    const boundImmediately = Boolean(db && nativeId)
    const anchorMessageId = contexts.hasSessionAnchorTx(tx, sessionId, anchor) ? null : anchor
    return contexts.reserveBranchTx(tx, {
      sessionId,
      backendId: backend.id,
      nativeThreadId: nativeId ?? uuid(),
      anchorMessageId,
      ...(boundImmediately
        ? { bindingState: 'bound' as const, status: 'active' as const }
        : { status: 'pending' as const }),
      handoffCutoffMessageId: cutoff,
      handoffStatus: cutoff ? 'pending' : 'none',
      checkpointMapping: cutoff || (opening && !nativeId) ? { referenceHistory: true } : undefined
    })
  }
  return db ? reserve(db) : application.get('DbService').withWriteTx(reserve)
}

export function claudeBranchQueryIdentity(context: AgentSessionContextRow, requestedResume?: string) {
  const nativeId = context.nativeThreadId!
  const resume = context.bindingState === 'bound' || requestedResume === nativeId ? nativeId : undefined
  return { resume, sessionId: resume ? undefined : context.nativeThreadId! }
}

export function reserveClaudeBranchTx(
  tx: DbOrTx,
  sessionId: string,
  anchor: string,
  nativeId: string,
  sourceBackendId?: string
) {
  const backendId = contexts.branchTx(tx, sessionId, anchor)?.backendId ?? sourceBackendId
  if (!backendId || contexts.backendTx(tx, backendId).locator.kind !== 'claude-code')
    throw new Error('Claude edit requires an existing native backend')
  return contexts.reserveBranchTx(tx, {
    sessionId,
    backendId,
    anchorMessageId: anchor,
    nativeThreadId: nativeId
  })
}
