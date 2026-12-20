import { isDeepStrictEqual } from 'node:util'

import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { v4 as uuid } from 'uuid'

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

import { RuntimeForkAnchorSchema, type RuntimeForkAnchor } from './agentSessionForkContract'
import { getAgentSessionHead } from './agentSessionMessageTree'
import { agentSessionService } from './AgentSessionService'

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

export interface ActivateContextResult {
  readonly activated: AgentSessionContextRow
  readonly superseded: readonly AgentSessionContextRow[]
}

export type ReclaimableObserver = (contexts: readonly AgentSessionContextRow[]) => void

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
    const pathRows = tx.all<{
      id: string
      role: string
      contextId: string | null
      inputContextId: string | null
      depth: number
      stopHere: number
    }>(sql`
      WITH RECURSIVE path(id, parent_id, role, context_id, input_context_id, depth, stop_here) AS (
        SELECT
          m.id,
          m.parent_id,
          m.role,
          m.context_id,
          m.input_context_id,
          0,
          CASE WHEN m.role = 'root' OR EXISTS (
            SELECT 1 FROM agent_session_message_part p WHERE p.message_id = m.id AND p.type = 'data-clear'
          ) THEN 1 ELSE 0 END
        FROM agent_session_message m
        WHERE m.session_id = ${sessionId} AND m.id = ${branchHeadId}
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
          ) THEN 1 ELSE 0 END
        FROM path
        JOIN agent_session_message parent ON parent.session_id = ${sessionId} AND parent.id = path.parent_id
        WHERE path.stop_here = 0
      )
      SELECT id, role, context_id AS contextId, input_context_id AS inputContextId, depth, stop_here AS stopHere
      FROM path
      ORDER BY depth ASC
    `)

    // Stale-resume reset boundary (#23421, #23519): a failed branch reconnects
    // fresh instead of falling back to a healthy ancestor, while sibling
    // branches (whose paths exclude the boundary row) keep theirs. Truncate
    // the head-first path to the suffix starting at the most recent reset.
    let effectiveRows = pathRows
    let resetFound = false
    if (pathRows.length > 0) {
      try {
        const flags = tx
          .select({
            id: messages.id,
            reset: sql<number | null>`json_extract(${messages.data}, '$.staleResumeReset')`
          })
          .from(messages)
          .where(
            and(
              eq(messages.sessionId, sessionId),
              inArray(
                messages.id,
                pathRows.map((row) => row.id)
              )
            )
          )
          .all()
        const resetIds = new Set(flags.filter((flag) => flag.reset).map((flag) => flag.id))
        if (resetIds.size > 0) {
          const resetIndex = pathRows.findIndex((row) => resetIds.has(row.id))
          if (resetIndex >= 0) {
            effectiveRows = pathRows.slice(0, resetIndex + 1)
            resetFound = true
          }
        }
      } catch {
        // Best-effort: on read failure fall back to the full path.
      }
    }

    const hasVisibleHistory = effectiveRows.some(
      (row) => row.stopHere === 0 && (row.role === 'user' || row.role === 'assistant')
    )

    let contextRow: AgentSessionContextRow | undefined
    if (effectiveRows.length > 0) {
      const sessionContexts = tx.select().from(contexts).where(eq(contexts.sessionId, sessionId)).all()
      const byId = new Map(sessionContexts.map((row) => [row.id, row]))
      const rank = (ctx: AgentSessionContextRow) =>
        (preferredKind && ctx.runtimeKind === preferredKind ? 0 : 2) + (ctx.status === 'active' ? 0 : 1)
      const compareCandidates = (a: AgentSessionContextRow, b: AgentSessionContextRow) =>
        rank(a) - rank(b) || b.createdAt - a.createdAt || b.id.localeCompare(a.id)
      const handoffByMessageId = new Map<string, AgentSessionContextRow[]>()
      for (const ctx of sessionContexts) {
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
      const pushCandidate = (candidate: AgentSessionContextRow | undefined) => {
        if (!candidate || candidate.status === 'reclaimable' || seenIds.has(candidate.id)) return
        seenIds.add(candidate.id)
        ordered.push(candidate)
      }
      for (const row of effectiveRows) {
        for (const ctx of handoffByMessageId.get(row.id) ?? []) pushCandidate(ctx)
        if (row.contextId) pushCandidate(byId.get(row.contextId))
        if (row.inputContextId) pushCandidate(byId.get(row.inputContextId))
      }
      // When a stale-reset boundary truncates the path, do not fall back to
      // unattached root bindings: the failed branch must go fresh, while
      // siblings (no truncation) still resolve to the retained root.
      if (ordered.length === 0 && !resetFound) {
        const unattached = sessionContexts
          .filter(
            (ctx) =>
              ctx.parentContextId === null &&
              ctx.status !== 'reclaimable' &&
              ctx.handoffCutoffMessageId === null &&
              (!hasVisibleHistory || this.latestMessageIdForContextTx(tx, sessionId, ctx.id) === undefined)
          )
          .sort(compareCandidates)
        for (const ctx of unattached) pushCandidate(ctx)
      }
      contextRow = ordered[0]
      if (contextRow?.status === 'pending' && preferredKind && contextRow.runtimeKind !== preferredKind) {
        const matchingActive = ordered.slice(1).find((c) => c.status === 'active' && c.runtimeKind === preferredKind)
        if (matchingActive) contextRow = matchingActive
      }
    }

    if (!contextRow) return { branchContext: undefined, hasVisibleHistory }
    const durableStore = contextRow.durableStoreId ? this.durableStoreTx(tx, contextRow.durableStoreId) : undefined
    return {
      branchContext: {
        row: contextRow,
        ...(durableStore ? { durableStore } : {})
      },
      hasVisibleHistory
    }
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

    return { activated, superseded: this.supersedeIncompatibleRootsTx(tx, row, now) }
  }

  private supersedeIncompatibleRootsTx(tx: DbOrTx, row: AgentSessionContextRow, now: number): AgentSessionContextRow[] {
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
    const incompatible = candidates.filter(
      (candidate) =>
        candidate.runtimeKind !== row.runtimeKind ||
        (row.runtimeKind === 'local' && candidate.localProviderId !== row.localProviderId) ||
        (row.runtimeKind === 'claude-code' &&
          (candidate.runtimeMeta?.configDir ?? null) !== (row.runtimeMeta?.configDir ?? null))
    )
    if (incompatible.length === 0) return []

    return tx
      .update(contexts)
      .set({
        status: 'reclaimable',
        handoffStatus: 'none',
        handoffCutoffMessageId: null,
        updatedAt: now
      })
      .where(
        inArray(
          contexts.id,
          incompatible.map((candidate) => candidate.id)
        )
      )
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
        sql`json_type(${contexts.projectionState}, '$.claudeCodeReplay') IS NULL`,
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
      .select({ removed: sql<string | null>`json_extract(${contexts.projectionState}, '$.root.removed')` })
      .from(contexts)
      .where(eq(contexts.id, contextId))
      .get()
    if (!row) throw new Error('Native context does not exist')
    return row.removed ? JSON.parse(row.removed) : []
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
          runtimeMeta: parent.runtimeMeta,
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
    const saved = application.get('DbService').getDb().get<{ gap: string | null; groups: string }>(sql`
      SELECT json_extract(projection_state, '$.child.gap') AS gap,
        (SELECT json_group_object(g.key, json(g.value)) FROM json_each(projection_state, '$.child.composition') AS g
         WHERE g.key IN (SELECT value FROM json_each(${JSON.stringify(messageIds)}))) AS groups
      FROM agent_session_context WHERE id = ${contextId}
    `)
    return { diagnostic: saved?.gap ?? undefined, composition: JSON.parse(saved?.groups ?? '{}') as Composition }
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
    const detached = tx
      .update(contexts)
      .set({
        nativeThreadId: null,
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
    // stays detached (null nativeThreadId, reclaimable).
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
      runtimeMeta: context.runtimeMeta,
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
      tx.update(contexts)
        .set({
          nativeThreadId: null,
          status: 'reclaimable',
          handoffStatus: 'none',
          handoffCutoffMessageId: null,
          updatedAt: Date.now()
        })
        .where(and(eq(contexts.sessionId, sessionId), eq(contexts.nativeThreadId, deadNativeId)))
        .run()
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
