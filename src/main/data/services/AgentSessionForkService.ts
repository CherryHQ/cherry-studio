import { and, eq, inArray, ne, or } from 'drizzle-orm'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable, type AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import type { DbOrTx } from '@data/db/types'
import type { UniqueModelId } from '@shared/data/types/model'

import { agentSessionContextService } from './AgentSessionContextService'
import { agentSessionMessageService } from './AgentSessionMessageService'
import { agentSessionPathIds, readAgentSessionPath } from './agentSessionMessageTree'
import type { AgentSessionMessageRecord } from './agentSessionMessageTree'
import { agentSessionService } from './AgentSessionService'

export class AgentSessionForkSourceError extends Error {
  constructor(readonly reason: 'source_missing' | 'source_changed') {
    super(reason)
    this.name = 'AgentSessionForkSourceError'
  }
}

export class AgentSessionForkService {
  readBindingsTx(tx: DbOrTx, sessionId: string, messageId: string) {
    const pathIds = agentSessionPathIds(sessionId, messageId)
    const msgContextIds = tx
      .select({ id: agentSessionMessageTable.contextId })
      .from(agentSessionMessageTable)
      .where(and(eq(agentSessionMessageTable.sessionId, sessionId), inArray(agentSessionMessageTable.id, pathIds)))
      .groupBy(agentSessionMessageTable.contextId)
    const branchContextId = agentSessionContextService.resolveBranchContextTx(tx, sessionId, messageId).branchContext
      ?.row.id
    return tx
      .select({
        id: agentSessionContextTable.id,
        runtimeKind: agentSessionContextTable.runtimeKind,
        durableStoreId: agentSessionContextTable.durableStoreId,
        localProviderId: agentSessionContextTable.localProviderId,
        runtimeMeta: agentSessionContextTable.runtimeMeta,
        nativeThreadId: agentSessionContextTable.nativeThreadId,
        status: agentSessionContextTable.status
      })
      .from(agentSessionContextTable)
      .where(
        and(
          eq(agentSessionContextTable.sessionId, sessionId),
          ne(agentSessionContextTable.status, 'reclaimable'),
          branchContextId
            ? or(inArray(agentSessionContextTable.id, msgContextIds), eq(agentSessionContextTable.id, branchContextId))
            : inArray(agentSessionContextTable.id, msgContextIds)
        )
      )
      .orderBy(agentSessionContextTable.id)
      .all()
  }

  readHistoryBoundaries(sessionId: string, messageIds: readonly string[]) {
    if (!messageIds.length) return []
    const db = application.get('DbService').getDb()
    const histories = [agentSessionMessageService.readRunHistoryTx(db, sessionId)]
    return messageIds.flatMap((id) => {
      for (const history of histories) {
        const resolved = history.inspect(id)
        if (resolved) return [resolved]
      }
      const history = agentSessionMessageService.readRunHistoryTx(db, sessionId, id)
      histories.push(history)
      const resolved = history.inspect(id)
      return resolved ? [resolved] : []
    })
  }

  private readTx(
    tx: DbOrTx,
    sourceSessionId: string,
    messageId: string,
    excludedIds: readonly string[],
    beforeInput = false
  ) {
    const source = tx
      .select({ session: agentSessionTable, workspace: agentWorkspaceTable, agent: agentTable })
      .from(agentSessionTable)
      .innerJoin(agentWorkspaceTable, eq(agentWorkspaceTable.id, agentSessionTable.workspaceId))
      .innerJoin(agentTable, eq(agentTable.id, agentSessionTable.agentId))
      .where(eq(agentSessionTable.id, sourceSessionId))
      .get()
    if (!source || source.session.deletedAt || source.agent.deletedAt)
      throw new AgentSessionForkSourceError('source_missing')
    const rows = beforeInput ? readAgentSessionPath(tx, sourceSessionId, messageId, true) : undefined
    if (rows && (rows.at(-1)?.id !== messageId || rows.at(-1)?.role !== 'user' || rows.at(-1)?.delivery))
      throw new AgentSessionForkSourceError('source_missing')
    const messages: Array<AgentSessionMessageRecord & { forkAnchor?: unknown }> | undefined = rows
      ? rows.slice(0, -1)
      : agentSessionMessageService.readForkPrefixTx(tx, sourceSessionId, messageId, excludedIds)
    if (!messages) throw new AgentSessionForkSourceError('source_missing')
    return { ...source, messages, contexts: this.readBindingsTx(tx, sourceSessionId, messageId) }
  }

  read(sourceSessionId: string, messageId: string, excludedIds: readonly string[] = [], beforeInput = false) {
    return application
      .get('DbService')
      .getDb()
      .transaction((tx) => this.readTx(tx, sourceSessionId, messageId, excludedIds, beforeInput))
  }

