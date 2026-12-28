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
  planSessionTransition,
  resolveBranchContextAllocationTx,
  resolveBranchOwnershipTx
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
  const view = head && inspectTurnBranchTx(db, sessionId, head, 'claude-code')
  if (view && view.kind === 'reserved_pending' && view.branchContext.row.status === 'pending') return undefined
  const resume = resolveClaudeResumeToken(sessionId, configDir, head ?? undefined)
  if (resume || !candidate || !view || view.branchContext || view.hasVisibleHistory) return resume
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
  if (!existing || existing.status === 'reclaimable' || existing.projectionState?.nativePrefixDiverged) return undefined
  if (existing.runtimeKind !== 'claude-code' || (existing.runtimeMeta?.configDir ?? null) !== (configDir || null))
    return undefined
  return existing.nativeThreadId === candidate ? candidate : undefined
}

export function resolveClaudeResumeToken(
  sessionId: string,
  configDir: string,
  branchHead?: string
): string | undefined {
  const { plan } = planSessionTransition(
    sessionId,
    { kind: 'claude-code', claudeConfigDir: configDir || null },
    branchHead
  )
  return plan.kind === 'reuse' || plan.kind === 'resume_with_delta' ? plan.context.nativeThreadId : undefined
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
    const normalizedConfigDir = configDir || null
    const allocation = resolveBranchContextAllocationTx(
      tx,
      sessionId,
      { kind: 'claude-code', claudeConfigDir: normalizedConfigDir },
      messageId ?? getAgentSessionHead(tx, sessionId) ?? root,
      { canReuse: (row) => opening || !nativeId || !row.nativeThreadId || row.nativeThreadId === nativeId }
    )
    if (allocation.kind === 'reuse') {
      return allocation.context
    }
    const cutoff =
      allocation.cutoffMessageId && (Boolean(allocation.branchContext) || !nativeId || opening)
        ? allocation.cutoffMessageId
        : opening && !nativeId && allocation.hasVisibleHistory
          ? allocation.preTurnBranchHead
          : null
    const boundImmediately = Boolean(db && nativeId)
    return contexts.reserveBranchTx(tx, {
      sessionId,
      runtimeKind: 'claude-code',
      runtimeMeta: normalizedConfigDir ? { configDir: normalizedConfigDir } : null,
      nativeThreadId: nativeId ?? uuid(),
      status: boundImmediately ? 'active' : 'pending',
      handoffCutoffMessageId: cutoff,
      handoffStatus: cutoff ? 'pending' : 'none'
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
  configDirOrContextId?: string,
  fallbackConfigDir?: string | null
) {
  const branch = resolveBranchOwnershipTx(tx, sessionId, anchor, 'claude-code').branchContext?.row
  let source = branch?.runtimeKind === 'claude-code' ? branch : undefined
  let lookedUpContext = false
  if (!source && configDirOrContextId) {
    try {
      const candidate = contexts.contextTx(tx, configDirOrContextId)
      lookedUpContext = true
      if (candidate.runtimeKind === 'claude-code') source = candidate
    } catch {
      // Caller passed an explicit configDir path rather than a context id.
    }
  }
  const configDir =
    fallbackConfigDir !== undefined
      ? fallbackConfigDir
      : source
        ? (source.runtimeMeta?.configDir ?? null)
        : configDirOrContextId && !lookedUpContext
          ? configDirOrContextId
          : application.getPath('feature.agents.claude.root')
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
