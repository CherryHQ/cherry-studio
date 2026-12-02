import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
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
  type AgentSessionContextRow,
  type AgentSessionCheckpoints,
  type ClaudeCodeReplayEntry
} from '@data/db/schemas/agentSessionContext'
import type { DbOrTx } from '@data/db/types'
import type { AgentType } from '@shared/data/types/agent'

import { ensureAgentSessionRootTx, getAgentSessionHead, readLiveBranchRuntimeTx } from './agentSessionMessageTree'
import { agentSessionService } from './AgentSessionService'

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

class AgentSessionContextService {
  private claudeCodeReplayContext(tx: DbOrTx, sessionId: string) {
    return tx
      .select({ id: contexts.id, checkpoint: contexts.checkpointMapping })
      .from(contexts)
      .innerJoin(backends, eq(backends.id, contexts.backendId))
      .where(
        and(
          eq(contexts.sessionId, sessionId),
          isNull(contexts.parentContextId),
          isNotNull(contexts.anchorMessageId),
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

  reclaimableDurableBackends(backendId?: string): { id: string }[] {
    return application
      .get('DbService')
      .getDb()
      .select({ id: backends.id })
      .from(backends)
      .where(
        and(
          backendId ? eq(backends.id, backendId) : undefined,
          eq(backends.state, 'bound'),
          eq(backends.needsRecoveryCheck, false),
          sql`json_extract(${backends.locator}, '$.kind') = 'pi-durable'`,
          sql`not exists (
            select 1 from ${contexts}
            where ${contexts.backendId} = ${backends.id}
              and (
                ${contexts.anchorMessageId} is not null
                or json_extract(${contexts.checkpointMapping}, '$.runtimeHistoryOnly') is not 1
              )
          )`
        )
      )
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
          isNull(sessions.deletedAt)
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
          isNull(sessions.deletedAt)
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
          isNotNull(contexts.anchorMessageId),
          isNull(sessions.deletedAt)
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
    binding: Pick<AgentSessionContextRow, 'sessionId' | 'backendId' | 'anchorMessageId'> &
      Partial<
        Pick<AgentSessionContextRow, 'id' | 'nativeThreadId' | 'bindingState' | 'checkpointMapping' | 'localModel'>
      >
  ): AgentSessionContextRow {
    this.backendTx(tx, binding.backendId)
    if (!binding.anchorMessageId) throw new Error('Branch anchor is required')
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
      if (existing.checkpointMapping?.runtimeHistoryOnly)
        throw new Error('Historical native context cannot be attached')
      if (existing.anchorMessageId && existing.anchorMessageId !== binding.anchorMessageId)
        throw new Error('Native context already belongs to another branch')
      return tx.update(contexts).set(binding).where(eq(contexts.id, existing.id)).returning().get()
    }
    return tx.insert(contexts).values(binding).returning().get()
  }

  branchTx(tx: DbOrTx, sessionId: string, messageId: string) {
    const [anchor] = tx.all<{ id: string }>(sql`
      WITH RECURSIVE path(id, parent_id) AS (
        SELECT id, parent_id FROM agent_session_message WHERE session_id = ${sessionId} AND id = ${messageId}
        UNION SELECT m.id, m.parent_id FROM path JOIN agent_session_message m ON m.id = path.parent_id
        WHERE m.session_id = ${sessionId}
      )
      SELECT c.id FROM path CROSS JOIN agent_session_context c
      WHERE c.session_id = ${sessionId} AND c.anchor_message_id = path.id LIMIT 1
    `)
    return anchor && tx.select().from(contexts).where(eq(contexts.id, anchor.id)).get()
  }

  branchKindTx(tx: DbOrTx, sessionId: string, messageId: string): AgentRuntimeLocator['kind'] | undefined {
    const branch = this.branchTx(tx, sessionId, messageId)
    return branch ? this.backendTx(tx, branch.backendId).locator.kind : undefined
  }

  branchKind(sessionId: string, messageId?: string | null): AgentRuntimeLocator['kind'] | undefined {
    if (!messageId) return undefined
    return this.branchKindTx(application.get('DbService').getDb(), sessionId, messageId)
  }

  /** Prefer a live branch context's backend kind; fall back to the Agent's type when absent or retired. */
  resolveRuntimeTypeTx(tx: DbOrTx, sessionId: string, fallbackType: AgentType, messageId?: string | null): AgentType {
    return readLiveBranchRuntimeTx(tx, sessionId, messageId ?? undefined) ?? fallbackType
  }

  resolveRuntimeType(sessionId: string, fallbackType: AgentType, messageId?: string | null): AgentType {
    return this.resolveRuntimeTypeTx(application.get('DbService').getDb(), sessionId, fallbackType, messageId)
  }

  detachBranchTx(tx: DbOrTx, contextId: string): void {
    // Retain the context row for historical input and child archive references.
    tx.update(contexts)
      .set({ anchorMessageId: null, nativeThreadId: null, bindingState: 'pending', updatedAt: Date.now() })
      .where(eq(contexts.id, contextId))
      .run()
  }

  /** Detach a retired-runtime branch anchor while keeping its historical native thread identity intact. */
  detachRetiredBranchTx(tx: DbOrTx, contextId: string): void {
    tx.update(contexts).set({ anchorMessageId: null, updatedAt: Date.now() }).where(eq(contexts.id, contextId)).run()
  }

  detachSessionBranchesTx(tx: DbOrTx, sessionId: string): void {
    tx.update(contexts)
      .set({
        anchorMessageId: null,
        checkpointMapping: sql`json_set(coalesce(${contexts.checkpointMapping}, '{}'), '$.runtimeHistoryOnly', json('true'))`,
        updatedAt: Date.now()
      })
      .where(and(eq(contexts.sessionId, sessionId), isNull(contexts.parentContextId)))
      .run()
  }

  rebuildFileBranch(context: AgentSessionContextRow): AgentSessionContextRow {
    return application.get('DbService').withWriteTx((tx) => {
      const anchorMessageId = context.anchorMessageId!
      const current = this.branchTx(tx, context.sessionId, anchorMessageId)
      if (!current) throw new Error('The branch no longer exists')
      if (current.id !== context.id) return current
      this.detachBranchTx(tx, context.id)
      return this.reserveBranchTx(tx, {
        sessionId: context.sessionId,
        backendId: context.backendId,
        anchorMessageId,
        nativeThreadId: uuid(),
        checkpointMapping: { referenceHistory: true }
      })
    })
  }

  publishBranchTx(tx: DbOrTx, sessionId: string, nativeId: string, checkpointMapping: Record<string, unknown>): void {
    const context = this.branchTx(tx, sessionId, getAgentSessionHead(tx, sessionId)!)
    if (context?.nativeThreadId !== nativeId) throw new Error('Native edit identity does not match the selected branch')
    tx.update(contexts)
      .set({
        nativeThreadId: nativeId,
        bindingState: 'bound',
        checkpointMapping: { fork: checkpointMapping, claudeCodeReplay: context.checkpointMapping?.claudeCodeReplay }
      })
      .where(eq(contexts.id, context.id))
      .run()
  }

  confirmBranchTx(tx: DbOrTx, contextId: string, sessionId: string, messageId: string, nativeId: string): void {
    const binding = this.contextTx(tx, contextId)
    if (binding.sessionId !== sessionId || this.branchTx(tx, sessionId, messageId)?.id !== contextId)
      throw new Error('Native output belongs to another branch')
    if (binding.nativeThreadId !== nativeId) throw new Error('Native context identity cannot change')
    tx.update(contexts).set({ nativeThreadId: nativeId, bindingState: 'bound' }).where(eq(contexts.id, contextId)).run()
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

  bindContext(id: string, nativeThreadId: string): AgentSessionContextRow {
    if (!nativeThreadId.trim()) throw new Error('Native thread identity is empty')
    return application.get('DbService').withWriteTx((tx) => {
      const row = this.contextTx(tx, id)
      if (row.nativeThreadId && row.nativeThreadId !== nativeThreadId) {
        throw new Error('Native context identity cannot change')
      }
      return tx
        .update(contexts)
        .set({ nativeThreadId, bindingState: 'bound', updatedAt: Date.now() })
        .where(eq(contexts.id, id))
        .returning()
        .get()
    })
  }
}

export const agentSessionContextService = new AgentSessionContextService()