  hasPublishedSession(sessionId: string): boolean {
    return Boolean(
      application
        .get('DbService')
        .getDb()
        .select({ id: agentSessionTable.id })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.id, sessionId))
        .get()
    )
  }

  commitTx(
    tx: DbOrTx,
    input: {
      targetSessionId: string
      createdAt: number
      source: ReturnType<AgentSessionForkService['read']>
      excludedIds: readonly string[]
      beforeInput?: boolean
      messageId: string
      messages: AgentSessionMessageRecord[]
      contexts: Array<
        Pick<AgentSessionContextRow, 'runtimeKind' | 'durableStoreId' | 'localProviderId' | 'runtimeMeta'> & {
          id?: string
          nativeThreadId: string
        }
      >
      checkpoints?: ReadonlyArray<{ contextId: string; messageId: string; checkpoint: unknown }>
    }
  ): void {
    const { source } = input
    const current = this.readTx(tx, source.session.id, input.messageId, input.excludedIds, input.beforeInput)
    // Appending after the boundary is allowed. Changes to the chosen prefix, Agent, cwd or model are not.
    if (
      current.agent.type !== source.agent.type ||
      current.agent.id !== source.agent.id ||
      current.workspace.id !== source.workspace.id ||
      current.workspace.path !== source.workspace.path ||
      current.session.model !== source.session.model ||
      JSON.stringify(current.session.localModel ?? null) !== JSON.stringify(source.session.localModel ?? null) ||
      JSON.stringify(current.messages) !== JSON.stringify(source.messages) ||
      JSON.stringify(current.contexts) !== JSON.stringify(source.contexts)
    )
      throw new AgentSessionForkSourceError('source_changed')
    // Allocate the suffix in the publishing transaction so concurrent forks cannot claim the same name.
    const names = new Set(
      tx
        .select({ name: agentSessionTable.name })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.agentId, current.agent.id))
        .all()
        .map((row) => row.name)
    )
    const suffixPattern = /^(.*?)(\s*)\((\d+)\)$/s
    const suffix = current.session.name.match(suffixPattern)
    const baseName = suffix ? suffix[1] : current.session.name
    const separator = suffix ? suffix[2] : ' '
    let number = 1n
    for (const name of names) {
      const existing = name.match(suffixPattern)
      if (existing?.[1] === baseName) {
        const next = BigInt(existing[3]) + 1n
        if (next > number) number = next
      }
    }
    agentSessionService.createTx(
      tx,
      input.targetSessionId,
      {
        agentId: source.agent.id,
        name: `${baseName}${separator}(${number})`,
        description: source.session.description,
        model: (source.session.model ?? undefined) as UniqueModelId | undefined,
        workspace:
          source.workspace.type === 'system' ? { type: 'system' } : { type: 'user', workspaceId: source.workspace.id }
      },
      'conversation',
      input.createdAt,
      null,
      source.session.localModel ?? null
    )
    agentSessionMessageService.insertForkMessagesTx(
      tx,
      input.targetSessionId,
      input.messages.map((row) => ({ ...row, contextId: null }))
    )
    for (const binding of input.contexts) {
      const context = agentSessionContextService.reserveBranchTx(tx, {
        id: binding.id,
        sessionId: input.targetSessionId,
        runtimeKind: binding.runtimeKind,
        durableStoreId: binding.durableStoreId,
        localProviderId: binding.localProviderId,
        runtimeMeta: binding.runtimeMeta,
        nativeThreadId: binding.nativeThreadId,
        status: 'active'
      })
      agentSessionContextService.activateContextTx(tx, context.id, binding.nativeThreadId, { supersedeSession: false })
    }
    const targetContextIds = new Set(input.contexts.map((binding) => binding.id))
    for (const row of input.messages) {
      if (input.beforeInput && row.inputContextId && targetContextIds.has(row.inputContextId) && row.nativeInputId) {
        tx.update(agentSessionMessageTable)
          .set({ inputContextId: row.inputContextId, nativeInputId: row.nativeInputId })
          .where(eq(agentSessionMessageTable.id, row.id))
          .run()
      }
      if (row.contextId && targetContextIds.has(row.contextId)) {
        tx.update(agentSessionMessageTable)
          .set({ contextId: row.contextId })
          .where(eq(agentSessionMessageTable.id, row.id))
          .run()
      }
    }
    for (const entry of input.checkpoints ?? []) {
      agentSessionContextService.saveCheckpointTx(tx, entry.contextId, entry.messageId, entry.checkpoint)
    }
  }
}

export const agentSessionForkService = new AgentSessionForkService()
