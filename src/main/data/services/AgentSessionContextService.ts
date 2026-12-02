import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { and, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import { v4 as uuid } from 'uuid'
import * as z from 'zod'

import { application } from '@application'
import {
  agentRuntimeBackendTable as backends,
  type AgentRuntimeBackendRow,
  type AgentRuntimeLocator
} from '@data/db/schemas/agentRuntimeBackend'
import { agentSessionTable as sessions } from '@data/db/schemas/agentSession'
import {
  agentSessionContextTable as contexts,
  type AgentSessionCheckpoints,
  type AgentSessionContextRow,
  type ClaudeCodeReplayEntry
} from '@data/db/schemas/agentSessionContext'
import { agentSessionContextCheckpointTable as contextCheckpoints } from '@data/db/schemas/agentSessionContextCheckpoint'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'

import { RuntimeForkAnchorSchema, type RuntimeForkAnchor } from './agentSessionForkContract'
import { ensureAgentSessionRootTx, getAgentSessionHead } from './agentSessionMessageTree'
import { agentSessionService } from './AgentSessionService'
import {
  asHarnessContextId,
  asProductMessageId,
  mintVerifiedContextCheckpoint,
  toHarnessContext,
  type ResolvedBranchContext,
  type RuntimeKind,
  type VerifiedContextCheckpoint
} from './agentThreadOwnership'

const locatorSchema = z.discriminatedUnion('kind', [
  z.object({ version: z.literal(1), kind: z.literal('local') }),
  z.object({ version: z.literal(1), kind: z.literal('pi') }),
  z.object({
    version: z.literal(1),
    kind: z.literal('pi-durable'),
    fileName: z.string().regex(/^[a-zA-Z0-9_-]+\.sqlite$/)
  }),
  z.object({ version: z.literal(1), kind: z.literal('claude-code'), configDir: z.string().refine(path.isAbsolute) })
])

export interface RootProjectionCheckpoint {
  contextId: string
  root: NonNullable<AgentSessionCheckpoints['root']>
}

export interface BranchContextResolution {
  readonly branchContext: ResolvedBranchContext | undefined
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

  private parseBackend(row: AgentRuntimeBackendRow): AgentRuntimeBackendRow {
    return { ...row, locator: locatorSchema.parse(row.locator) }
  }

  resolveBranchContext(sessionId: string, branchHeadId: string, preferredKind?: RuntimeKind): BranchContextResolution {
    return this.resolveBranchContextTx(application.get('DbService').getDb(), sessionId, branchHeadId, preferredKind)
  }

  /**
   * Walk backward from `branchHeadId` stopping at root or `data-clear` to locate
   * the nearest message-owned `context_id` (falling back to non-reclaimable anchor rows).
   */
  resolveBranchContextTx(
    tx: DbOrTx,
    sessionId: string,
    branchHeadId: string,
    preferredKind?: RuntimeKind
  ): BranchContextResolution {
    const pathRows = tx.all<{
      id: string
      role: string
      contextId: string | null
      depth: number
      stopHere: number
    }>(sql`
      WITH RECURSIVE path(id, parent_id, role, context_id, depth, stop_here) AS (
        SELECT
          m.id,
          m.parent_id,
          m.role,
          m.context_id,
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
          path.depth + 1,
          CASE WHEN parent.role = 'root' OR EXISTS (
            SELECT 1 FROM agent_session_message_part p WHERE p.message_id = parent.id AND p.type = 'data-clear'
          ) THEN 1 ELSE 0 END
        FROM path
        JOIN agent_session_message parent ON parent.session_id = ${sessionId} AND parent.id = path.parent_id
        WHERE path.stop_here = 0
      )
      SELECT id, role, context_id AS contextId, depth, stop_here AS stopHere
      FROM path
      ORDER BY depth ASC
    `)

    const hasVisibleHistory = pathRows.some(
      (row) => row.stopHere === 0 && (row.role === 'user' || row.role === 'assistant')
    )

    let contextRow: AgentSessionContextRow | undefined
    if (pathRows.length > 0) {
      const sessionContexts = tx.select().from(contexts).where(eq(contexts.sessionId, sessionId)).all()
      const byId = new Map(sessionContexts.map((row) => [row.id, row]))
      const anchoredByMsg = new Map<string, AgentSessionContextRow[]>()
      for (const ctx of sessionContexts) {
        if (!ctx.anchorMessageId || ctx.status === 'reclaimable') continue
        const list = anchoredByMsg.get(ctx.anchorMessageId) ?? []
        list.push(ctx)
        anchoredByMsg.set(ctx.anchorMessageId, list)
      }
      const ordered: AgentSessionContextRow[] = []
      const seenIds = new Set<string>()
      const pushCandidate = (candidate: AgentSessionContextRow | undefined) => {
        if (!candidate || seenIds.has(candidate.id)) return
        seenIds.add(candidate.id)
        ordered.push(candidate)
      }
      for (const row of pathRows) {
        const anchored = anchoredByMsg.get(row.id)
        if (anchored?.length) {
          anchored.sort((a, b) => {
            if (a.status !== b.status) return a.status === 'active' ? -1 : 1
            return b.createdAt - a.createdAt
          })
          for (const ctx of anchored) pushCandidate(ctx)
        }
        if (row.contextId) pushCandidate(byId.get(row.contextId))
      }
      if (ordered.length === 0) {
        pushCandidate(
          sessionContexts.find((ctx) => ctx.handoffCutoffMessageId === branchHeadId && ctx.status === 'pending')
        )
      }
      contextRow = ordered[0]
      if (contextRow?.status === 'pending' && preferredKind) {
        const firstBackend = this.backendTx(tx, contextRow.backendId)
        if (firstBackend.locator.kind !== preferredKind) {
          for (const candidate of ordered.slice(1)) {
            if (candidate.status !== 'active') continue
            if (this.backendTx(tx, candidate.backendId).locator.kind === preferredKind) {
              contextRow = candidate
              break
            }
          }
        }
      }
    }

    if (!contextRow) return { branchContext: undefined, hasVisibleHistory }
    const backend = this.backendTx(tx, contextRow.backendId)
    return {
      branchContext: {
        context: toHarnessContext(contextRow, backend.locator.kind),
        backend,
        row: contextRow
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

  readVerifiedCheckpointTx(
    tx: DbOrTx,
    contextId: string,
    messageId: string,
    expectedKind?: RuntimeKind
  ): VerifiedContextCheckpoint | undefined {
    const contextRow = tx.select().from(contexts).where(eq(contexts.id, contextId)).get()
    if (!contextRow || contextRow.status !== 'active') return undefined
    const backend = this.backendTx(tx, contextRow.backendId)
    if (expectedKind && backend.locator.kind !== expectedKind) return undefined
    const narrowed = toHarnessContext(contextRow, backend.locator.kind)
    if (narrowed.status !== 'active') return undefined
    const raw = this.readCheckpointTx(tx, contextId, messageId)
    const parsed = RuntimeForkAnchorSchema.safeParse(raw)
    if (!parsed.success) return undefined
    return mintVerifiedContextCheckpoint(narrowed, asProductMessageId(messageId), parsed.data)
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
        backendId: contexts.backendId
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
        bindingState: 'bound',
        status: 'active',
        ...(row.handoffStatus === 'pending' ? { handoffStatus: 'delivered' as const } : {}),
        updatedAt: now
      })
      .where(eq(contexts.id, contextId))
      .returning()
      .get()

    const shouldSupersede =
      options.supersedeSession ?? (row.parentContextId === null && row.handoffStatus === 'pending')
    if (!shouldSupersede) return { activated, superseded: [] }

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
    if (candidates.length === 0) return { activated, superseded: [] }

    const superseded = tx
      .update(contexts)
      .set({
        status: 'reclaimable',
        handoffStatus: 'none',
        handoffCutoffMessageId: null,
        updatedAt: now
      })
      .where(
        and(
          eq(contexts.sessionId, row.sessionId),
          isNull(contexts.parentContextId),
          ne(contexts.id, row.id),
          ne(contexts.status, 'reclaimable')
        )
      )
      .returning()
      .all()

    return { activated, superseded }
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
        and(eq(contexts.sessionId, sessionId), isNull(contexts.parentContextId), ne(contexts.status, 'reclaimable'))
      )
      .all()
    const orphaned: AgentSessionContextRow[] = []
    for (const candidate of candidates) {
      const hasMessages = tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), eq(messages.contextId, candidate.id)))
        .limit(1)
        .get()
      if (hasMessages) continue
      const hasInputs = tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), eq(messages.inputContextId, candidate.id)))
        .limit(1)
        .get()
      if (hasInputs) continue
      const hasActiveChild = tx
        .select({ id: contexts.id })
        .from(contexts)
        .where(and(eq(contexts.parentContextId, candidate.id), ne(contexts.status, 'reclaimable')))
        .limit(1)
        .get()
      if (hasActiveChild) continue
      orphaned.push(this.markReclaimableTx(tx, candidate.id))
    }
    return orphaned
  }

  isDurableBackendClaimed(backendId: string): boolean {
    const activeClaim = application
      .get('DbService')
      .getDb()
      .select({ id: contexts.id })
      .from(contexts)
      .where(and(eq(contexts.backendId, backendId), inArray(contexts.status, ['pending', 'active'])))
      .limit(1)
      .get()
    return activeClaim !== undefined
  }

  reclaimableDurableBackends(): AgentRuntimeBackendRow[] {
    const rows = application
      .get('DbService')
      .getDb()
      .selectDistinct({ backend: backends })
      .from(backends)
      .innerJoin(contexts, eq(contexts.backendId, backends.id))
      .where(
        and(
          sql`json_extract(${backends.locator}, '$.kind') = 'pi-durable'`,
          eq(contexts.status, 'reclaimable'),
          sql`NOT EXISTS (
            SELECT 1 FROM agent_session_context active_ctx
            WHERE active_ctx.backend_id = ${backends.id}
              AND active_ctx.status IN ('pending', 'active')
          )`
        )
      )
      .all()
    return rows.map((row) => this.parseBackend(row.backend))
  }

  listActiveNativeThreadIds(kind?: RuntimeKind): Set<string> {
    const db = application.get('DbService').getDb()
    const rows = kind
      ? db
          .select({ nativeThreadId: contexts.nativeThreadId })
          .from(contexts)
          .innerJoin(backends, eq(backends.id, contexts.backendId))
          .where(
            and(
              inArray(contexts.status, ['pending', 'active']),
              isNotNull(contexts.nativeThreadId),
              sql`json_extract(${backends.locator}, '$.kind') = ${kind}`
            )
          )
          .all()
      : db
          .select({ nativeThreadId: contexts.nativeThreadId })
          .from(contexts)
          .where(and(inArray(contexts.status, ['pending', 'active']), isNotNull(contexts.nativeThreadId)))
          .all()
    return new Set(rows.flatMap((row) => (row.nativeThreadId ? [row.nativeThreadId] : [])))
  }

  isNativeThreadClaimed(kind: RuntimeKind, nativeThreadId: string): boolean {
    const found = application
      .get('DbService')
      .getDb()
      .select({ id: contexts.id })
      .from(contexts)
      .innerJoin(backends, eq(backends.id, contexts.backendId))
      .where(
        and(
          eq(contexts.nativeThreadId, nativeThreadId),
          inArray(contexts.status, ['pending', 'active']),
          sql`json_extract(${backends.locator}, '$.kind') = ${kind}`
        )
      )
      .limit(1)
      .get()
    return found !== undefined
  }

  hasSessionAnchorTx(tx: DbOrTx, sessionId: string, anchorMessageId: string): boolean {
    return (
      tx
        .select({ id: contexts.id })
        .from(contexts)
        .where(and(eq(contexts.sessionId, sessionId), eq(contexts.anchorMessageId, anchorMessageId)))
        .limit(1)
        .get() !== undefined
    )
  }

  notifyReclaimable(reclaimed: readonly AgentSessionContextRow[]): void {
    if (reclaimed.length === 0) return
    this.reclaimableObserver?.(reclaimed)
  }

  asNarrowed(contextRow: AgentSessionContextRow, tx: DbOrTx = application.get('DbService').getDb()) {
    const backend = this.backendTx(tx, contextRow.backendId)
    return {
      id: asHarnessContextId(contextRow.id),
      context: toHarnessContext(contextRow, backend.locator.kind),
      backend
    }
  }
  private claudeCodeReplayContext(tx: DbOrTx, sessionId: string) {
    return tx
      .select({ id: contexts.id, checkpoint: contexts.checkpointMapping })
      .from(contexts)
      .innerJoin(backends, eq(backends.id, contexts.backendId))
      .where(
        and(
          eq(contexts.sessionId, sessionId),
          isNull(contexts.parentContextId),
          sql`json_extract(${backends.locator}, '$.kind') = 'claude-code'`
        )
      )
      .orderBy(
        sql`json_type(${contexts.checkpointMapping}, '$.claudeCodeReplay') IS NULL`,
        contexts.createdAt,
        contexts.id
      )
      .limit(1)
      .get()
  }

  readClaudeCodeReplay(sessionId: string) {
    return this.claudeCodeReplayContext(application.get('DbService').getDb(), sessionId)?.checkpoint?.claudeCodeReplay
  }

  saveClaudeCodeReplay(
    sessionId: string,
    states: ReadonlyArray<[string, Exclude<ClaudeCodeReplayEntry, 'ambiguous'>]>
  ): void {
    application.get('DbService').withWriteTx((tx) => {
      const context = this.claudeCodeReplayContext(tx, sessionId)
      if (!context) return
      const claudeCodeReplay = { ...context.checkpoint?.claudeCodeReplay }
      for (const [key, state] of states) {
        // A repeated block with different state has no unambiguous origin.
        claudeCodeReplay[key] =
          !Object.hasOwn(claudeCodeReplay, key) || isDeepStrictEqual(claudeCodeReplay[key], state) ? state : 'ambiguous'
      }
      tx.update(contexts)
        .set({ checkpointMapping: { ...context.checkpoint, claudeCodeReplay } })
        .where(eq(contexts.id, context.id))
        .run()
    })
  }

  removedRootSourceIds(contextId: string): string[] {
    const row = application
      .get('DbService')
      .getDb()
      .select({ removed: sql<string | null>`json_extract(${contexts.checkpointMapping}, '$.root.removed')` })
      .from(contexts)
      .where(eq(contexts.id, contextId))
      .get()
    if (!row) throw new Error('Native context does not exist')
    return row.removed ? JSON.parse(row.removed) : []
  }

  saveRootProjectionTx(tx: DbOrTx, sessionId: string, checkpoint: RootProjectionCheckpoint): void {
    const context = tx.select().from(contexts).where(eq(contexts.id, checkpoint.contextId)).get()
    if (context?.sessionId !== sessionId) throw new Error('Projection belongs to another session')
    const removed = new Set([...(context.checkpointMapping?.root?.removed ?? []), ...checkpoint.root.removed])
    const root = {
      ...checkpoint.root,
      sources: Object.fromEntries(Object.entries(checkpoint.root.sources).filter(([id]) => !removed.has(id))),
      removed: [...removed]
    }
    tx.update(contexts)
      .set({ checkpointMapping: { ...context.checkpointMapping, root } })
      .where(eq(contexts.id, context.id))
      .run()
  }

  removeRootMessagesTx(tx: DbOrTx, sessionId: string, messageIds: readonly string[]): void {
    const removedMessages = new Set(messageIds)
    for (const context of tx.select().from(contexts).where(eq(contexts.sessionId, sessionId)).all()) {
      const root = context.checkpointMapping?.root
      if (!root) continue
      const deleted = Object.keys(root.sources).filter((id) => removedMessages.has(root.sources[id].messageId))
      if (!deleted.length) continue
      this.saveRootProjectionTx(tx, sessionId, {
        contextId: context.id,
        root: { ...root, removed: [...root.removed, ...deleted] }
      })
    }
  }
  backendsNeedingRecovery(): AgentRuntimeBackendRow[] {
    return application
      .get('DbService')
      .getDb()
      .select()
      .from(backends)
      .where(sql`${backends.needsRecoveryCheck} = 1`)
      .all()
  }

  markRecoveryCheck(id: string, needed: boolean): void {
    application
      .get('DbService')
      .getDb()
      .update(backends)
      .set({ needsRecoveryCheck: needed })
      .where(and(eq(backends.id, id), eq(backends.needsRecoveryCheck, !needed)))
      .run()
  }

  rootForThread(backendId: string, nativeThreadId: string): AgentSessionContextRow | undefined {
    const rows = application
      .get('DbService')
      .getDb()
      .select({ context: contexts })
      .from(contexts)
      .innerJoin(sessions, eq(sessions.id, contexts.sessionId))
      .where(
        and(
          eq(contexts.backendId, backendId),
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
      .innerJoin(backends, eq(backends.id, contexts.backendId))
      .innerJoin(sessions, eq(sessions.id, contexts.sessionId))
      .where(
        and(
          eq(contexts.sessionId, sessionId),
          eq(backends.localProviderId, providerId),
          eq(contexts.nativeThreadId, nativeThreadId),
          isNull(contexts.parentContextId),
          isNull(sessions.deletedAt),
          ne(contexts.status, 'reclaimable')
        )
      )
      .get()?.context
  }

  roots(backendId: string): AgentSessionContextRow[] {
    return application
      .get('DbService')
      .getDb()
      .select({ context: contexts })
      .from(contexts)
      .innerJoin(sessions, eq(sessions.id, contexts.sessionId))
      .where(
        and(
          eq(contexts.backendId, backendId),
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
          nativeThreadId,
          bindingState: 'bound',
          status: 'active',
          backendId: parent.backendId,
          spawnToolCallId: toolCallId,
          anchorMessageId: ensureAgentSessionRootTx(tx, sessionId),
          checkpointMapping: { child: { sources: {} } }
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
          sql<boolean>`${contexts.nativeThreadId} IS NOT NULL AND json_extract(${backends.locator}, '$.kind') != 'claude-code'`.mapWith(
            Boolean
          )
      })
      .from(contexts)
      .innerJoin(sessions, eq(sessions.id, contexts.sessionId))
      .innerJoin(backends, eq(backends.id, contexts.backendId))
      .where(and(eq(sessions.ownerSessionId, ownerSessionId), eq(contexts.spawnToolCallId, toolCallId)))
      .limit(2)
      .all()
    return rows.length === 1 ? rows[0] : undefined
  }

  childPageMetadata(contextId: string, messageIds: readonly string[]) {
    type Composition = NonNullable<NonNullable<AgentSessionCheckpoints['child']>['composition']>
    const saved = application.get('DbService').getDb().get<{ gap: string | null; groups: string }>(sql`
      SELECT json_extract(checkpoint_mapping, '$.child.gap') AS gap,
        (SELECT json_group_object(g.key, json(g.value)) FROM json_each(checkpoint_mapping, '$.child.composition') AS g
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
    const checkpoint = tx.select().from(contexts).where(eq(contexts.id, contextId)).get()?.checkpointMapping
    tx.update(contexts)
      .set({
        checkpointMapping: {
          ...checkpoint,
          child: {
            ...checkpoint?.child,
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
    binding: Pick<AgentSessionContextRow, 'sessionId' | 'backendId'> & {
      anchorMessageId?: string | null
    } & Partial<
        Pick<
          AgentSessionContextRow,
          | 'id'
          | 'nativeThreadId'
          | 'bindingState'
          | 'status'
          | 'handoffCutoffMessageId'
          | 'handoffStatus'
          | 'checkpointMapping'
          | 'localModel'
        >
      >
  ): AgentSessionContextRow {
    this.backendTx(tx, binding.backendId)
    if (!binding.anchorMessageId && !binding.handoffCutoffMessageId) {
      throw new Error('Branch anchor or handoff cutoff is required')
    }
    const derivedStatus =
      binding.status ?? (binding.bindingState === 'bound' && binding.nativeThreadId ? 'active' : 'pending')
    const nativeId = binding.nativeThreadId
    const existing = nativeId
      ? tx
          .select()
          .from(contexts)
          .where(
            and(
              eq(contexts.sessionId, binding.sessionId),
              eq(contexts.backendId, binding.backendId),
              eq(contexts.nativeThreadId, nativeId)
            )
          )
          .get()
      : undefined
    if (existing) {
      if (existing.anchorMessageId && binding.anchorMessageId && existing.anchorMessageId !== binding.anchorMessageId)
        throw new Error('Native context already belongs to another branch')
      return tx
        .update(contexts)
        .set({ ...binding, status: binding.status ?? existing.status })
        .where(eq(contexts.id, existing.id))
        .returning()
        .get()
    }
    return tx
      .insert(contexts)
      .values({ ...binding, anchorMessageId: binding.anchorMessageId ?? null, status: derivedStatus })
      .returning()
      .get()
  }

  branchTx(tx: DbOrTx, sessionId: string, messageId: string): AgentSessionContextRow | undefined {
    const resolved = this.resolveBranchContextTx(tx, sessionId, messageId).branchContext?.row
    if (resolved && resolved.status !== 'reclaimable') return resolved
    const [anchor] = tx.all<{ id: string }>(sql`
      WITH RECURSIVE path(id, parent_id) AS (
        SELECT id, parent_id FROM agent_session_message WHERE session_id = ${sessionId} AND id = ${messageId}
        UNION SELECT m.id, m.parent_id FROM path JOIN agent_session_message m ON m.id = path.parent_id
        WHERE m.session_id = ${sessionId}
      )
      SELECT c.id FROM path CROSS JOIN agent_session_context c
      WHERE c.session_id = ${sessionId} AND c.anchor_message_id = path.id AND c.status != 'reclaimable' LIMIT 1
    `)
    return anchor && tx.select().from(contexts).where(eq(contexts.id, anchor.id)).get()
  }

  detachBranchTx(tx: DbOrTx, contextId: string): AgentSessionContextRow {
    // Keep row for message.context_id FK & child references while marking storage reclaimable.
    return tx
      .update(contexts)
      .set({
        anchorMessageId: null,
        nativeThreadId: null,
        bindingState: 'pending',
        status: 'reclaimable',
        handoffStatus: 'none',
        handoffCutoffMessageId: null,
        updatedAt: Date.now()
      })
      .where(eq(contexts.id, contextId))
      .returning()
      .get()
  }

  rebuildFileBranch(context: AgentSessionContextRow): AgentSessionContextRow {
    let detached: AgentSessionContextRow | undefined
    const reserved = application.get('DbService').withWriteTx((tx) => {
      const anchorMessageId =
        context.anchorMessageId ??
        getAgentSessionHead(tx, context.sessionId) ??
        ensureAgentSessionRootTx(tx, context.sessionId)
      const current = this.branchTx(tx, context.sessionId, anchorMessageId)
      if (!current) throw new Error('The branch no longer exists')
      if (current.id !== context.id) return current
      const cutoff = getAgentSessionHead(tx, context.sessionId) ?? anchorMessageId
      detached = this.detachBranchTx(tx, context.id)
      const freshAnchor = this.hasSessionAnchorTx(tx, context.sessionId, anchorMessageId) ? null : anchorMessageId
      return this.reserveBranchTx(tx, {
        sessionId: context.sessionId,
        backendId: context.backendId,
        anchorMessageId: freshAnchor,
        nativeThreadId: uuid(),
        status: 'pending',
        handoffCutoffMessageId: cutoff,
        handoffStatus: cutoff ? 'pending' : 'none',
        checkpointMapping: { referenceHistory: true }
      })
    })
    if (detached) this.notifyReclaimable([detached])
    return reserved
  }

  publishBranchTx(tx: DbOrTx, sessionId: string, nativeId: string, checkpointMapping: Record<string, unknown>): void {
    const head = getAgentSessionHead(tx, sessionId)
    const context =
      (head ? this.branchTx(tx, sessionId, head) : undefined) ??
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
    const legacyFork: Record<string, unknown> = {}
    for (const [msgId, value] of Object.entries(checkpointMapping)) {
      if (validIds.has(msgId)) {
        const existing = RuntimeForkAnchorSchema.safeParse(this.readCheckpointTx(tx, context.id, msgId))
        const payload =
          typeof value === 'object' && value !== null && 'checkpoint' in value
            ? value
            : { ...(existing.success ? existing.data : {}), checkpoint: value }
        this.saveCheckpointTx(tx, context.id, msgId, payload)
      } else {
        legacyFork[msgId] = value
      }
    }
    this.activateContextTx(tx, context.id, nativeId, { supersedeSession: false })
    if (Object.keys(legacyFork).length > 0) {
      tx.update(contexts)
        .set({
          checkpointMapping: {
            ...context.checkpointMapping,
            fork: legacyFork,
            claudeCodeReplay: context.checkpointMapping?.claudeCodeReplay
          }
        })
        .where(eq(contexts.id, context.id))
        .run()
    }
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
    const branch = this.branchTx(tx, sessionId, messageId)
    if (binding.sessionId !== sessionId || (branch?.id !== contextId && binding.status === 'reclaimable'))
      throw new Error('Native output belongs to another branch')
    if (binding.nativeThreadId !== nativeId) throw new Error('Native context identity cannot change')
    return this.activateContextTx(tx, contextId, nativeId, options)
  }

  ensureBackendTx(
    tx: DbOrTx,
    locator: AgentRuntimeLocator,
    state: AgentRuntimeBackendRow['state']
  ): AgentRuntimeBackendRow {
    const parsed = locatorSchema.parse(locator)
    if (parsed.kind === 'local') throw new Error('A local backend requires a provider')
    const existing = tx.select().from(backends).where(eq(backends.locator, parsed)).get()
    return existing ?? tx.insert(backends).values({ locator: parsed, state }).returning().get()
  }

  ensureLocalBackendTx(tx: DbOrTx, providerId: string): AgentRuntimeBackendRow {
    const existing = tx.select().from(backends).where(eq(backends.localProviderId, providerId)).get()
    return (
      existing ??
      tx
        .insert(backends)
        .values({ locator: { version: 1, kind: 'local' }, state: 'bound', localProviderId: providerId })
        .returning()
        .get()
    )
  }

  backend(id: string): AgentRuntimeBackendRow {
    return this.backendTx(application.get('DbService').getDb(), id)
  }

  backendTx(tx: DbOrTx, id: string): AgentRuntimeBackendRow {
    const row = tx.select().from(backends).where(eq(backends.id, id)).get()
    if (!row) throw new Error('Runtime backend does not exist')
    return { ...row, locator: locatorSchema.parse(row.locator) }
  }

  bindBackend(id: string): void {
    application.get('DbService').withWriteTx((tx) => {
      if (this.backendTx(tx, id).state === 'bound') return
      tx.update(backends).set({ state: 'bound', updatedAt: Date.now() }).where(eq(backends.id, id)).run()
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

  setLocalModelTx(tx: DbOrTx, contextId: string, localModel: NonNullable<AgentSessionContextRow['localModel']>) {
    return tx.update(contexts).set({ localModel }).where(eq(contexts.id, contextId)).returning().get()
  }

  bindContext(
    id: string,
    nativeThreadId: string,
    options: { supersedeSession?: boolean; deliverHandoff?: boolean } = {}
  ): AgentSessionContextRow {
    const result = this.activateContext(id, nativeThreadId, options)
    return result.activated
  }

  activateContext(
    id: string,
    nativeThreadId: string,
    options: { supersedeSession?: boolean; deliverHandoff?: boolean } = {}
  ): ActivateContextResult {
    const result = application.get('DbService').withWriteTx((tx) => {
      const row = this.contextTx(tx, id)
      if (!nativeThreadId.trim()) throw new Error('Native thread identity is empty')
      if (row.nativeThreadId && row.nativeThreadId !== nativeThreadId) {
        throw new Error('Native context identity cannot change')
      }
      // Pending handoffs (from cross-harness switch/rebuild) bind their native id first and commit
      // active/delivered once native input admission confirms, unless explicitly forced by caller.
      if (row.handoffStatus === 'pending' && !options.deliverHandoff && !options.supersedeSession) {
        const boundPending = tx
          .update(contexts)
          .set({ nativeThreadId, bindingState: 'bound', updatedAt: Date.now() })
          .where(eq(contexts.id, id))
          .returning()
          .get()
        return { activated: boundPending, superseded: [] }
      }
      return this.activateContextTx(tx, id, nativeThreadId, options)
    })
    this.notifyReclaimable(result.superseded)
    return result
  }

  /** Commit a pending context (and deliver any pending handoff) once native input is admitted. */
  confirmNativeAdmission(contextId: string): ActivateContextResult | undefined {
    const result = application.get('DbService').withWriteTx((tx) => {
      const row = tx.select().from(contexts).where(eq(contexts.id, contextId)).get()
      if (!row || !row.nativeThreadId || row.status === 'reclaimable') return undefined
      if (row.status === 'active' && row.handoffStatus !== 'pending') {
        return { activated: row, superseded: [] }
      }
      return this.activateContextTx(tx, row.id, row.nativeThreadId, {
        supersedeSession: row.parentContextId === null && row.handoffStatus === 'pending'
      })
    })
    if (result?.superseded.length) this.notifyReclaimable(result.superseded)
    return result
  }
}

export const agentSessionContextService = new AgentSessionContextService()
