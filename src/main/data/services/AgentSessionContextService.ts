import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { v4 as uuid } from 'uuid'
import * as z from 'zod'

import { application } from '@application'
import { agentDurableStoreTable as durableStores, type AgentDurableStoreRow } from '@data/db/schemas/agentDurableStore'
import { agentSessionTable as sessions } from '@data/db/schemas/agentSession'
import {
  agentSessionContextTable as contexts,
  type AgentSessionContextRow,
  type AgentSessionContextRuntimeKind,
  type AgentSessionProjectionState,
  type ClaudeCodeReplayEntry
} from '@data/db/schemas/agentSessionContext'
import { agentSessionContextCheckpointTable as contextCheckpoints } from '@data/db/schemas/agentSessionContextCheckpoint'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { MessageSnapshotSchema, type MessageSnapshot } from '@shared/data/types/message'

import { RuntimeForkAnchorSchema, type RuntimeForkAnchor } from './agentSessionForkContract'
import { getAgentSessionHead } from './agentSessionMessageTree'
import { agentSessionService } from './AgentSessionService'

export interface DurableStoreRetentionInput {
  readonly messageId: string
  readonly nativeInputId: string | null
  readonly locallyHandled: boolean
}

export interface DurableStoreRetentionCheckpoint {
  readonly messageId: string
  readonly checkpoint: unknown
}

export interface DurableStoreRetentionContext {
  readonly id: string
  readonly sessionId: string
  readonly sessionDeleted: boolean
  readonly parentContextId: string | null
  readonly status: 'pending' | 'active'
  readonly nativeThreadId: string | null
  readonly isSelectableHead: boolean
  readonly survivingInputs: readonly DurableStoreRetentionInput[]
  readonly checkpoints: readonly DurableStoreRetentionCheckpoint[]
}

export interface DurableStoreRetentionSnapshot {
  readonly durableStoreId: string
  readonly contexts: readonly DurableStoreRetentionContext[]
}

export interface RootProjectionCheckpoint {
  contextId: string
  root: NonNullable<AgentSessionProjectionState['root']>
}

export interface BranchContextRow {
  readonly row: AgentSessionContextRow
  readonly durableStore?: AgentDurableStoreRow
}

export interface BranchContextResolution {
  readonly branchContext: BranchContextRow | undefined
  readonly hasVisibleHistory: boolean
}

export interface BranchContextTarget {
  readonly runtimeKind: AgentSessionContextRuntimeKind
  readonly localProviderId?: string | null
  readonly configDir?: string | null
}

export interface BranchContextsResolution {
  readonly latestContext: BranchContextRow | undefined
  readonly matchingActiveContext: BranchContextRow | undefined
  readonly lastSeenMessageId: string | null
  readonly deltaMessageCount: number
  readonly hasDivergedOutsideBranch: boolean
  readonly hasVisibleHistory: boolean
  readonly lastCommittedAgent: MessageSnapshot | null
  readonly targetRetiredByCompaction?: boolean
}

export interface ActivateContextResult {
  readonly activated: AgentSessionContextRow
  readonly superseded: readonly AgentSessionContextRow[]
}

export type ReclaimableObserver = (contexts: readonly AgentSessionContextRow[]) => void

interface BranchPathRow {
  id: string
  role: string
  status: string
  contextId: string | null
  inputContextId: string | null
  locallyHandled: number
  handoffSuppressed: number
  deliveryStatus: string | null
  messageSnapshot: string | null
  staleResumeReset: number | null
  depth: number
  stopHere: number
  manualCompaction: number
  compactionOwnerContextId: string | null
}

interface BranchPathChunkRow extends BranchPathRow {
  parentId: string | null
}

const LooseMessageSnapshotSchema = z.object(MessageSnapshotSchema.shape)

