import { and, eq, isNull, ne } from 'drizzle-orm'
import { v4 as uuid } from 'uuid'

import { application } from '@application'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { ensureAgentSessionRootTx, getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { resolveBranchOwnershipTx, resolvePreTurnBranchHeadTx } from '@main/ai/agentSession/threadOwnership'

export function reservePiBranchTx(tx: DbOrTx, sessionId: string, anchorMessageId: string, nativeId: string) {
  const root = ensureAgentSessionRootTx(tx, sessionId)
  const cutoff = anchorMessageId && anchorMessageId !== root ? anchorMessageId : null
  const reserved = contexts.reserveBranchTx(tx, {
    sessionId,
    runtimeKind: 'pi',
    nativeThreadId: nativeId,
    status: 'pending',
    handoffCutoffMessageId: cutoff,
    handoffStatus: cutoff ? 'pending' : 'none'
  })
  if (cutoff) {
    tx.update(agentSessionMessageTable)
      .set({ contextId: reserved.id })
      .where(
        and(
          eq(agentSessionMessageTable.sessionId, sessionId),
          eq(agentSessionMessageTable.id, cutoff),
          ne(agentSessionMessageTable.role, 'root'),
          isNull(agentSessionMessageTable.contextId)
        )
      )
      .run()
  }
  return reserved
}

export function preparePiBranch(sessionId: string, messageId?: string, nativeId?: string, opening = false) {
  agentSessionService.assertIndependentSession(sessionId)
  return application.get('DbService').withWriteTx((tx) => {
    const root = ensureAgentSessionRootTx(tx, sessionId)
    const anchorMessageId = resolvePreTurnBranchHeadTx(
      tx,
      sessionId,
      messageId ?? getAgentSessionHead(tx, sessionId) ?? root
    )
    const resolution = resolveBranchOwnershipTx(tx, sessionId, anchorMessageId, 'pi')
    const existing = resolution.branchContext?.row
    if (existing && existing.status !== 'reclaimable') {
      if (existing.runtimeKind !== 'pi') throw new Error('The selected branch belongs to another runtime')
      if (!opening && nativeId && existing.nativeThreadId !== nativeId && !existing.projectionState?.referenceHistory)
        throw new Error('Requested Pi identity does not match the captured branch')
      return existing
    }
    if (!opening || nativeId) return reservePiBranchTx(tx, sessionId, anchorMessageId, nativeId ?? uuid())
    const cutoff = anchorMessageId !== root ? anchorMessageId : null
    return contexts.reserveBranchTx(tx, {
      sessionId,
      runtimeKind: 'pi',
      nativeThreadId: uuid(),
      status: 'pending',
      handoffCutoffMessageId: cutoff,
      handoffStatus: cutoff ? 'pending' : 'none',
      projectionState: { referenceHistory: true }
    })
  })
}
