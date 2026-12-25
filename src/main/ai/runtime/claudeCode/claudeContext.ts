import { and, eq, isNull, ne } from 'drizzle-orm'
import { v4 as uuid } from 'uuid'

import { application } from '@application'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { ensureAgentSessionRootTx, getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import {
  inspectTurnBranchTx,
  resolveBranchOwnershipTx,
  resolveExecutionTransition
} from '@main/ai/agentSession/threadOwnership'

export function resolveClaudeBranchResumeToken(
  sessionId: string,
  configDir: string,
  candidate?: string,
  messageId?: string
): string | undefined {
  const db = application.get('DbService').getDb()
  const normalizedConfigDir = configDir || null
  const head = messageId ?? getAgentSessionHead(db, sessionId)
  if (head) {
    const existing = inspectTurnBranchTx(db, sessionId, head, 'claude-code').branchContext?.row
    if (existing && existing.status !== 'reclaimable') {
      if (existing.runtimeKind !== 'claude-code' || (existing.runtimeMeta?.configDir ?? null) !== normalizedConfigDir)
        return undefined
      return existing.status === 'active' ? (existing.nativeThreadId ?? undefined) : undefined
    }
  }
  if (!candidate) return undefined
  return contexts.hasClaudeNativeThreadTx(db, sessionId, normalizedConfigDir, candidate) ? candidate : undefined
}

export function resolveClaudeBranchNativeIdentity(
  sessionId: string,
  configDir: string,
  candidate?: string,
  messageId?: string
): string | undefined {
  if (!candidate) return undefined
  const db = application.get('DbService').getDb()
  const head = messageId ?? getAgentSessionHead(db, sessionId)
  if (!head) return undefined
  const existing = inspectTurnBranchTx(db, sessionId, head, 'claude-code').branchContext?.row
  if (!existing || existing.status === 'reclaimable') return undefined
  if (existing.runtimeKind !== 'claude-code' || (existing.runtimeMeta?.configDir ?? null) !== (configDir || null))
    return undefined
  return existing.nativeThreadId === candidate ? candidate : undefined
}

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
    const view = inspectTurnBranchTx(
      tx,
      sessionId,
      messageId ?? getAgentSessionHead(tx, sessionId) ?? root,
      'claude-code'
    )
    const existing = view.branchContext?.row
    const normalizedConfigDir = configDir || null
    if (
      existing &&
      existing.status !== 'reclaimable' &&
      existing.runtimeKind === 'claude-code' &&
      (existing.runtimeMeta?.configDir ?? null) === normalizedConfigDir
    ) {
      if (opening || !nativeId || existing.nativeThreadId === nativeId) {
        return existing
      }
    }
    const plan = resolveExecutionTransition({
      target: {
        kind: 'claude-code',
        agentId: '',
        agentUpdatedAt: '',
        claudeConfigDir: normalizedConfigDir
      },
      branchContext: view.branchContext,
      branchHead: view.settledHead,
      hasVisibleHistory: view.hasVisibleHistory
    })
    const cutoff =
      plan.kind === 'create_fresh' &&
      plan.handoffCutoffMessageId &&
      (Boolean(view.branchContext) || !nativeId || opening)
        ? plan.handoffCutoffMessageId
        : opening && !nativeId && view.hasVisibleHistory
          ? view.settledHead
          : null
    const boundImmediately = Boolean(db && nativeId)
    return contexts.reserveBranchTx(tx, {
      sessionId,
      runtimeKind: 'claude-code',
      runtimeMeta: normalizedConfigDir ? { configDir: normalizedConfigDir } : null,
      nativeThreadId: nativeId ?? uuid(),
      status: boundImmediately ? 'active' : 'pending',
      handoffCutoffMessageId: cutoff,
      handoffStatus: cutoff ? 'pending' : 'none',
      projectionState: cutoff || (opening && !nativeId) ? { referenceHistory: true } : undefined
    })
  }
  return db ? reserve(db) : application.get('DbService').withWriteTx(reserve)
}

export function rebuildClaudeBranch(context: AgentSessionContextRow, messageId?: string): AgentSessionContextRow {
  const { reserved, detached } = application.get('DbService').withWriteTx((tx) => {
    const anchor = messageId ?? getAgentSessionHead(tx, context.sessionId)
    const view = anchor ? inspectTurnBranchTx(tx, context.sessionId, anchor, 'claude-code') : undefined
    const cutoff = view?.hasVisibleHistory ? view.settledHead : null
    return contexts.rebuildFileBranchTx(tx, context, cutoff)
  })
  if (detached) contexts.notifyReclaimable([detached])
  return reserved
}

export function claudeBranchQueryIdentity(context: AgentSessionContextRow, requestedResume?: string) {
  const nativeId = context.nativeThreadId!
  const resume = context.status === 'active' || requestedResume === nativeId ? nativeId : undefined
  return { resume, sessionId: resume ? undefined : context.nativeThreadId! }
}

export function reserveClaudeBranchTx(
  tx: DbOrTx,
  sessionId: string,
  anchor: string,
  nativeId: string,
  configDirOrContextId?: string
) {
  const branch = resolveBranchOwnershipTx(tx, sessionId, anchor, 'claude-code').branchContext?.row
  let source = branch?.runtimeKind === 'claude-code' ? branch : undefined
  if (!source && configDirOrContextId) {
    try {
      const candidate = contexts.contextTx(tx, configDirOrContextId)
      if (candidate.runtimeKind === 'claude-code') source = candidate
    } catch {
      // Caller passed an explicit configDir path rather than a context id.
    }
  }
  const configDir = source ? (source.runtimeMeta?.configDir ?? null) : (configDirOrContextId ?? undefined)
  if (!source && configDir === undefined) {
    throw new Error('Claude edit requires an existing native backend')
  }
  const root = ensureAgentSessionRootTx(tx, sessionId)
  const cutoff = anchor && anchor !== root ? anchor : null
  const reserved = contexts.reserveBranchTx(tx, {
    sessionId,
    runtimeKind: 'claude-code',
    runtimeMeta: configDir ? { configDir } : null,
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