function parseMessageSnapshot(raw: string | null): MessageSnapshot | null {
  if (!raw) return null
  try {
    const parsed = LooseMessageSnapshotSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function stripThreadPromptMeta(meta: AgentSessionContextRow['runtimeMeta']): AgentSessionContextRow['runtimeMeta'] {
  if (!meta) return null
  const { injectedPromptHash: _dropped, ...rest } = meta
  return Object.keys(rest).length > 0 ? rest : null
}

class AgentSessionContextService {
  private reclaimableObserver?: ReclaimableObserver

  setReclaimableObserver(observer: ReclaimableObserver | undefined): void {
    this.reclaimableObserver = observer
  }

  resolveBranchContext(
    sessionId: string,
    branchHeadId: string,
    preferredKind?: AgentSessionContextRuntimeKind
  ): BranchContextResolution {
    return this.resolveBranchContextTx(application.get('DbService').getDb(), sessionId, branchHeadId, preferredKind)
  }

  /** Walk backward from `branchHeadId` stopping at root or `data-clear` to locate message-owned `context_id`. */
  resolveBranchContextTx(
    tx: DbOrTx,
    sessionId: string,
    branchHeadId: string,
    preferredKind?: AgentSessionContextRuntimeKind
  ): BranchContextResolution {
    const sessionContexts = tx.select().from(contexts).where(eq(contexts.sessionId, sessionId)).all()
    const byId = new Map(sessionContexts.map((row) => [row.id, row]))
    const rank = (ctx: AgentSessionContextRow) =>
      (preferredKind && ctx.runtimeKind === preferredKind ? 0 : 2) + (ctx.status === 'active' ? 0 : 1)
    const compareCandidates = (a: AgentSessionContextRow, b: AgentSessionContextRow) =>
      rank(a) - rank(b) || b.createdAt - a.createdAt || b.id.localeCompare(a.id)
    const handoffByMessageId = new Map<string, AgentSessionContextRow[]>()
    let hasLiveContext = false
    let hasActivePreferred = false
    for (const ctx of sessionContexts) {
      if (ctx.status !== 'reclaimable') {
        hasLiveContext = true
        if (preferredKind && ctx.status === 'active' && ctx.runtimeKind === preferredKind) {
          hasActivePreferred = true
        }
      }
      if (ctx.parentContextId !== null || ctx.status === 'reclaimable' || ctx.handoffCutoffMessageId === null) {
        continue
      }
      const bucket = handoffByMessageId.get(ctx.handoffCutoffMessageId)
      if (bucket) bucket.push(ctx)
      else handoffByMessageId.set(ctx.handoffCutoffMessageId, [ctx])
    }
    for (const bucket of handoffByMessageId.values()) bucket.sort(compareCandidates)

    const ordered: AgentSessionContextRow[] = []
    const seenIds = new Set<string>()
    let matchingActivePreferred: AgentSessionContextRow | undefined
    const pushCandidate = (candidate: AgentSessionContextRow | undefined) => {
      if (!candidate || candidate.status === 'reclaimable' || seenIds.has(candidate.id)) return
      seenIds.add(candidate.id)
      ordered.push(candidate)
      if (
        ordered.length > 1 &&
        !matchingActivePreferred &&
        preferredKind &&
        candidate.status === 'active' &&
        candidate.runtimeKind === preferredKind
      ) {
        matchingActivePreferred = candidate
      }
    }

    const canStopEarly = () => {
      if (!hasVisibleHistory) return false
      if (!hasLiveContext) return true
      if (ordered.length === 0) return false
      const first = ordered[0]
      if (first.status === 'pending' && preferredKind && first.runtimeKind !== preferredKind && hasActivePreferred) {
        return matchingActivePreferred !== undefined
      }
      return true
    }

    let hasVisibleHistory = false
    let resetFound = false
    let sawAnyRow = false
    let startId: string | null = branchHeadId
    let chunkSize = 16
    const visited = new Set<string>()

    // Walk in bounded chunks so long sessions resolve the nearest branch context in O(1) without walking to root.
    while (startId && !visited.has(startId)) {
      const chunk = tx.all<{
        id: string
        parentId: string | null
        role: string
        contextId: string | null
        inputContextId: string | null
        stopHere: number
        staleResumeReset: number | null
      }>(sql`
        WITH RECURSIVE path(id, parent_id, role, context_id, input_context_id, depth, stop_here, stale_resume_reset) AS (
          SELECT
            m.id,
            m.parent_id,
            m.role,
            m.context_id,
            m.input_context_id,
            0,
            CASE WHEN m.role = 'root' OR EXISTS (
              SELECT 1 FROM agent_session_message_part p WHERE p.message_id = m.id AND p.type = 'data-clear'
            ) THEN 1 ELSE 0 END,
            CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.staleResumeReset') END
          FROM agent_session_message m
          WHERE m.session_id = ${sessionId} AND m.id = ${startId}
          UNION ALL
          SELECT
            parent.id,
            parent.parent_id,
            parent.role,
            parent.context_id,
            parent.input_context_id,
            path.depth + 1,
            CASE WHEN parent.role = 'root' OR EXISTS (
              SELECT 1 FROM agent_session_message_part p WHERE p.message_id = parent.id AND p.type = 'data-clear'
            ) THEN 1 ELSE 0 END,
            CASE WHEN json_valid(parent.data) THEN json_extract(parent.data, '$.staleResumeReset') END
          FROM path
          JOIN agent_session_message parent ON parent.session_id = ${sessionId} AND parent.id = path.parent_id
          WHERE path.stop_here = 0 AND path.parent_id IS NOT NULL AND path.depth < ${chunkSize - 1}
        )
        SELECT id, parent_id AS parentId, role, context_id AS contextId, input_context_id AS inputContextId, stop_here AS stopHere, stale_resume_reset AS staleResumeReset
        FROM path
        ORDER BY depth ASC
      `)

      if (chunk.length === 0) break
      sawAnyRow = true
      let nextStart: string | null = null
      let stopped = false
      for (const row of chunk) {
        if (visited.has(row.id)) {
          stopped = true
          break
        }
        visited.add(row.id)
        if (row.stopHere === 0 && (row.role === 'user' || row.role === 'assistant')) {
          hasVisibleHistory = true
        }
        for (const ctx of handoffByMessageId.get(row.id) ?? []) pushCandidate(ctx)
        if (row.contextId) pushCandidate(byId.get(row.contextId))
        if (row.inputContextId) pushCandidate(byId.get(row.inputContextId))
        if (row.staleResumeReset) {
          // Stale-resume reset boundary (#23421, #23519): the failed branch
          // reconnects fresh instead of falling back to a healthy ancestor,
          // while sibling branches (whose paths exclude the boundary row)
          // keep theirs. Truncate the walk at the most recent reset — this
          // row's own candidates above still count.
          resetFound = true
          stopped = true
          break
        }
        if (row.stopHere !== 0 || row.parentId === null) {
          stopped = true
          break
        }
        nextStart = row.parentId
        if (canStopEarly()) {
          startId = nextStart
          stopped = true
          break
        }
      }
      if (stopped || !nextStart) break
      startId = nextStart
      chunkSize = Math.min(chunkSize * 8, 4096)
    }

    let contextRow: AgentSessionContextRow | undefined
    if (sawAnyRow) {
      // When a stale-reset boundary truncates the path, do not fall back to
      // unattached root bindings: the failed branch must go fresh, while
      // siblings (no truncation) still resolve to the retained root.
      if (ordered.length === 0 && !resetFound) {
        const unattached = this.findUnattachedRootContextsTx(tx, sessionId, sessionContexts).sort(compareCandidates)
        for (const ctx of unattached) pushCandidate(ctx)
      }
      contextRow = ordered[0]
      if (contextRow?.status === 'pending' && preferredKind && contextRow.runtimeKind !== preferredKind) {
        const matchingActive = ordered.slice(1).find((c) => c.status === 'active' && c.runtimeKind === preferredKind)
        if (matchingActive) contextRow = matchingActive
      }
    }

    return {
      branchContext: this.toBranchContextRowTx(tx, contextRow),
      hasVisibleHistory
    }
  }

  resolveBranchContexts(
    sessionId: string,
    branchHeadId: string,
    target: BranchContextTarget
  ): BranchContextsResolution {
    return this.resolveBranchContextsTx(application.get('DbService').getDb(), sessionId, branchHeadId, target)
  }

  /** Walk backward in bounded chunks to find the latest settled author snapshot on the branch. */
  findLastCommittedAgentTx(tx: DbOrTx, sessionId: string, branchHeadId: string): MessageSnapshot | null {
    let fallbackUserSnapshot: MessageSnapshot | null = null
    let startId: string | null = branchHeadId
    let chunkSize = 16
    const visited = new Set<string>()
    while (startId && !visited.has(startId)) {
      const chunk = this.readBranchPathChunkTx(tx, sessionId, startId, chunkSize)
      if (chunk.length === 0) break
      let nextStart: string | null = null
      let stopped = false
      for (const row of chunk) {
        if (visited.has(row.id)) {
          stopped = true
          break
        }
        visited.add(row.id)
        if (this.isSettledVisibleRow(row)) {
          const snapshot = parseMessageSnapshot(row.messageSnapshot)
          if (snapshot) {
            if (row.role === 'assistant') return snapshot
            if (row.role === 'user' && fallbackUserSnapshot === null) {
              fallbackUserSnapshot = snapshot
            }
          }
        }
        if (row.stopHere !== 0 || row.parentId === null) {
          stopped = true
          break
        }
        nextStart = row.parentId
      }
      if (stopped || !nextStart) break
      startId = nextStart
      chunkSize = Math.min(chunkSize * 8, 4096)
    }
    return fallbackUserSnapshot
  }

  /**
   * Resolve both the branch's latest context and the target backend's retained active context,
   * along with delta count, cross-branch divergence, and last committed author snapshot.
   */
  resolveBranchContextsTx(
    tx: DbOrTx,
    sessionId: string,
    branchHeadId: string,
    target: BranchContextTarget
  ): BranchContextsResolution {
    const sessionContexts = tx.select().from(contexts).where(eq(contexts.sessionId, sessionId)).all()
    const byId = new Map(sessionContexts.map((row) => [row.id, row]))
    const compareRecency = (a: AgentSessionContextRow, b: AgentSessionContextRow) =>
      b.createdAt - a.createdAt || b.id.localeCompare(a.id)

    const handoffByMessageId = new Map<string, AgentSessionContextRow[]>()
    let hasLiveContext = false
    let hasMatchingActiveCandidate = false
    for (const ctx of sessionContexts) {
      if (ctx.status !== 'reclaimable') {
        hasLiveContext = true
        if (ctx.status === 'active' && this.matchesBackendTuple(ctx, target)) {
          hasMatchingActiveCandidate = true
        }
      }
      if (ctx.parentContextId !== null || ctx.status === 'reclaimable' || ctx.handoffCutoffMessageId === null) {
        continue
      }
      const bucket = handoffByMessageId.get(ctx.handoffCutoffMessageId)
      if (bucket) bucket.push(ctx)
      else handoffByMessageId.set(ctx.handoffCutoffMessageId, [ctx])
    }
    for (const bucket of handoffByMessageId.values()) bucket.sort(compareRecency)

    const pathRows: BranchPathRow[] = []
    const visited = new Set<string>()
    const ordered: AgentSessionContextRow[] = []
    const seenIds = new Set<string>()
    let matchingActiveRow: AgentSessionContextRow | undefined
    let matchingActiveHasMessages: boolean | undefined
    let lastSeenIdx = -1
    let hasVisibleHistory = false
    let lastAssistantSnapshot: MessageSnapshot | null = null
    let fallbackUserSnapshot: MessageSnapshot | null = null
    let reachedBranchBoundary = false
    let resetFound = false

    const pushCandidate = (candidate: AgentSessionContextRow | undefined) => {
      if (!candidate || candidate.status === 'reclaimable' || seenIds.has(candidate.id)) return
      seenIds.add(candidate.id)
      ordered.push(candidate)
      if (!matchingActiveRow && candidate.status === 'active' && this.matchesBackendTuple(candidate, target)) {
        matchingActiveRow = candidate
      }
    }

    const canStopEarly = () => {
      if (!hasVisibleHistory || lastAssistantSnapshot === null) return false
      if (hasLiveContext && ordered.length === 0) return false
      if (!hasMatchingActiveCandidate) return true
      if (!matchingActiveRow) return false
      if (lastSeenIdx >= 0) return true
      matchingActiveHasMessages ??= this.contextHasAnyMessageTx(tx, sessionId, matchingActiveRow.id)
      return !matchingActiveHasMessages
    }

    let startId: string | null = branchHeadId
    let chunkSize = 16
    while (startId && !visited.has(startId)) {
      const chunk = this.readBranchPathChunkTx(tx, sessionId, startId, chunkSize)
      if (chunk.length === 0) {
        reachedBranchBoundary = true
        break
      }
      let nextStart: string | null = null
      let stopped = false
      for (const row of chunk) {
        if (visited.has(row.id)) {
          reachedBranchBoundary = true
          stopped = true
          break
        }
        visited.add(row.id)
        const idx = pathRows.length
        pathRows.push(row)
        if (row.stopHere === 0 && (row.role === 'user' || row.role === 'assistant')) {
          hasVisibleHistory = true
        }
        if (lastAssistantSnapshot === null && row.handoffSuppressed !== 1 && this.isSettledVisibleRow(row)) {
          const snapshot = parseMessageSnapshot(row.messageSnapshot)
          if (snapshot) {
            if (row.role === 'assistant') lastAssistantSnapshot = snapshot
            else if (row.role === 'user' && fallbackUserSnapshot === null) {
              fallbackUserSnapshot = snapshot
            }
          }
        }
        if (row.handoffSuppressed !== 1) {
          for (const ctx of handoffByMessageId.get(row.id) ?? []) pushCandidate(ctx)
          if (row.contextId) pushCandidate(byId.get(row.contextId))
          if (row.inputContextId) pushCandidate(byId.get(row.inputContextId))
        }
        if (
          lastSeenIdx < 0 &&
          matchingActiveRow &&
          row.stopHere === 0 &&
          row.handoffSuppressed !== 1 &&
          (row.contextId === matchingActiveRow.id || row.inputContextId === matchingActiveRow.id)
        ) {
          lastSeenIdx = idx
          matchingActiveHasMessages = true
        }
        if (row.staleResumeReset) {
          // Stale-resume reset boundary (#23421, #26587 multi-context resolver):
          // truncate at the most recent reset so an ancestor context — including
          // a healthy matching-backend context from before a backend switch
          // (config A -> stale on B -> back to A) — is never resumed on this
          // branch. This row's own candidates above still count, mirroring
          // resolveBranchContextTx; sibling branches exclude the boundary row.
          resetFound = true
          reachedBranchBoundary = true
          stopped = true
          break
        }
        if (row.stopHere !== 0 || row.parentId === null) {
          reachedBranchBoundary = true
          stopped = true
          break
        }
        nextStart = row.parentId
        if (canStopEarly()) {
          startId = nextStart
          stopped = true
          break
        }
      }
      if (stopped || !nextStart) break
      startId = nextStart
      chunkSize = Math.min(chunkSize * 8, 4096)
    }

    if (pathRows.length === 0) {
      return {
        latestContext: undefined,
        matchingActiveContext: undefined,
        lastSeenMessageId: null,
        deltaMessageCount: 0,
        hasDivergedOutsideBranch: false,
        hasVisibleHistory,
        lastCommittedAgent: null
      }
    }

    let candidates = ordered
    // After a stale-reset boundary, do not fall back to unattached roots:
    // they may belong to the pre-reset (pre-switch) configuration.
    if (candidates.length === 0 && !resetFound) {
      candidates = this.findUnattachedRootContextsTx(tx, sessionId, sessionContexts).sort(compareRecency)
    }

    const latestRow = candidates[0]
    matchingActiveRow ??= candidates.find((ctx) => ctx.status === 'active' && this.matchesBackendTuple(ctx, target))
    let targetRetiredByCompaction = false
    if (matchingActiveRow) {
      const scanLimit = lastSeenIdx >= 0 ? lastSeenIdx : pathRows.length
      const resolveCompactionOwner = (compactionIdx: number): string | undefined => {
        const row = pathRows[compactionIdx]
        const direct = row.compactionOwnerContextId ?? row.contextId ?? row.inputContextId
        if (direct) return direct
        for (let j = compactionIdx + 1; j < pathRows.length; j += 1) {
          const candidate = pathRows[j].contextId ?? pathRows[j].inputContextId
          if (candidate) return candidate
        }
        return undefined
      }
      // A completed manual /compact committed by another context strictly after this backend's last
      // turn retires its reuse and resume_with_delta eligibility on this branch while leaving siblings intact.
      for (let k = 0; k < scanLimit; k += 1) {
        if (pathRows[k].manualCompaction !== 1) continue
        const ownerContextId = resolveCompactionOwner(k)
        if (ownerContextId && ownerContextId !== matchingActiveRow.id) {
          matchingActiveRow = undefined
          lastSeenIdx = -1
          targetRetiredByCompaction = true
          break
        }
      }
    }
    const lastSeenMessageId = lastSeenIdx >= 0 ? pathRows[lastSeenIdx].id : null

    let deltaMessageCount = 0
    if (lastSeenIdx > 0) {
      let locallyHandled = false
      let handoffSuppressed = false
      for (let i = lastSeenIdx - 1; i >= 0; i -= 1) {
        const row = pathRows[i]
        if (row.stopHere !== 0) continue
        if (row.role === 'user') {
          locallyHandled = row.locallyHandled === 1
          handoffSuppressed = row.handoffSuppressed === 1
        }
        if (locallyHandled || handoffSuppressed || row.handoffSuppressed === 1 || !this.isSettledVisibleRow(row))
          continue
        deltaMessageCount += 1
      }
    }

    let hasDivergedOutsideBranch = Boolean(matchingActiveRow?.projectionState?.nativePrefixDiverged)
    if (matchingActiveRow && !hasDivergedOutsideBranch && matchingActiveHasMessages !== false) {
      if (!reachedBranchBoundary && this.isLinearUnclearLeafBranchTx(tx, sessionId, branchHeadId)) {
        hasDivergedOutsideBranch = false
      } else {
        let tailStart = startId
        let tailChunkSize = Math.max(chunkSize, 128)
        while (!reachedBranchBoundary && tailStart && !visited.has(tailStart)) {
          const chunk = this.readBranchPathChunkTx(tx, sessionId, tailStart, tailChunkSize)
          if (chunk.length === 0) {
            reachedBranchBoundary = true
            break
          }
          let nextStart: string | null = null
          for (const row of chunk) {
            if (visited.has(row.id)) {
              reachedBranchBoundary = true
              break
            }
            visited.add(row.id)
            if (row.stopHere !== 0 || row.parentId === null) {
              reachedBranchBoundary = true
              break
            }
            nextStart = row.parentId
          }
          if (reachedBranchBoundary || !nextStart) break
          tailStart = nextStart
          tailChunkSize = Math.min(tailChunkSize * 8, 4096)
        }
        const contextMessages = tx
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.sessionId, sessionId),
              sql`(${messages.contextId} = ${matchingActiveRow.id} OR ${messages.inputContextId} = ${matchingActiveRow.id})`
            )
          )
          .all()
        hasDivergedOutsideBranch = contextMessages.some((row) => !visited.has(row.id))
      }
    }

    return {
      latestContext: this.toBranchContextRowTx(tx, latestRow),
      matchingActiveContext: this.toBranchContextRowTx(tx, matchingActiveRow),
      lastSeenMessageId,
      deltaMessageCount,
      hasDivergedOutsideBranch,
      hasVisibleHistory,
      lastCommittedAgent: lastAssistantSnapshot ?? fallbackUserSnapshot,
      ...(targetRetiredByCompaction ? { targetRetiredByCompaction: true } : {})
    }
  }

  /**
   * Check whether a completed manual `/compact` anchor owned by another context appears strictly
   * after `contextId`'s most recent turn on `branchHeadId` (without triggering sibling-divergence checks).
   */
  isContextRetiredByManualCompactionTx(
    tx: DbOrTx,
    sessionId: string,
    branchHeadId: string,
    contextId: string
  ): boolean {
    const pathRows: BranchPathRow[] = []
    const visited = new Set<string>()
    let startId: string | null = branchHeadId
    let chunkSize = 16
    let sawManualCompaction = false
    let contextSeenIdx = -1

    while (startId && !visited.has(startId)) {
      const chunk = this.readBranchPathChunkTx(tx, sessionId, startId, chunkSize)
      if (chunk.length === 0) break
      let nextStart: string | null = null
      let stopped = false
      for (const row of chunk) {
        if (visited.has(row.id)) {
          stopped = true
          break
        }
        visited.add(row.id)
        const idx = pathRows.length
        pathRows.push(row)
        if (row.stopHere === 0 && (row.contextId === contextId || row.inputContextId === contextId)) {
          contextSeenIdx = idx
          // No manual compaction above `contextId`'s latest turn -> cannot be retired.
          if (!sawManualCompaction) return false
          stopped = true
          break
        }
        if (row.manualCompaction === 1) sawManualCompaction = true
        if (row.stopHere !== 0 || row.parentId === null) {
          stopped = true
          break
        }
        nextStart = row.parentId
      }
      if (stopped || !nextStart) break
      startId = nextStart
      chunkSize = Math.min(chunkSize * 8, 4096)
    }

    // A compaction can only retire `contextId` when it is demonstrably newer than a turn owned by `contextId`
    // on this branch; newly reserved post-compaction edit contexts have no turn in `settledHead` and stay valid.
    if (!sawManualCompaction || contextSeenIdx < 0) return false
    const scanLimit = contextSeenIdx
    for (let k = 0; k < scanLimit; k += 1) {
      if (pathRows[k].manualCompaction !== 1) continue
      const row = pathRows[k]
      let ownerContextId: string | undefined =
        row.compactionOwnerContextId ?? row.contextId ?? row.inputContextId ?? undefined
      if (!ownerContextId) {
        for (let j = k + 1; j < pathRows.length; j += 1) {
          const candidate = pathRows[j].contextId ?? pathRows[j].inputContextId
          if (candidate) {
            ownerContextId = candidate
            break
          }
        }
      }
      if (ownerContextId && ownerContextId !== contextId) return true
    }
    return false
  }

  private contextHasAnyMessageTx(tx: DbOrTx, sessionId: string, contextId: string): boolean {
    const hit = tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          sql`(${messages.contextId} = ${contextId} OR ${messages.inputContextId} = ${contextId})`
        )
      )
      .limit(1)
      .get()
    return hit !== undefined
  }

  /**
   * O(1)/index-only proof that `branchHeadId` is the unique leaf of a single linear session
   * with no `/clear` boundary, so every message in the session belongs to its ancestry.
   */
  private isLinearUnclearLeafBranchTx(tx: DbOrTx, sessionId: string, branchHeadId: string): boolean {
    const child = tx.all(
      sql`SELECT 1 FROM agent_session_message WHERE session_id = ${sessionId} AND parent_id = ${branchHeadId} LIMIT 1`
    )
    if (child.length > 0) return false
    const clearPart = tx.all(
      sql`SELECT 1 FROM agent_session_message_part WHERE type = 'data-clear' AND session_id = ${sessionId} LIMIT 1`
    )
    if (clearPart.length > 0) return false
    const branchPoint = tx.all(
      sql`SELECT 1 FROM agent_session_message WHERE session_id = ${sessionId} AND parent_id IS NOT NULL GROUP BY parent_id HAVING COUNT(*) > 1 LIMIT 1`
    )
    return branchPoint.length === 0
  }

  private findUnattachedRootContextsTx(
    tx: DbOrTx,
    sessionId: string,
    sessionContexts: readonly AgentSessionContextRow[]
  ): AgentSessionContextRow[] {
    const attachedRows = tx
      .select({ contextId: messages.contextId, inputContextId: messages.inputContextId })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          sql`(CASE WHEN json_valid(${messages.data}) THEN json_extract(${messages.data}, '$.stagedFollowup') END) IS NULL`
        )
      )
      .all()
    const attachedIds = new Set<string>()
    for (const row of attachedRows) {
      if (row.contextId) attachedIds.add(row.contextId)
      if (row.inputContextId) attachedIds.add(row.inputContextId)
    }
    return sessionContexts.filter(
      (ctx) =>
        ctx.parentContextId === null &&
        ctx.status !== 'reclaimable' &&
        ctx.handoffCutoffMessageId === null &&
        !attachedIds.has(ctx.id)
    )
  }

  /**
   * Mark non-reclaimable contexts as diverged from product history when an edit truncates committed
   * messages out from under a retained native thread.
   */
  markNativePrefixDivergedTx(tx: DbOrTx, sessionId: string, contextIds: readonly string[]): void {
    const uniqueIds = [...new Set(contextIds.filter(Boolean))]
    if (uniqueIds.length === 0) return
    const rows = tx
      .select()
      .from(contexts)
      .where(
        and(eq(contexts.sessionId, sessionId), inArray(contexts.id, uniqueIds), ne(contexts.status, 'reclaimable'))
      )
      .all()
    const now = Date.now()
    for (const row of rows) {
      if (row.projectionState?.nativePrefixDiverged) continue
      tx.update(contexts)
        .set({
          projectionState: { ...row.projectionState, nativePrefixDiverged: true },
          updatedAt: now
        })
        .where(eq(contexts.id, row.id))
        .run()
    }
  }

  private readBranchPathChunkTx(
    tx: DbOrTx,
    sessionId: string,
    startId: string,
    chunkSize: number
  ): BranchPathChunkRow[] {
    return tx.all<BranchPathChunkRow>(sql`
      WITH RECURSIVE path(
        id,
        parent_id,
        role,
        status,
        context_id,
        input_context_id,
        locally_handled,
        handoff_suppressed,
        delivery_status,
        message_snapshot,
        stale_resume_reset,
        depth,
        stop_here,
        manual_compaction,
        compaction_owner_context_id
      ) AS (
        SELECT
          m.id,
          m.parent_id,
          m.role,
          m.status,
          m.context_id,
          m.input_context_id,
          coalesce(CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.locallyHandled') END, 0),
          coalesce(CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.handoffSuppressed') END, 0),
          m.delivery_status,
          m.message_snapshot,
          CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.staleResumeReset') END,
          0,
          CASE WHEN m.role = 'root' OR EXISTS (
            SELECT 1 FROM agent_session_message_part p WHERE p.message_id = m.id AND p.type = 'data-clear'
          ) THEN 1 ELSE 0 END,
          CASE WHEN EXISTS (
            SELECT 1 FROM agent_session_message_part p
            WHERE p.message_id = m.id
              AND p.type = 'data-compaction-anchor'
              AND json_valid(p.payload)
              AND json_extract(p.payload, '$.data.status') = 'done'
              AND json_extract(p.payload, '$.data.trigger') = 'manual'
              AND coalesce(json_extract(p.payload, '$.data.phase'), '') != 'in-loop'
          ) THEN 1 ELSE 0 END,
          (
            SELECT json_extract(p.payload, '$.data.contextId')
            FROM agent_session_message_part p
            WHERE p.message_id = m.id
              AND p.type = 'data-compaction-anchor'
              AND json_valid(p.payload)
              AND json_extract(p.payload, '$.data.status') = 'done'
              AND json_extract(p.payload, '$.data.trigger') = 'manual'
              AND coalesce(json_extract(p.payload, '$.data.phase'), '') != 'in-loop'
              AND typeof(json_extract(p.payload, '$.data.contextId')) = 'text'
            LIMIT 1
          )
        FROM agent_session_message m
        WHERE m.session_id = ${sessionId} AND m.id = ${startId}
        UNION ALL
        SELECT
          parent.id,
          parent.parent_id,
          parent.role,
          parent.status,
          parent.context_id,
          parent.input_context_id,
          coalesce(CASE WHEN json_valid(parent.data) THEN json_extract(parent.data, '$.locallyHandled') END, 0),
          coalesce(CASE WHEN json_valid(parent.data) THEN json_extract(parent.data, '$.handoffSuppressed') END, 0),
          parent.delivery_status,
          parent.message_snapshot,
          CASE WHEN json_valid(parent.data) THEN json_extract(parent.data, '$.staleResumeReset') END,
          path.depth + 1,
          CASE WHEN parent.role = 'root' OR EXISTS (
            SELECT 1 FROM agent_session_message_part p WHERE p.message_id = parent.id AND p.type = 'data-clear'
          ) THEN 1 ELSE 0 END,
          CASE WHEN EXISTS (
            SELECT 1 FROM agent_session_message_part p
            WHERE p.message_id = parent.id
              AND p.type = 'data-compaction-anchor'
              AND json_valid(p.payload)
              AND json_extract(p.payload, '$.data.status') = 'done'
              AND json_extract(p.payload, '$.data.trigger') = 'manual'
              AND coalesce(json_extract(p.payload, '$.data.phase'), '') != 'in-loop'
          ) THEN 1 ELSE 0 END,
          (
            SELECT json_extract(p.payload, '$.data.contextId')
            FROM agent_session_message_part p
            WHERE p.message_id = parent.id
              AND p.type = 'data-compaction-anchor'
              AND json_valid(p.payload)
              AND json_extract(p.payload, '$.data.status') = 'done'
              AND json_extract(p.payload, '$.data.trigger') = 'manual'
              AND coalesce(json_extract(p.payload, '$.data.phase'), '') != 'in-loop'
              AND typeof(json_extract(p.payload, '$.data.contextId')) = 'text'
            LIMIT 1
          )
        FROM path
        JOIN agent_session_message parent ON parent.session_id = ${sessionId} AND parent.id = path.parent_id
        WHERE path.stop_here = 0 AND path.parent_id IS NOT NULL AND path.depth < ${chunkSize - 1}
      )
      SELECT
        id,
        parent_id AS parentId,
        role,
        status,
        context_id AS contextId,
        input_context_id AS inputContextId,
        locally_handled AS locallyHandled,
        handoff_suppressed AS handoffSuppressed,
        delivery_status AS deliveryStatus,
        message_snapshot AS messageSnapshot,
        stale_resume_reset AS staleResumeReset,
        depth,
        stop_here AS stopHere,
        manual_compaction AS manualCompaction,
        compaction_owner_context_id AS compactionOwnerContextId
      FROM path
      ORDER BY depth ASC
    `)
  }

  private toBranchContextRowTx(
    tx: DbOrTx,
    contextRow: AgentSessionContextRow | undefined
  ): BranchContextRow | undefined {
    if (!contextRow) return undefined
    const durableStore = contextRow.durableStoreId ? this.durableStoreTx(tx, contextRow.durableStoreId) : undefined
    return {
      row: contextRow,
      ...(durableStore ? { durableStore } : {})
    }
  }

  private matchesBackendTuple(row: AgentSessionContextRow, target: BranchContextTarget): boolean {
    if (row.runtimeKind !== target.runtimeKind) return false
    if (row.runtimeKind === 'local' && (row.localProviderId ?? null) !== (target.localProviderId ?? null)) {
      return false
    }
    if (row.runtimeKind === 'claude-code' && (row.runtimeMeta?.configDir ?? null) !== (target.configDir ?? null)) {
      return false
    }
    return true
  }

  private isSettledVisibleRow(row: Pick<BranchPathRow, 'stopHere' | 'role' | 'status' | 'deliveryStatus'>): boolean {
    return (
      row.stopHere === 0 &&
      (row.role === 'user' || row.role === 'assistant') &&
      row.status !== 'pending' &&
      row.status !== 'streaming' &&
      (!row.deliveryStatus || row.deliveryStatus === 'consumed')
    )
  }

  /** Claude resume matches the context's config directory even when the turn has no fork checkpoint. */
  relocateWorkspaceContextsTx(tx: DbOrTx, workspaceId: string, oldDataRoot: string): void {
    const oldConfigDir = path.join(oldDataRoot, '.claude')
    const newConfigDir = application.getPath('feature.agents.claude.root')
    tx.update(contexts)
      .set({
        runtimeMeta: sql`json_set(${contexts.runtimeMeta}, '$.configDir', ${newConfigDir})`,
        updatedAt: contexts.updatedAt
      })
      .where(
        and(
          eq(contexts.runtimeKind, 'claude-code'),
          inArray(
            contexts.sessionId,
            tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.workspaceId, workspaceId))
          ),
          sql`json_extract(${contexts.runtimeMeta}, '$.configDir') = ${oldConfigDir}`
        )
      )
      .run()
  }

  saveCheckpointTx(tx: DbOrTx, contextId: string, messageId: string, checkpoint: RuntimeForkAnchor | unknown): void {
    const now = Date.now()
    tx.insert(contextCheckpoints)
      .values({ contextId, messageId, checkpoint, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [contextCheckpoints.contextId, contextCheckpoints.messageId],
        set: { checkpoint, updatedAt: now }
      })
      .run()
  }

  saveCheckpointsTx(
    tx: DbOrTx,
    contextId: string,
    entries: ReadonlyArray<{ messageId: string; checkpoint: RuntimeForkAnchor | unknown }>
  ): void {
    for (const entry of entries) {
      this.saveCheckpointTx(tx, contextId, entry.messageId, entry.checkpoint)
    }
  }

  readCheckpointTx(tx: DbOrTx, contextId: string, messageId: string): unknown {
    return tx
      .select({ checkpoint: contextCheckpoints.checkpoint })
      .from(contextCheckpoints)
      .where(and(eq(contextCheckpoints.contextId, contextId), eq(contextCheckpoints.messageId, messageId)))
      .get()?.checkpoint
  }

  listCheckpointsForContextTx(tx: DbOrTx, contextId: string): Map<string, unknown> {
    return new Map(
      tx
        .select({ messageId: contextCheckpoints.messageId, checkpoint: contextCheckpoints.checkpoint })
        .from(contextCheckpoints)
        .where(eq(contextCheckpoints.contextId, contextId))
        .all()
        .map((row) => [row.messageId, row.checkpoint])
    )
  }

  listCheckpointsBySessionTx(tx: DbOrTx, sessionId: string) {
    return tx
      .select({
        contextId: contextCheckpoints.contextId,
        messageId: contextCheckpoints.messageId,
        checkpoint: contextCheckpoints.checkpoint,
        contextStatus: contexts.status,
        runtimeKind: contexts.runtimeKind,
        durableStoreId: contexts.durableStoreId
      })
      .from(contextCheckpoints)
      .innerJoin(contexts, eq(contexts.id, contextCheckpoints.contextId))
      .where(eq(contexts.sessionId, sessionId))
      .all()
  }

  listCheckpointsByMessagesTx(tx: DbOrTx, sessionId: string, messageIds: readonly string[]) {
    if (messageIds.length === 0) return []
    const rows: Array<{
      contextId: string
      messageId: string
      checkpoint: unknown
      contextStatus: AgentSessionContextRow['status']
      runtimeKind: AgentSessionContextRow['runtimeKind']
      durableStoreId: string | null
    }> = []
    for (let i = 0; i < messageIds.length; i += 500) {
      rows.push(
        ...tx
          .select({
            contextId: contextCheckpoints.contextId,
            messageId: contextCheckpoints.messageId,
            checkpoint: contextCheckpoints.checkpoint,
            contextStatus: contexts.status,
            runtimeKind: contexts.runtimeKind,
            durableStoreId: contexts.durableStoreId
          })
          .from(contextCheckpoints)
          .innerJoin(contexts, eq(contexts.id, contextCheckpoints.contextId))
          .where(
            and(eq(contexts.sessionId, sessionId), inArray(contextCheckpoints.messageId, messageIds.slice(i, i + 500)))
          )
          .all()
      )
    }
    return rows
  }

  activateContextTx(
    tx: DbOrTx,
    contextId: string,
    nativeThreadId: string,
    options: { supersedeSession?: boolean } = {}
  ): ActivateContextResult {
    if (!nativeThreadId.trim()) throw new Error('Native thread identity is empty')
    const row = this.contextTx(tx, contextId)
    if (row.nativeThreadId && row.nativeThreadId !== nativeThreadId) {
      throw new Error('Native context identity cannot change')
    }
    const now = Date.now()
    const activated = tx
      .update(contexts)
      .set({
        nativeThreadId,
        status: 'active',
        ...(row.handoffStatus === 'pending' ? { handoffStatus: 'delivered' as const } : {}),
        updatedAt: now
      })
      .where(eq(contexts.id, contextId))
      .returning()
      .get()

    const shouldSupersede = options.supersedeSession ?? row.parentContextId === null
    if (!shouldSupersede) return { activated, superseded: [] }

    return { activated, superseded: this.supersedeUnreferencedSameBackendRootsTx(tx, row, now) }
  }

  private isRootContextReferencedTx(tx: DbOrTx, sessionId: string, contextId: string): boolean {
    const hasMessages = tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.contextId, contextId)))
      .limit(1)
      .get()
    if (hasMessages) return true
    const hasInputs = tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.inputContextId, contextId)))
      .limit(1)
      .get()
    if (hasInputs) return true
    const hasActiveChild = tx
      .select({ id: contexts.id })
      .from(contexts)
      .where(and(eq(contexts.parentContextId, contextId), ne(contexts.status, 'reclaimable')))
      .limit(1)
      .get()
    return hasActiveChild !== undefined
  }

  private supersedeUnreferencedSameBackendRootsTx(
    tx: DbOrTx,
    row: AgentSessionContextRow,
    now: number
  ): AgentSessionContextRow[] {
    const candidates = tx
      .select()
      .from(contexts)
      .where(
        and(
          eq(contexts.sessionId, row.sessionId),
          isNull(contexts.parentContextId),
          ne(contexts.id, row.id),
          ne(contexts.status, 'reclaimable')
        )
      )
      .all()
    const target: BranchContextTarget = {
      runtimeKind: row.runtimeKind,
      localProviderId: row.localProviderId,
      configDir: row.runtimeMeta?.configDir ?? null
    }
    const reclaimableIds = candidates
      .filter(
        (candidate) =>
          this.matchesBackendTuple(candidate, target) &&
          !(row.durableStoreId && candidate.durableStoreId === row.durableStoreId) &&
          !(
            candidate.handoffCutoffMessageId !== null && candidate.handoffCutoffMessageId !== row.handoffCutoffMessageId
          ) &&
          !this.isRootContextReferencedTx(tx, row.sessionId, candidate.id)
      )
      .map((candidate) => candidate.id)
    if (reclaimableIds.length === 0) return []

    return tx
      .update(contexts)
      .set({
        status: 'reclaimable',
        handoffStatus: 'none',
        handoffCutoffMessageId: null,
        updatedAt: now
      })
      .where(inArray(contexts.id, reclaimableIds))
      .returning()
      .all()
  }

  markReclaimableTx(tx: DbOrTx, contextId: string): AgentSessionContextRow {
    const row = this.contextTx(tx, contextId)
    return tx
      .update(contexts)
      .set({
        status: 'reclaimable',
        handoffStatus: 'none',
        handoffCutoffMessageId: null,
        updatedAt: Date.now()
      })
      .where(eq(contexts.id, row.id))
      .returning()
      .get()
  }

  markOrphanedSessionContextsReclaimableTx(tx: DbOrTx, sessionId: string): AgentSessionContextRow[] {
    const candidates = tx
      .select()
      .from(contexts)
      .where(
        and(
          eq(contexts.sessionId, sessionId),
          isNull(contexts.parentContextId),
          ne(contexts.status, 'reclaimable'),
          sql`NOT EXISTS (
            SELECT 1 FROM ${messages}
            WHERE ${messages.sessionId} = ${sessionId} AND ${messages.contextId} = ${contexts.id}
          )`,
          sql`NOT EXISTS (
            SELECT 1 FROM ${messages}
            WHERE ${messages.sessionId} = ${sessionId} AND ${messages.inputContextId} = ${contexts.id}
          )`,
          sql`NOT EXISTS (
            SELECT 1 FROM agent_session_context child
            WHERE child.parent_context_id = ${contexts.id} AND child.status != 'reclaimable'
          )`
        )
      )
      .all()
    if (candidates.length === 0) return []
    return candidates.map((candidate) => this.markReclaimableTx(tx, candidate.id))
  }

  readDurableStoreRetentionTx(tx: DbOrTx, durableStoreId: string): DurableStoreRetentionSnapshot {
    const claims = tx
      .select({ context: contexts, deletedAt: sessions.deletedAt, activeNodeId: sessions.activeNodeId })
      .from(contexts)
      .innerJoin(sessions, eq(sessions.id, contexts.sessionId))
      .where(and(eq(contexts.durableStoreId, durableStoreId), inArray(contexts.status, ['pending', 'active'])))
      .orderBy(contexts.id)
      .all()
    const selectable = new Set<string>()
    const visited = new Set<string>()
    for (const {
      context: { sessionId },
      activeNodeId
    } of claims) {
      if (visited.has(sessionId)) continue
      visited.add(sessionId)
      const leaves = tx.all<{ id: string }>(sql`
        SELECT m.id FROM agent_session_message m
        WHERE m.session_id = ${sessionId}
        AND (CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.stagedFollowup') END) IS NULL
        AND NOT EXISTS (SELECT 1 FROM agent_session_message child
          WHERE child.parent_id = m.id AND child.session_id = m.session_id
          AND (CASE WHEN json_valid(child.data) THEN json_extract(child.data, '$.stagedFollowup') END) IS NULL)
      `)
      const heads = new Set(leaves.map((row) => row.id))
      if (activeNodeId) heads.add(activeNodeId)
      for (const head of heads) {
        for (const kind of [undefined, 'pi-durable'] as const) {
          const selected = this.resolveBranchContextTx(tx, sessionId, head, kind).branchContext
          if (selected) selectable.add(selected.row.id)
        }
        const retainedPi = this.resolveBranchContextsTx(tx, sessionId, head, { runtimeKind: 'pi-durable' })
        if (
          retainedPi.latestContext?.row.runtimeKind !== 'pi-durable' &&
          retainedPi.matchingActiveContext &&
          !retainedPi.hasDivergedOutsideBranch
        ) {
          selectable.add(retainedPi.matchingActiveContext.row.id)
        }
      }
    }
    return {
      durableStoreId,
      contexts: claims.map(({ context, deletedAt }) => {
        const { id, sessionId, parentContextId, nativeThreadId, status } = context
        if (status === 'reclaimable') throw new Error('Unexpected reclaimable context')
        return {
          id,
          sessionId,
          parentContextId,
          nativeThreadId,
          status,
          sessionDeleted: deletedAt !== null,
          isSelectableHead: selectable.has(id) || context.handoffStatus === 'pending',
          survivingInputs: tx
            .select({
              messageId: messages.id,
              nativeInputId: messages.nativeInputId,
              locallyHandled:
                sql<boolean>`coalesce(CASE WHEN json_valid(${messages.data}) THEN json_extract(${messages.data}, '$.locallyHandled') END, 0) != 0`.mapWith(
                  Boolean
                )
            })
            .from(messages)
            .where(and(eq(messages.inputContextId, id), eq(messages.role, 'user')))
            .orderBy(messages.id)
            .all(),
          checkpoints: tx
            .select({ messageId: contextCheckpoints.messageId, checkpoint: contextCheckpoints.checkpoint })
            .from(contextCheckpoints)
            .where(eq(contextCheckpoints.contextId, id))
            .orderBy(contextCheckpoints.messageId)
            .all()
        }
      })
    }
  }

  swapDurableStoreFileNameTx(
    tx: DbOrTx,
    durableStoreId: string,
    expectedFileName: string,
    newFileName: string
  ): boolean {
    if (!/^[a-zA-Z0-9_-]+\.sqlite$/.test(newFileName)) throw new Error('Invalid durable store file name')
    return (
      tx
        .update(durableStores)
        .set({ fileName: newFileName, updatedAt: Date.now() })
        .where(
          and(
            eq(durableStores.id, durableStoreId),
            eq(durableStores.fileName, expectedFileName),
            eq(durableStores.state, 'bound'),
            eq(durableStores.needsRecoveryCheck, false)
          )
        )
        .run().changes === 1
    )
  }

  listDurableStoreFileNames(): string[] {
    return application
      .get('DbService')
      .getDb()
      .select({ fileName: durableStores.fileName })
      .from(durableStores)
      .all()
      .map((row) => row.fileName)
  }

  listCompactionCandidateStoreIds(): string[] {
    return application
      .get('DbService')
      .getDb()
      .select({ id: durableStores.id })
      .from(durableStores)
      .where(
        and(
          eq(durableStores.state, 'bound'),
          eq(durableStores.needsRecoveryCheck, false),
          sql`EXISTS (SELECT 1 FROM agent_session_context c WHERE c.durable_store_id = ${durableStores.id}
        AND c.status IN ('pending','active'))`
        )
      )
      .orderBy(durableStores.id)
      .all()
      .map((row) => row.id)
  }

  isDurableStoreClaimed(durableStoreId: string): boolean {
    const activeClaim = application
      .get('DbService')
      .getDb()
      .select({ id: contexts.id })
      .from(contexts)
      .where(and(eq(contexts.durableStoreId, durableStoreId), inArray(contexts.status, ['pending', 'active'])))
      .limit(1)
      .get()
    return activeClaim !== undefined
  }

  isDurableStoreReferenced(durableStoreId: string): boolean {
    const reference = application
      .get('DbService')
      .getDb()
      .select({ id: contexts.id })
      .from(contexts)
      .where(eq(contexts.durableStoreId, durableStoreId))
      .limit(1)
      .get()
    return reference !== undefined
  }

  /** Includes stores left without any context row once their Session is permanently deleted. */
  reclaimableDurableStores(): AgentDurableStoreRow[] {
    return application
      .get('DbService')
      .getDb()
      .select()
      .from(durableStores)
      .where(
        sql`NOT EXISTS (
          SELECT 1 FROM agent_session_context active_ctx
          WHERE active_ctx.durable_store_id = ${durableStores.id}
            AND active_ctx.status IN ('pending', 'active')
        )`
      )
      .all()
  }

  deleteUnreferencedDurableStore(durableStoreId: string): void {
    application
      .get('DbService')
      .getDb()
      .delete(durableStores)
      .where(
        and(
          eq(durableStores.id, durableStoreId),
          sql`NOT EXISTS (
            SELECT 1 FROM agent_session_context ctx
            WHERE ctx.durable_store_id = ${durableStores.id}
          )`
        )
      )
      .run()
  }

  listActiveNativeThreadIds(kind?: AgentSessionContextRuntimeKind): Set<string> {
    const db = application.get('DbService').getDb()
    const kindFilter = kind ? sql`AND claimed.runtime_kind = ${kind}` : sql``
    const rows = db.all<{ nativeThreadId: string }>(sql`
      WITH RECURSIVE claimed(id, parent_context_id, runtime_kind, native_thread_id) AS (
        SELECT id, parent_context_id, runtime_kind, native_thread_id
        FROM agent_session_context
        WHERE status IN ('pending', 'active')
        UNION
        SELECT parent.id, parent.parent_context_id, parent.runtime_kind, parent.native_thread_id
        FROM claimed
        JOIN agent_session_context parent ON parent.id = claimed.parent_context_id
      )
      SELECT DISTINCT claimed.native_thread_id AS nativeThreadId
      FROM claimed
      WHERE claimed.native_thread_id IS NOT NULL
        ${kindFilter}
    `)
    return new Set(rows.map((row) => row.nativeThreadId))
  }

  isNativeThreadClaimed(kind: AgentSessionContextRuntimeKind, nativeThreadId: string): boolean {
    const found = application.get('DbService').getDb().get<{ id: string }>(sql`
        WITH RECURSIVE subtree(id) AS (
          SELECT id
          FROM agent_session_context
          WHERE runtime_kind = ${kind}
            AND native_thread_id = ${nativeThreadId}
          UNION
          SELECT child.id
          FROM subtree
          JOIN agent_session_context child ON child.parent_context_id = subtree.id
        )
        SELECT s.id AS id
        FROM subtree s
        JOIN agent_session_context c ON c.id = s.id
        WHERE c.status IN ('pending', 'active')
        LIMIT 1
      `)
    return found !== undefined
  }

  /**
   * True when the subtree rooted at `contextId` (itself included) contains a
   * pending/active context. Scoped GC must consult this in addition to
   * `isNativeThreadClaimed`: stale invalidation nulls the parent row's
   * `nativeThreadId`, so the native-id-seeded claim walk finds no seed row
   * even while an active subagent child context still lives under
   * `<nativeThreadId>/subagents/` — the context-id-seeded walk still finds it.
   */
  isContextSubtreeClaimed(contextId: string): boolean {
    const found = application.get('DbService').getDb().get<{ id: string }>(sql`
        WITH RECURSIVE subtree(id) AS (
          SELECT id
          FROM agent_session_context
          WHERE id = ${contextId}
          UNION
          SELECT child.id
          FROM subtree
          JOIN agent_session_context child ON child.parent_context_id = subtree.id
        )
        SELECT s.id AS id
        FROM subtree s
        JOIN agent_session_context c ON c.id = s.id
        WHERE c.status IN ('pending', 'active')
        LIMIT 1
      `)
    return found !== undefined
  }

  /**
   * Tx variant used before erasing a row's `nativeThreadId`: true when any
   * descendant (subagent child, transitively) is pending/active. While such
   * a descendant exists the parent's native id must stay on the reclaimable
   * row so DB-seeded claim guards (`isNativeThreadClaimed`,
   * `listActiveNativeThreadIds` walk-up for the periodic sweep) can still
   * protect `<nativeThreadId>/subagents/`; `status = 'reclaimable'` already
   * bars every resume reader.
   */
  hasPendingOrActiveDescendantTx(tx: DbOrTx, contextId: string): boolean {
    const rows = tx.all<{ id: string }>(sql`
      WITH RECURSIVE subtree(id) AS (
        SELECT id
        FROM agent_session_context
        WHERE parent_context_id = ${contextId}
        UNION
        SELECT child.id
        FROM subtree
        JOIN agent_session_context child ON child.parent_context_id = subtree.id
      )
      SELECT s.id AS id
      FROM subtree s
      JOIN agent_session_context c ON c.id = s.id
      WHERE c.status IN ('pending', 'active')
      LIMIT 1
    `)
    return rows.length > 0
  }

  latestMessageIdForContextTx(tx: DbOrTx, sessionId: string, contextId: string): string | undefined {
    return (
      tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), eq(messages.contextId, contextId)))
        .orderBy(desc(messages.createdAt), desc(messages.id))
        .limit(1)
        .get()?.id ??
      tx.select({ cutoff: contexts.handoffCutoffMessageId }).from(contexts).where(eq(contexts.id, contextId)).get()
        ?.cutoff ??
      undefined
    )
  }

  notifyReclaimable(reclaimed: readonly AgentSessionContextRow[]): void {
    if (reclaimed.length === 0) return
    this.reclaimableObserver?.(reclaimed)
  }

  private claudeCodeReplayContext(tx: DbOrTx, sessionId: string) {
    return tx
      .select({ id: contexts.id, projectionState: contexts.projectionState })
      .from(contexts)
      .where(
        and(
          eq(contexts.sessionId, sessionId),
          isNull(contexts.parentContextId),
          eq(contexts.runtimeKind, 'claude-code')
        )
      )
      .orderBy(
        sql`(CASE WHEN json_valid(${contexts.projectionState}) THEN json_type(${contexts.projectionState}, '$.claudeCodeReplay') END) IS NULL`,
        contexts.createdAt,
        contexts.id
      )
      .limit(1)
      .get()
  }

  readClaudeCodeReplay(sessionId: string) {
    return this.claudeCodeReplayContext(application.get('DbService').getDb(), sessionId)?.projectionState
      ?.claudeCodeReplay
  }

  saveClaudeCodeReplay(
    sessionId: string,
    states: ReadonlyArray<[string, Exclude<ClaudeCodeReplayEntry, 'ambiguous'>]>
  ): void {
    application.get('DbService').withWriteTx((tx) => {
      const context = this.claudeCodeReplayContext(tx, sessionId)
      if (!context) return
      const claudeCodeReplay = { ...context.projectionState?.claudeCodeReplay }
      for (const [key, state] of states) {
        claudeCodeReplay[key] =
          !Object.hasOwn(claudeCodeReplay, key) || isDeepStrictEqual(claudeCodeReplay[key], state) ? state : 'ambiguous'
      }
      tx.update(contexts)
        .set({ projectionState: { ...context.projectionState, claudeCodeReplay } })
        .where(eq(contexts.id, context.id))
        .run()
    })
  }

  removedRootSourceIds(contextId: string): string[] {
    const row = application
      .get('DbService')
      .getDb()
      .select({
        removed: sql<
          string | null
        >`CASE WHEN json_valid(${contexts.projectionState}) THEN json_extract(${contexts.projectionState}, '$.root.removed') END`
      })
      .from(contexts)
      .where(eq(contexts.id, contextId))
      .get()
    if (!row) throw new Error('Native context does not exist')
    if (!row.removed) return []
    try {
      const parsed = JSON.parse(row.removed)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  saveRootProjectionTx(tx: DbOrTx, sessionId: string, checkpoint: RootProjectionCheckpoint): void {
    const context = tx.select().from(contexts).where(eq(contexts.id, checkpoint.contextId)).get()
    if (context?.sessionId !== sessionId) throw new Error('Projection belongs to another session')
    const removed = new Set([...(context.projectionState?.root?.removed ?? []), ...checkpoint.root.removed])
    const root = {
      ...checkpoint.root,
      sources: Object.fromEntries(Object.entries(checkpoint.root.sources).filter(([id]) => !removed.has(id))),
      removed: [...removed]
    }
    tx.update(contexts)
      .set({ projectionState: { ...context.projectionState, root } })
      .where(eq(contexts.id, context.id))
      .run()
  }

  removeRootMessagesTx(tx: DbOrTx, sessionId: string, messageIds: readonly string[]): void {
    if (messageIds.length === 0) return
    const removedMessages = new Set(messageIds)
    for (const context of tx.select().from(contexts).where(eq(contexts.sessionId, sessionId)).all()) {
      const root = context.projectionState?.root
      if (!root) continue
      const deleted = Object.keys(root.sources).filter((id) => removedMessages.has(root.sources[id].messageId))
      if (!deleted.length) continue
      this.saveRootProjectionTx(tx, sessionId, {
        contextId: context.id,
        root: { ...root, removed: [...root.removed, ...deleted] }
      })
    }
  }

  durableStoresNeedingRecovery(): AgentDurableStoreRow[] {
    return application
      .get('DbService')
      .getDb()
      .select()
      .from(durableStores)
      .where(sql`${durableStores.needsRecoveryCheck} = 1`)
      .all()
  }

  markDurableStoreRecoveryCheck(id: string, needed: boolean): void {
    application
      .get('DbService')
      .getDb()
      .update(durableStores)
      .set({ needsRecoveryCheck: needed })
      .where(and(eq(durableStores.id, id), eq(durableStores.needsRecoveryCheck, !needed)))
      .run()
  }

  rootForThread(durableStoreId: string, nativeThreadId: string): AgentSessionContextRow | undefined {
    const rows = application
      .get('DbService')
      .getDb()
      .select({ context: contexts })
      .from(contexts)
      .innerJoin(sessions, eq(sessions.id, contexts.sessionId))
      .where(
        and(
          eq(contexts.durableStoreId, durableStoreId),
          eq(contexts.nativeThreadId, nativeThreadId),
          isNull(contexts.parentContextId),
          isNull(sessions.deletedAt),
          ne(contexts.status, 'reclaimable')
        )
      )
      .limit(2)
      .all()
    return rows.length === 1 ? rows[0].context : undefined
  }

  localRootForThread(sessionId: string, providerId: string, nativeThreadId: string) {
    return application
      .get('DbService')
      .getDb()
      .select({ context: contexts })
      .from(contexts)
      .innerJoin(sessions, eq(sessions.id, contexts.sessionId))
      .where(
        and(
          eq(contexts.sessionId, sessionId),
          eq(contexts.runtimeKind, 'local'),
          eq(contexts.localProviderId, providerId),
          eq(contexts.nativeThreadId, nativeThreadId),
          isNull(contexts.parentContextId),
          isNull(sessions.deletedAt),
          ne(contexts.status, 'reclaimable')
        )
      )
      .get()?.context
  }

  roots(durableStoreId: string): AgentSessionContextRow[] {
    return application
      .get('DbService')
      .getDb()
      .select({ context: contexts })
      .from(contexts)
      .innerJoin(sessions, eq(sessions.id, contexts.sessionId))
      .where(
        and(
          eq(contexts.durableStoreId, durableStoreId),
          isNull(contexts.parentContextId),
          isNull(sessions.deletedAt),
          ne(contexts.status, 'reclaimable')
        )
      )
      .all()
      .map((row) => row.context)
  }

  children(parentContextId: string): AgentSessionContextRow[] {
    return application
      .get('DbService')
      .getDb()
      .select()
      .from(contexts)
      .where(eq(contexts.parentContextId, parentContextId))
      .all()
  }

  child(parentContextId: string, nativeThreadId: string, toolCallId: string, name: string): AgentSessionContextRow {
    return application.get('DbService').withWriteTx((tx) => {
      const parent = tx.select().from(contexts).where(eq(contexts.id, parentContextId)).get()
      if (!parent) throw new Error('Parent context is unavailable')
      const found = tx
        .select()
        .from(contexts)
        .where(and(eq(contexts.parentContextId, parentContextId), eq(contexts.nativeThreadId, nativeThreadId)))
        .get()
      if (found) return found
      const parentSession = tx.select().from(sessions).where(eq(sessions.id, parent.sessionId)).get()!
      const sessionId = agentSessionService.createChildArchiveTx(
        tx,
        parentSession.ownerSessionId ?? parent.sessionId,
        name
      )
      return tx
        .insert(contexts)
        .values({
          sessionId,
          parentContextId,
          runtimeKind: parent.runtimeKind,
          durableStoreId: parent.durableStoreId,
          localProviderId: parent.localProviderId,
          runtimeMeta: stripThreadPromptMeta(parent.runtimeMeta),
          nativeThreadId,
          status: 'active',
          spawnToolCallId: toolCallId,
          projectionState: { child: { sources: {} } }
        })
        .returning()
        .get()
    })
  }

  childArchive(ownerSessionId: string, toolCallId: string) {
    const rows = application
      .get('DbService')
      .getDb()
      .select({
        id: contexts.id,
        sessionId: contexts.sessionId,
        canSubmit:
          sql<boolean>`${contexts.nativeThreadId} IS NOT NULL AND ${contexts.runtimeKind} != 'claude-code'`.mapWith(
            Boolean
          )
      })
      .from(contexts)
      .innerJoin(sessions, eq(sessions.id, contexts.sessionId))
      .where(and(eq(sessions.ownerSessionId, ownerSessionId), eq(contexts.spawnToolCallId, toolCallId)))
      .limit(2)
      .all()
    return rows.length === 1 ? rows[0] : undefined
  }

  childPageMetadata(contextId: string, messageIds: readonly string[]) {
    type Composition = NonNullable<NonNullable<AgentSessionProjectionState['child']>['composition']>
    const saved = application.get('DbService').getDb().get<{ gap: string | null; groups: string | null }>(sql`
      SELECT
        CASE WHEN json_valid(projection_state) THEN json_extract(projection_state, '$.child.gap') END AS gap,
        CASE
          WHEN json_valid(projection_state) AND json_type(projection_state, '$.child.composition') = 'object'
          THEN (
            SELECT json_group_object(g.key, json(g.value))
            FROM json_each(projection_state, '$.child.composition') AS g
            WHERE g.key IN (SELECT value FROM json_each(${JSON.stringify(messageIds)}))
          )
        END AS groups
      FROM agent_session_context WHERE id = ${contextId}
    `)
    let composition: Composition = {}
    if (saved?.groups) {
      try {
        const parsed = JSON.parse(saved.groups)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          composition = parsed as Composition
        }
      } catch {
        composition = {}
      }
    }
    return { diagnostic: saved?.gap ?? undefined, composition }
  }

  saveProjectionTx(
    tx: DbOrTx,
    contextId: string,
    mapping: Record<string, string>,
    gap?: string,
    removed?: readonly string[],
    composition?: Record<string, { messageId: string; parts: number[] }[]>
  ): void {
    const projectionState = tx.select().from(contexts).where(eq(contexts.id, contextId)).get()?.projectionState
    tx.update(contexts)
      .set({
        projectionState: {
          ...projectionState,
          child: {
            ...projectionState?.child,
            sources: mapping,
            gap,
            ...(removed && { removed }),
            ...(composition && { composition })
          }
        }
      })
      .where(eq(contexts.id, contextId))
      .run()
  }

  reserveBranchTx(
    tx: DbOrTx,
    binding: Pick<AgentSessionContextRow, 'sessionId' | 'runtimeKind'> &
      Partial<
        Pick<
          AgentSessionContextRow,
          | 'id'
          | 'parentContextId'
          | 'spawnToolCallId'
          | 'nativeThreadId'
          | 'status'
          | 'durableStoreId'
          | 'localProviderId'
          | 'runtimeMeta'
          | 'handoffCutoffMessageId'
          | 'handoffStatus'
          | 'projectionState'
        >
      >
  ): AgentSessionContextRow {
    if (binding.runtimeKind === 'pi-durable') {
      if (!binding.durableStoreId) throw new Error('Pi Durable context requires durableStoreId')
      this.durableStoreTx(tx, binding.durableStoreId)
    }
    if (binding.runtimeKind === 'local' && !binding.localProviderId) {
      throw new Error('Local context requires localProviderId')
    }
    const status = binding.status ?? 'pending'
    const nativeId = binding.nativeThreadId
    const existing = nativeId
      ? tx
          .select()
          .from(contexts)
          .where(
            and(
              eq(contexts.sessionId, binding.sessionId),
              eq(contexts.runtimeKind, binding.runtimeKind),
              eq(contexts.nativeThreadId, nativeId),
              binding.durableStoreId
                ? eq(contexts.durableStoreId, binding.durableStoreId)
                : isNull(contexts.durableStoreId),
              binding.localProviderId
                ? eq(contexts.localProviderId, binding.localProviderId)
                : isNull(contexts.localProviderId)
            )
          )
          .get()
      : undefined
    if (existing) {
      return tx
        .update(contexts)
        .set({ ...binding, status: binding.status ?? existing.status })
        .where(eq(contexts.id, existing.id))
        .returning()
        .get()
    }
    return tx
      .insert(contexts)
      .values({ ...binding, status })
      .returning()
      .get()
  }

  detachBranchTx(tx: DbOrTx, contextId: string): AgentSessionContextRow {
    // Keep row for message.context_id FK & child references while marking storage reclaimable.
    // Returns the PRE-detach snapshot (marked reclaimable): scoped autoGC
    // needs the dead `nativeThreadId` / config dir to reclaim transcripts
    // under non-default config directories, which the post-update row has
    // already erased (`UPDATE ... RETURNING` exposes post-update values).
    const before = tx.select().from(contexts).where(eq(contexts.id, contextId)).get()
    // Erasing `nativeThreadId` while claimed (pending/active) subagent
    // descendants exist would blind the DB-seeded claim guards that protect
    // `<nativeThreadId>/subagents/` from scoped GC and the periodic sweep.
    // Retain the id on the reclaimable row until descendants settle;
    // `status = 'reclaimable'` already bars resume readers (#23519 review).
    const retainNativeThreadId = before !== undefined && this.hasPendingOrActiveDescendantTx(tx, contextId)
    const detached = tx
      .update(contexts)
      .set({
        ...(retainNativeThreadId ? {} : { nativeThreadId: null }),
        status: 'reclaimable',
        handoffStatus: 'none',
        handoffCutoffMessageId: null,
        updatedAt: Date.now()
      })
      .where(eq(contexts.id, contextId))
      .returning()
      .get()
    if (!before) return detached
    // Restore the GC-relevant identity the update erased; the DB row itself
    // stays detached (reclaimable; nativeThreadId nulled unless claimed
    // descendants forced retention above).
    return {
      ...detached,
      nativeThreadId: before.nativeThreadId,
      durableStoreId: before.durableStoreId,
      runtimeMeta: before.runtimeMeta
    }
  }

  rebuildFileBranchTx(
    tx: DbOrTx,
    context: AgentSessionContextRow,
    handoffCutoffMessageId?: string | null
  ): { reserved: AgentSessionContextRow; detached?: AgentSessionContextRow } {
    const head =
      this.latestMessageIdForContextTx(tx, context.sessionId, context.id) ?? getAgentSessionHead(tx, context.sessionId)
    const current = head ? this.resolveBranchContextTx(tx, context.sessionId, head).branchContext?.row : undefined
    if (!current) throw new Error('The branch no longer exists')
    if (current.id !== context.id) return { reserved: current }
    const cutoff = handoffCutoffMessageId !== undefined ? handoffCutoffMessageId : (head ?? null)
    const detached = this.detachBranchTx(tx, context.id)
    const reserved = this.reserveBranchTx(tx, {
      sessionId: context.sessionId,
      runtimeKind: context.runtimeKind,
      durableStoreId: context.durableStoreId,
      localProviderId: context.localProviderId,
      runtimeMeta: stripThreadPromptMeta(context.runtimeMeta),
      nativeThreadId: uuid(),
      status: 'pending',
      handoffCutoffMessageId: cutoff,
      handoffStatus: cutoff ? 'pending' : 'none'
    })
    return { reserved, detached }
  }

  rebuildFileBranch(context: AgentSessionContextRow, handoffCutoffMessageId?: string | null): AgentSessionContextRow {
    const { reserved, detached } = application
      .get('DbService')
      .withWriteTx((tx) => this.rebuildFileBranchTx(tx, context, handoffCutoffMessageId))
    if (detached) this.notifyReclaimable([detached])
    return reserved
  }

  /**
   * Confirmed-missing archive rebuild (#23421, #23519): the native archive is
   * gone, so the dead native binding is retired, a stale-reset boundary is
   * pinned, and a successor is reserved. All of it commits in ONE transaction
   * AFTER resolving the selected product branch — retiring first in separate
   * transactions leaves `resolveBranchContextTx` with nothing to resolve and
   * the rebuild fails with `The branch no longer exists`.
   *
   * The boundary resolves from the selected product branch
   * (`branchHead ?? sessionHead`) under the current thread-ownership model —
   * contexts no longer carry `anchorMessageId` (#26252). When `branchHead`
   * is omitted the session head is the selected branch; the context's own
   * latest message (falling back to its handoff cutoff) only pins the failed
   * branch's boundary when the selected branch has diverged from it.
   */
  rebuildFileBranchAfterConfirmedMissing(
    sessionId: string,
    failedContext: AgentSessionContextRow,
    deadNativeId: string,
    branchHead?: string
  ): AgentSessionContextRow {
    let detached: AgentSessionContextRow | undefined
    let cleared: AgentSessionContextRow[] = []
    const reserved = application.get('DbService').withWriteTx((tx) => {
      const failedLatest = this.latestMessageIdForContextTx(tx, sessionId, failedContext.id)
      const sessionHead = getAgentSessionHead(tx, sessionId)
      // A normal send hits a missing archive with `branchHead` as the pending
      // assistant reply over an unbound user message. The retry (`prepareClaudeBranch`
      // via `resolvePreTurnBranchHeadTx`) steps back to the settled pre-turn head,
      // so the reset, reservation, and retry must all resolve the SAME settled head —
      // otherwise the successor is reserved at the pending reply while the retry
      // allocates a second context, and the unused handoff shadows the recovered
      // binding on the next cold reconnect (#23519 review inv_b2632f8be1257d18).
      // Duplicated from `resolvePreTurnBranchHeadTx` to avoid a service cycle.
      const settleHead = (headId: string): string => {
        const head = tx
          .select({
            role: messages.role,
            status: messages.status,
            parentId: messages.parentId
          })
          .from(messages)
          .where(and(eq(messages.sessionId, sessionId), eq(messages.id, headId)))
          .limit(1)
          .get()
        if (head?.role !== 'assistant' || head.status !== 'pending' || head.parentId === null) {
          return headId
        }
        const parent = tx
          .select({
            role: messages.role,
            parentId: messages.parentId,
            inputContextId: messages.inputContextId,
            nativeInputId: messages.nativeInputId,
            pos: messages.pos
          })
          .from(messages)
          .where(and(eq(messages.sessionId, sessionId), eq(messages.id, head.parentId)))
          .limit(1)
          .get()
        if (
          parent?.role !== 'user' ||
          parent.inputContextId !== null ||
          parent.nativeInputId !== null ||
          parent.pos !== null
        ) {
          return headId
        }
        return parent.parentId ?? headId
      }
      const rawSelectedHead =
        branchHead ?? sessionHead ?? failedLatest ?? failedContext.handoffCutoffMessageId ?? undefined
      const selectedHead = rawSelectedHead ? settleHead(rawSelectedHead) : undefined
      const current = selectedHead
        ? this.resolveBranchContextTx(tx, sessionId, selectedHead).branchContext?.row
        : undefined
      if (!selectedHead || !current) throw new Error('The branch no longer exists')
      // Scoped invalidation: retire only bindings carrying the dead native
      // id so healthy sibling branches keep theirs. Snapshot BEFORE the
      // update: `UPDATE ... RETURNING` exposes post-update rows whose
      // nativeThreadId is already null, and scoped autoGC needs the dead id
      // (plus config dir) to reclaim the transcript (#23519 review).
      const clearedSnapshots = tx
        .select()
        .from(contexts)
        .where(and(eq(contexts.sessionId, sessionId), eq(contexts.nativeThreadId, deadNativeId)))
        .all()
      cleared = clearedSnapshots.map((row) => ({ ...row, status: 'reclaimable' as const }))
      // Retain `nativeThreadId` on rows with claimed subagent descendants so
      // DB-seeded claim guards keep protecting `<nativeThreadId>/subagents/`
      // (see hasPendingOrActiveDescendantTx); erase it only when unclaimed.
      const retainIds = clearedSnapshots
        .filter((row) => this.hasPendingOrActiveDescendantTx(tx, row.id))
        .map((row) => row.id)
      const clearIds = clearedSnapshots.filter((row) => !retainIds.includes(row.id)).map((row) => row.id)
      if (clearIds.length > 0) {
        tx.update(contexts)
          .set({
            nativeThreadId: null,
            status: 'reclaimable',
            handoffStatus: 'none',
            handoffCutoffMessageId: null,
            updatedAt: Date.now()
          })
          .where(inArray(contexts.id, clearIds))
          .run()
      }
      if (retainIds.length > 0) {
        tx.update(contexts)
          .set({
            status: 'reclaimable',
            handoffStatus: 'none',
            handoffCutoffMessageId: null,
            updatedAt: Date.now()
          })
          .where(inArray(contexts.id, retainIds))
          .run()
      }
      const markBoundary = (messageId: string) => {
        tx.update(messages)
          .set({ data: sql`json_set(${messages.data}, '$.staleResumeReset', 1)` })
          .where(and(eq(messages.sessionId, sessionId), eq(messages.id, messageId)))
          .run()
      }
      markBoundary(selectedHead)
      const rawFailedHead =
        failedLatest ?? branchHead ?? sessionHead ?? failedContext.handoffCutoffMessageId ?? undefined
      const failedHead = rawFailedHead ? settleHead(rawFailedHead) : undefined
      if (failedHead && failedHead !== selectedHead) markBoundary(failedHead)
      if (current.id !== failedContext.id) return current
      const cutoff = selectedHead ?? null
      detached = this.detachBranchTx(tx, failedContext.id)
      return this.reserveBranchTx(tx, {
        sessionId: failedContext.sessionId,
        runtimeKind: failedContext.runtimeKind,
        durableStoreId: failedContext.durableStoreId,
        localProviderId: failedContext.localProviderId,
        runtimeMeta: failedContext.runtimeMeta,
        nativeThreadId: uuid(),
        status: 'pending',
        handoffCutoffMessageId: cutoff,
        handoffStatus: cutoff ? 'pending' : 'none'
      })
    })
    // Cleared snapshots win the dedupe: the scoped clear already nulled the
    // failed row's nativeThreadId before `detachBranchTx` read it back, so
    // its snapshot for the same id carries no dead identity for scoped GC.
    this.notifyReclaimable([
      ...new Map([...(detached ? [detached] : []), ...cleared].map((row) => [row.id, row])).values()
    ])
    return reserved
  }

  publishBranchTx(
    tx: DbOrTx,
    sessionId: string,
    nativeId: string,
    checkpointMapping: Record<string, unknown>
  ): AgentSessionContextRow {
    const head = getAgentSessionHead(tx, sessionId)
    const context =
      (head ? this.resolveBranchContextTx(tx, sessionId, head).branchContext?.row : undefined) ??
      tx
        .select()
        .from(contexts)
        .where(and(eq(contexts.sessionId, sessionId), eq(contexts.nativeThreadId, nativeId)))
        .get()
    if (context?.nativeThreadId !== nativeId) throw new Error('Native edit identity does not match the selected branch')
    const messageIds = Object.keys(checkpointMapping)
    const validIds = messageIds.length
      ? new Set(
          tx
            .select({ id: messages.id })
            .from(messages)
            .where(and(eq(messages.sessionId, sessionId), inArray(messages.id, messageIds)))
            .all()
            .map((row) => row.id)
        )
      : new Set<string>()
    const existingCheckpoints = validIds.size
      ? new Map(
          tx
            .select({ messageId: contextCheckpoints.messageId, checkpoint: contextCheckpoints.checkpoint })
            .from(contextCheckpoints)
            .where(
              and(eq(contextCheckpoints.contextId, context.id), inArray(contextCheckpoints.messageId, [...validIds]))
            )
            .all()
            .map((row) => [row.messageId, row.checkpoint])
        )
      : new Map<string, unknown>()
    for (const [msgId, value] of Object.entries(checkpointMapping)) {
      if (!validIds.has(msgId)) continue
      const existing = RuntimeForkAnchorSchema.safeParse(existingCheckpoints.get(msgId))
      const payload =
        typeof value === 'object' && value !== null && 'checkpoint' in value
          ? value
          : { ...(existing.success ? existing.data : {}), checkpoint: value }
      this.saveCheckpointTx(tx, context.id, msgId, payload)
    }
    return this.activateContextTx(tx, context.id, nativeId, { supersedeSession: false }).activated
  }

  confirmBranchTx(
    tx: DbOrTx,
    contextId: string,
    sessionId: string,
    messageId: string,
    nativeId: string,
    options?: { supersedeSession?: boolean }
  ): ActivateContextResult {
    const binding = this.contextTx(tx, contextId)
    const branch = this.resolveBranchContextTx(tx, sessionId, messageId).branchContext?.row
    if (binding.sessionId !== sessionId || (branch?.id !== contextId && binding.status === 'reclaimable'))
      throw new Error('Native output belongs to another branch')
    if (binding.nativeThreadId !== nativeId) throw new Error('Native context identity cannot change')
    return this.activateContextTx(tx, contextId, nativeId, options)
  }

  createDurableStoreTx(
    tx: DbOrTx,
    fileName: string,
    state: AgentDurableStoreRow['state'] = 'creating'
  ): AgentDurableStoreRow {
    if (!/^[a-zA-Z0-9_-]+\.sqlite$/.test(fileName)) {
      throw new Error('Invalid durable store file name')
    }
    return tx.insert(durableStores).values({ fileName, state }).returning().get()
  }

  durableStore(id: string): AgentDurableStoreRow {
    return this.durableStoreTx(application.get('DbService').getDb(), id)
  }

  durableStoreTx(tx: DbOrTx, id: string): AgentDurableStoreRow {
    const row = tx.select().from(durableStores).where(eq(durableStores.id, id)).get()
    if (!row) throw new Error('Durable store does not exist')
    return row
  }

  bindDurableStore(id: string): void {
    application.get('DbService').withWriteTx((tx) => {
      if (this.durableStoreTx(tx, id).state === 'bound') return
      tx.update(durableStores).set({ state: 'bound', updatedAt: Date.now() }).where(eq(durableStores.id, id)).run()
    })
  }

  context(id: string): AgentSessionContextRow {
    return this.contextTx(application.get('DbService').getDb(), id)
  }

  contextTx(tx: DbOrTx, id: string): AgentSessionContextRow {
    const row = tx.select().from(contexts).where(eq(contexts.id, id)).get()
    if (!row) throw new Error('Native context does not exist')
    return row
  }

  bindContext(id: string, nativeThreadId: string): AgentSessionContextRow {
    if (!nativeThreadId.trim()) throw new Error('Native thread identity is empty')
    return application.get('DbService').withWriteTx((tx) => {
      const row = this.contextTx(tx, id)
      if (row.nativeThreadId && row.nativeThreadId !== nativeThreadId) {
        throw new Error('Native context identity cannot change')
      }
      if (row.nativeThreadId === nativeThreadId) return row
      return tx
        .update(contexts)
        .set({ nativeThreadId, updatedAt: Date.now() })
        .where(eq(contexts.id, id))
        .returning()
        .get()
    })
  }

  /** Settle a pending reference-history handoff once the seed is written, already present, or declined. */
  deliverHandoff(id: string): AgentSessionContextRow {
    return application.get('DbService').withWriteTx((tx) => {
      const row = this.contextTx(tx, id)
      if (row.handoffStatus !== 'pending') return row
      return tx
        .update(contexts)
        .set({ handoffStatus: 'delivered', updatedAt: Date.now() })
        .where(eq(contexts.id, id))
        .returning()
        .get()
    })
  }

  activateContext(
    id: string,
    nativeThreadId: string,
    options: { supersedeSession?: boolean } = {}
  ): ActivateContextResult {
    const result = application.get('DbService').withWriteTx((tx) => {
      return this.activateContextTx(tx, id, nativeThreadId, options)
    })
    this.notifyReclaimable(result.superseded)
    return result
  }

  /** Persist the digest of the latest fallback `<agent_instructions>` delivered to a native thread. */
  setInjectedPromptHash(id: string, injectedPromptHash: string): AgentSessionContextRow | undefined {
    return application.get('DbService').withWriteTx((tx) => {
      const row = tx.select().from(contexts).where(eq(contexts.id, id)).get()
      if (!row || (row.runtimeMeta?.injectedPromptHash ?? '') === injectedPromptHash) return row
      const nextMeta = { ...row.runtimeMeta }
      if (injectedPromptHash) nextMeta.injectedPromptHash = injectedPromptHash
      else delete nextMeta.injectedPromptHash
      return tx
        .update(contexts)
        .set({
          runtimeMeta: Object.keys(nextMeta).length > 0 ? nextMeta : null,
          updatedAt: Date.now()
        })
        .where(eq(contexts.id, id))
        .returning()
        .get()
    })
  }

  /** Persist the digest of the latest `<agent_identity>` snapshot delivered to a native thread. */
  setInjectedIdentityHash(id: string, injectedIdentityHash: string): AgentSessionContextRow | undefined {
    return application.get('DbService').withWriteTx((tx) => {
      const row = tx.select().from(contexts).where(eq(contexts.id, id)).get()
      if (!row || (row.runtimeMeta?.injectedIdentityHash ?? '') === injectedIdentityHash) return row
      const nextMeta = { ...row.runtimeMeta }
      if (injectedIdentityHash) nextMeta.injectedIdentityHash = injectedIdentityHash
      else delete nextMeta.injectedIdentityHash
      return tx
        .update(contexts)
        .set({
          runtimeMeta: Object.keys(nextMeta).length > 0 ? nextMeta : null,
          updatedAt: Date.now()
        })
        .where(eq(contexts.id, id))
        .returning()
        .get()
    })
  }

  /** Persist the digest of the latest `<attached_skills>` snapshot delivered to a native thread. */
  setInjectedSkillsHash(id: string, injectedSkillsHash: string): AgentSessionContextRow | undefined {
    return application.get('DbService').withWriteTx((tx) => {
      const row = tx.select().from(contexts).where(eq(contexts.id, id)).get()
      if (!row || (row.runtimeMeta?.injectedSkillsHash ?? '') === injectedSkillsHash) return row
      const nextMeta = { ...row.runtimeMeta }
      if (injectedSkillsHash) nextMeta.injectedSkillsHash = injectedSkillsHash
      else delete nextMeta.injectedSkillsHash
      return tx
        .update(contexts)
        .set({
          runtimeMeta: Object.keys(nextMeta).length > 0 ? nextMeta : null,
          updatedAt: Date.now()
        })
        .where(eq(contexts.id, id))
        .returning()
        .get()
    })
  }

  /** Commit a pending context (and deliver any pending handoff) once native input is admitted. */
  confirmNativeAdmission(contextId: string): ActivateContextResult | undefined {
    const result = application.get('DbService').withWriteTx((tx) => {
      const row = tx.select().from(contexts).where(eq(contexts.id, contextId)).get()
      if (!row || !row.nativeThreadId || row.status !== 'pending') return undefined
      return this.activateContextTx(tx, row.id, row.nativeThreadId, {
        supersedeSession: row.parentContextId === null
      })
    })
    if (result?.superseded.length) this.notifyReclaimable(result.superseded)
    return result
  }
}

export const agentSessionContextService = new AgentSessionContextService()
