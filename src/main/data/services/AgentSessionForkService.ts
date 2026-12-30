import { and, eq, inArray, ne, notInArray, or } from 'drizzle-orm'

import { application } from '@application'
import type { PluginEntityWriteIntent } from '@cherrystudio/plugin-sdk/server'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable, type AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import type { DbOrTx } from '@data/db/types'
import type { UniqueModelId } from '@shared/data/types/model'

import { agentSessionContextService } from './AgentSessionContextService'
import { agentSessionMessageService } from './AgentSessionMessageService'
import { agentSessionPathIds } from './agentSessionMessageTree'
import type { AgentSessionMessageRecord } from './agentSessionMessageTree'
import type { RunHistoryBoundary } from './agentSessionRunHistory'
import { agentSessionService } from './AgentSessionService'
import { agentWorkspaceEnvironmentService } from './AgentWorkspaceEnvironmentService'
import { pluginStorageService } from './PluginStorageService'

export interface ProvisionedForkEnvironment {
  pluginId: string
  provisionerId: string
  path: string
  name: string
  provisionerStateJson: string
  entityWrites?: readonly PluginEntityWriteIntent[]
}

export class AgentSessionForkSourceError extends Error {
  constructor(readonly reason: 'source_missing' | 'source_changed' | 'tail_changed') {
    super(reason)
    this.name = 'AgentSessionForkSourceError'
  }
}

/** A task run's fork: a background session of the task that works in the source's workspace, not a copy. */
export type AgentSessionTaskRunForkTarget = { taskId: string; name: string }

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
        status: agentSessionContextTable.status,
        projectionState: agentSessionContextTable.projectionState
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
    return agentSessionMessageService.readHistoryBoundariesTx(db, sessionId, messageIds)
  }

  /** The newest placed row on the session's active branch that `accept` takes. */
  findLatestHistoryBoundary(sessionId: string, accept: (boundary: RunHistoryBoundary) => boolean) {
    const db = application.get('DbService').getDb()
    return agentSessionMessageService.readRunHistoryTx(db, sessionId).findLatest(accept)
  }

  private readTx(tx: DbOrTx, sourceSessionId: string, messageId: string, excludedIds: readonly string[]) {
    const source = tx
      .select({
        session: agentSessionTable,
        workspace: agentWorkspaceTable,
        environment: agentWorkspaceEnvironmentTable,
        agent: agentTable
      })
      .from(agentSessionTable)
      .innerJoin(agentWorkspaceTable, eq(agentWorkspaceTable.id, agentSessionTable.workspaceId))
      .leftJoin(agentWorkspaceEnvironmentTable, eq(agentWorkspaceEnvironmentTable.id, agentSessionTable.environmentId))
      .innerJoin(agentTable, eq(agentTable.id, agentSessionTable.agentId))
      .where(eq(agentSessionTable.id, sourceSessionId))
      .get()
    if (!source || source.session.deletedAt || source.agent.deletedAt)
      throw new AgentSessionForkSourceError('source_missing')
    const messages = agentSessionMessageService.readForkPrefixTx(tx, sourceSessionId, messageId, excludedIds)
    if (!messages) throw new AgentSessionForkSourceError('source_missing')
    return { ...source, messages, contexts: this.readBindingsTx(tx, sourceSessionId, messageId) }
  }

  read(sourceSessionId: string, messageId: string, excludedIds: readonly string[] = []) {
    return application
      .get('DbService')
      .getDb()
      .transaction((tx) => this.readTx(tx, sourceSessionId, messageId, excludedIds))
  }

  readSessionAgentIdTx(tx: DbOrTx, sessionId: string): string | null {
    return (
      tx
        .select({ agentId: agentSessionTable.agentId })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.id, sessionId))
        .get()?.agentId ?? null
    )
  }

  /**
   * True when `contextId` has not diverged from its native prefix and no surviving message in
   * `sessionId` belonging to `contextId` exists outside `includedMessageIds`.
   */
  isExclusiveContextTailTx(
    tx: DbOrTx,
    sessionId: string,
    contextId: string,
    includedMessageIds: readonly string[]
  ): boolean {
    const context = tx
      .select({
        status: agentSessionContextTable.status,
        projectionState: agentSessionContextTable.projectionState
      })
      .from(agentSessionContextTable)
      .where(and(eq(agentSessionContextTable.id, contextId), eq(agentSessionContextTable.sessionId, sessionId)))
      .get()
    if (!context || context.status === 'reclaimable' || context.projectionState?.nativePrefixDiverged) {
      return false
    }
    const contextMatch = or(
      eq(agentSessionMessageTable.contextId, contextId),
      eq(agentSessionMessageTable.inputContextId, contextId)
    )
    const outside = tx
      .select({ id: agentSessionMessageTable.id })
      .from(agentSessionMessageTable)
      .where(
        includedMessageIds.length > 0
          ? and(
              eq(agentSessionMessageTable.sessionId, sessionId),
              contextMatch,
              notInArray(agentSessionMessageTable.id, [...includedMessageIds])
            )
          : and(eq(agentSessionMessageTable.sessionId, sessionId), contextMatch)
      )
      .limit(1)
      .get()
    return outside === undefined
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
      targetEnvironment?: ProvisionedForkEnvironment | { id: string; path: string } | null
      createdAt: number
      source: ReturnType<AgentSessionForkService['read']>
      excludedIds: readonly string[]
      messageId: string
      messages: AgentSessionMessageRecord[]
      contexts: Array<
        Pick<AgentSessionContextRow, 'runtimeKind' | 'durableStoreId' | 'localProviderId' | 'runtimeMeta'> & {
          id?: string
          nativeThreadId: string
        }
      >
      checkpoints?: ReadonlyArray<{ contextId: string; messageId: string; checkpoint: unknown }>
      strictContextTailIds?: readonly string[]
      taskRun?: AgentSessionTaskRunForkTarget
    }
  ): void {
    const { source } = input
    const current = this.readTx(tx, source.session.id, input.messageId, input.excludedIds)
    // Appending after the boundary is allowed. Changes to the chosen prefix, Agent, cwd or model are not.
    if (
      current.agent.type !== source.agent.type ||
      current.agent.id !== source.agent.id ||
      current.workspace.id !== source.workspace.id ||
      current.workspace.path !== source.workspace.path ||
      current.environment?.id !== source.environment?.id ||
      current.environment?.path !== source.environment?.path ||
      current.environment?.releasedAt !== source.environment?.releasedAt ||
      current.session.model !== source.session.model ||
      JSON.stringify(current.session.localModel ?? null) !== JSON.stringify(source.session.localModel ?? null) ||
      JSON.stringify(current.messages) !== JSON.stringify(source.messages) ||
      JSON.stringify(current.contexts) !== JSON.stringify(source.contexts)
    )
      throw new AgentSessionForkSourceError('source_changed')
    if (input.strictContextTailIds?.length) {
      const includedIds = source.messages.map((row) => row.id)
      for (const contextId of input.strictContextTailIds) {
        if (!this.isExclusiveContextTailTx(tx, source.session.id, contextId, includedIds)) {
          throw new AgentSessionForkSourceError('tail_changed')
        }
      }
    }
    const { taskRun } = input
    const target = input.targetEnvironment === undefined ? source.environment : input.targetEnvironment
    const environment = !target
      ? null
      : 'id' in target
        ? agentWorkspaceEnvironmentService.assertBindableTx(tx, target.id, source.workspace.id, 'fork session')
        : agentWorkspaceEnvironmentService.createTx(tx, { ...target, workspaceId: source.workspace.id })
    if (target && environment?.path !== target.path) throw new AgentSessionForkSourceError('source_changed')
    agentSessionService.createTx(
      tx,
      input.targetSessionId,
      {
        agentId: source.agent.id,
        name: taskRun?.name ?? this.forkNameTx(tx, current.agent.id, current.session.name),
        description: source.session.description,
        model: (source.session.model ?? undefined) as UniqueModelId | undefined,
        workspace: taskRun
          ? { type: 'shared', workspaceId: source.workspace.id }
          : source.workspace.type === 'system'
            ? { type: 'system' }
            : { type: 'user', workspaceId: source.workspace.id }
      },
      taskRun ? 'background' : 'conversation',
      input.createdAt,
      taskRun?.taskId ?? null,
      source.session.localModel ?? null,
      environment?.id ?? null
    )
    if (environment && target && 'entityWrites' in target && target.entityWrites?.length) {
      pluginStorageService.applyEntityWriteIntentsTx(
        tx,
        {
          'created-session': input.targetSessionId,
          'created-workspace': source.workspace.id,
          'created-environment': environment.id
        },
        target.entityWrites.map((intent) => ({ pluginId: target.pluginId, intent }))
      )
    }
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
    const messageIdsByContext = new Map<string, string[]>()
    for (const row of input.messages) {
      if (row.contextId && targetContextIds.has(row.contextId)) {
        const ids = messageIdsByContext.get(row.contextId)
        if (ids) ids.push(row.id)
        else messageIdsByContext.set(row.contextId, [row.id])
      }
    }
    for (const [contextId, messageIds] of messageIdsByContext) {
      for (let i = 0; i < messageIds.length; i += 500) {
        tx.update(agentSessionMessageTable)
          .set({ contextId })
          .where(inArray(agentSessionMessageTable.id, messageIds.slice(i, i + 500)))
          .run()
      }
    }
    for (const entry of input.checkpoints ?? []) {
      agentSessionContextService.saveCheckpointTx(tx, entry.contextId, entry.messageId, entry.checkpoint)
    }
  }

  /** Allocate the suffix in the publishing transaction so concurrent forks cannot claim the same name. */
  private forkNameTx(tx: DbOrTx, agentId: string, sessionName: string): string {
    const names = new Set(
      tx
        .select({ name: agentSessionTable.name })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.agentId, agentId))
        .all()
        .map((row) => row.name)
    )
    const suffixPattern = /^(.*?)(\s*)\((\d+)\)$/s
    const suffix = sessionName.match(suffixPattern)
    const baseName = suffix ? suffix[1] : sessionName
    const separator = suffix ? suffix[2] : ' '
    let number = 1n
    for (const name of names) {
      const existing = name.match(suffixPattern)
      if (existing?.[1] === baseName) {
        const next = BigInt(existing[3]) + 1n
        if (next > number) number = next
      }
    }
    return `${baseName}${separator}(${number})`
  }
}

export const agentSessionForkService = new AgentSessionForkService()
