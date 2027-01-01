import { randomUUID } from 'node:crypto'

import { and, eq, inArray } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentTable } from '@data/db/schemas/agent'
import {
  type AgentChannelRow as ChannelRow,
  agentChannelSessionTable as channelSessionsTable,
  agentChannelTable as channelsTable,
  agentChannelTaskTable as channelTaskSubscriptionsTable,
  type InsertAgentChannelRow as InsertChannelRow
} from '@data/db/schemas/agentChannel'
import type { DbOrTx } from '@data/db/types'
import { nullsToUndefined, timestampToISO } from '@data/services/utils/rowMappers'
import { maskSecret } from '@data/vault/vaultMask'
import { type TransformVaultCredentials, channelSecrets } from '@data/vault/vaultMigration'
import { loggerService } from '@logger'
import { t } from '@main/i18n'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { DataApiErrorFactory, toDataApiError } from '@shared/data/api/errors'
import {
  ActiveAgentChannelConfigSchemasByType,
  AgentChannelConfigSchemasByType,
  type AgentChannelEntity,
  type AgentChannelType,
  type CreateAgentChannelDto
} from '@shared/data/api/schemas/agentChannels'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import {
  AGENT_WORKSPACE_TYPE,
  type AgentSessionWorkspaceSource,
  AgentSessionWorkspaceSourceSchema,
  type AgentWorkspaceReferenceItem
} from '@shared/data/api/schemas/agentWorkspaces'
import type { ChannelConfig, ChannelType } from '@shared/data/types/channel'
import { channelField } from '@shared/utils/vault'

const logger = loggerService.withContext('ChannelService')

function normalizeChannelConfig(config: unknown): Record<string, unknown> {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return {}
  const rest = { ...(config as Record<string, unknown>) }
  delete rest.type
  return rest
}

function validateChannelConfig(
  type: AgentChannelType,
  config: unknown,
  isActive: boolean
): AgentChannelEntity['config'] {
  const parsed = AgentChannelConfigSchemasByType[type].safeParse(normalizeChannelConfig(config))
  if (!parsed.success) throw toDataApiError(parsed.error)
  if (isActive) {
    const active = ActiveAgentChannelConfigSchemasByType[type].safeParse(parsed.data)
    if (!active.success) throw toDataApiError(active.error)
  }
  return parsed.data
}

type CreateChannelInput =
  | CreateAgentChannelDto
  | {
      type: ChannelConfig['type']
      name: string
      agentId?: string | null
      workspace: AgentSessionWorkspaceSource
      config: ChannelConfig | Record<string, unknown>
      isActive?: boolean
      // Narrow, not `string`: with the DB CHECK constraint gone this parameter type is
      // what stops an internal caller (one that bypasses the DataApi zod boundary) from
      // persisting a mode the SDK will reject at run time.
      permissionMode?: AgentPermissionMode | null
    }

function mapChannelCredentials(
  config: Record<string, unknown>,
  visit: (key: string, value: string) => string | undefined
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => [
      key,
      channelSecrets.has(key) && typeof value === 'string' ? visit(key, value) : value
    ])
  )
}

export class AgentChannelService {
  transformVaultCredentialsTx(tx: DbOrTx, transform: TransformVaultCredentials) {
    for (const row of tx.select().from(channelsTable).all()) {
      const field = transform('channels', [row.id])
      const config = mapChannelCredentials(row.config, (key, value) => field([key], 'channel.config', value))
      if (JSON.stringify(config) !== JSON.stringify(row.config)) {
        tx.update(channelsTable).set({ config }).where(eq(channelsTable.id, row.id)).run()
      }
    }
  }

  private rowToEntity(
    row: ChannelRow,
    tx: DbOrTx = application.get('DbService').getDb(),
    runtime = false
  ): AgentChannelEntity {
    const clean = nullsToUndefined(row)
    return {
      ...clean,
      type: row.type,
      config: mapChannelCredentials(normalizeChannelConfig(row.config), (key, value) =>
        runtime
          ? application.get('VaultService').getSecretTx(tx, channelField(row.id, key), value)
          : maskSecret(value, application.get('VaultService').getMaskedHintTx(tx, channelField(row.id, key)))
      ) as AgentChannelEntity['config'],
      workspace: row.workspace,
      permissionMode: (row.permissionMode ?? undefined) as AgentChannelEntity['permissionMode'],
      createdAt: timestampToISO(row.createdAt),
      updatedAt: timestampToISO(row.updatedAt)
    } as AgentChannelEntity
  }

  createChannel(data: CreateChannelInput): AgentChannelEntity {
    const channel = application.get('DbService').withWriteTx((tx) => this.createChannelTx(tx, data))
    this.notifyReadModelChange(channel.id, 'membership')
    return channel
  }

  /** Validates and inserts a channel inside the caller's write transaction; the caller notifies. */
  createChannelTx(tx: DbOrTx, data: CreateChannelInput): AgentChannelEntity {
    const isActive = data.isActive ?? true

    const id = randomUUID()
    const config = validateChannelConfig(data.type, data.config, isActive)
    const insertData: InsertChannelRow = {
      id,
      type: data.type,
      name: data.name,
      agentId: data.agentId,
      workspace: data.workspace,
      config: mapChannelCredentials(config, (key, value) =>
        application.get('VaultService').setSecretTx(tx, channelField(id, key), value)
      ),
      isActive,
      permissionMode: data.permissionMode ?? permissionModeOnBinding(tx, data.agentId)
    }
    assertPermissionModeSupported(tx, data.agentId, data.permissionMode)

    this.validateStreamBot(tx, data.type, config, isActive)
    const [row] = tx.insert(channelsTable).values(insertData).returning().all()
    if (!row) {
      throw DataApiErrorFactory.invalidOperation('create channel', 'database insert returned no row')
    }

    logger.info('Channel created', { channelId: row.id, type: data.type })
    return this.rowToEntity(row, tx)
  }

  getChannelTx(tx: DbOrTx, id: string): AgentChannelEntity | null {
    const result = tx.select().from(channelsTable).where(eq(channelsTable.id, id)).limit(1).all()
    return result[0] ? this.rowToEntity(result[0], tx) : null
  }

  getChannel(id: string): AgentChannelEntity | null {
    return this.getChannelTx(application.get('DbService').getDb(), id)
  }

  getChannelWithSecrets(id: string): AgentChannelEntity | null {
    const vault = application.getExisting('VaultService')
    if (vault && !vault.canAccessSecrets) vault.assertWritable()
    const db = application.get('DbService').getDb()
    const row = db.select().from(channelsTable).where(eq(channelsTable.id, id)).get()
    return row ? this.rowToEntity(row, db, true) : null
  }

  findBySessionId(sessionId: string): AgentChannelEntity | null {
    const database = application.get('DbService').getDb()
    const result = database
      .select({ channel: channelsTable })
      .from(channelSessionsTable)
      .innerJoin(channelsTable, eq(channelSessionsTable.channelId, channelsTable.id))
      .where(and(eq(channelSessionsTable.sessionId, sessionId), eq(channelSessionsTable.isActive, true)))
      .limit(1)
      .all()
    return result[0] ? this.rowToEntity(result[0].channel) : null
  }

  /** Deactivate active channel session bindings for a reassigned session and return affected channel IDs. */
  deactivateSessionTx(tx: DbOrTx, sessionId: string): string[] {
    const rows = tx
      .update(channelSessionsTable)
      .set({ isActive: false })
      .where(and(eq(channelSessionsTable.sessionId, sessionId), eq(channelSessionsTable.isActive, true)))
      .returning({ channelId: channelSessionsTable.channelId })
      .all()
    return [...new Set(rows.map((row) => row.channelId))]
  }

  getActiveSessionId(channelId: string, conversationId: string): string | null {
    const database = application.get('DbService').getDb()
    const [row] = database
      .select({ sessionId: channelSessionsTable.sessionId })
      .from(channelSessionsTable)
      .where(
        and(
          eq(channelSessionsTable.channelId, channelId),
          eq(channelSessionsTable.conversationId, conversationId),
          eq(channelSessionsTable.isActive, true)
        )
      )
      .limit(1)
      .all()
    return row?.sessionId ?? null
  }

  activateSessionTx(
    tx: DbOrTx,
    input: {
      channelId: string
      conversationId: string
      sessionId: string
    }
  ): void {
    tx.update(channelSessionsTable)
      .set({ isActive: false })
      .where(
        and(
          eq(channelSessionsTable.channelId, input.channelId),
          eq(channelSessionsTable.conversationId, input.conversationId),
          eq(channelSessionsTable.isActive, true)
        )
      )
      .run()
    tx.insert(channelSessionsTable)
      .values({ ...input, isActive: true })
      .run()
  }

  listChannels(filters?: { agentId?: string; type?: ChannelType }): AgentChannelEntity[] {
    const database = application.get('DbService').getDb()

    const agentCond = filters?.agentId ? eq(channelsTable.agentId, filters.agentId) : undefined
    const typeCond = filters?.type ? eq(channelsTable.type, filters.type) : undefined
    const where = agentCond && typeCond ? and(agentCond, typeCond) : (agentCond ?? typeCond)

    const rows = where
      ? database.select().from(channelsTable).where(where).all()
      : database.select().from(channelsTable).all()

    return rows.map((row) => this.rowToEntity(row))
  }

  listWorkspaceReferencesTx(tx: DbOrTx, workspaceId: string): AgentWorkspaceReferenceItem[] {
    return tx
      .select({ id: channelsTable.id, name: channelsTable.name, workspace: channelsTable.workspace })
      .from(channelsTable)
      .all()
      .filter((channel) => {
        const workspace = AgentSessionWorkspaceSourceSchema.safeParse(channel.workspace)
        return (
          workspace.success &&
          workspace.data.type === AGENT_WORKSPACE_TYPE.USER &&
          workspace.data.workspaceId === workspaceId
        )
      })
      .map(({ id, name }) => ({ id, name }))
  }

  resetWorkspaceReferencesTx(tx: DbOrTx, workspaceId: string): AgentWorkspaceReferenceItem[] {
    const references = this.listWorkspaceReferencesTx(tx, workspaceId)
    if (references.length === 0) return references

    tx.update(channelsTable)
      .set({ workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM } })
      .where(
        inArray(
          channelsTable.id,
          references.map((channel) => channel.id)
        )
      )
      .run()
    return references
  }

  /**
   * Add a chatId to the channel's activeChatIds if not already present.
   * Used to auto-track conversations when allowed_chat_ids is empty.
   */
  addActiveChatId(channelId: string, chatId: string): void {
    const channel = this.getChannel(channelId)
    if (!channel) return

    const existing = channel.activeChatIds ?? []
    if (existing.includes(chatId)) return

    this.updateChannel(channelId, { activeChatIds: [...existing, chatId] })
  }

  updateChannel(
    id: string,
    updates: Partial<
      Pick<ChannelRow, 'name' | 'agentId' | 'config' | 'isActive' | 'activeChatIds' | 'permissionMode'> & {
        workspace: AgentSessionWorkspaceSource
        configPatch: Record<string, unknown>
      }
    >
  ): AgentChannelEntity | null {
    const { configPatch, ...fields } = updates
    const result = application.get('DbService').withWriteTx((tx) => {
      const existing = tx.select().from(channelsTable).where(eq(channelsTable.id, id)).limit(1).all()[0]
      if (!existing) return null

      const isActive = updates.isActive ?? existing.isActive
      const credentialsChanged = configPatch !== undefined || updates.config !== undefined
      let config = existing.config
      if (credentialsChanged) {
        const previous = normalizeChannelConfig(existing.config)
        const patch = normalizeChannelConfig(configPatch ?? updates.config)
        const draft = configPatch !== undefined ? { ...previous, ...patch } : patch
        for (const key of channelSecrets) {
          if (!Object.hasOwn(patch, key)) {
            if (configPatch === undefined && previous[key])
              application.get('VaultService').deleteSecretTx(tx, channelField(id, key))
            continue
          }
          const value = patch[key]
          if (value !== null && typeof value !== 'string') continue
          const old = typeof previous[key] === 'string' ? previous[key] : undefined
          draft[key] = application.get('VaultService').setSecretTx(tx, channelField(id, key), value, old) ?? ''
        }
        config = draft
      }
      if (credentialsChanged || updates.isActive === true) {
        const resolved = mapChannelCredentials(config, (key, value) =>
          application.get('VaultService').getSecretTx(tx, channelField(id, key), value)
        )
        const validated = validateChannelConfig(existing.type, resolved, isActive)
        this.validateStreamBot(tx, existing.type, validated, isActive, id)
        config = Object.fromEntries(
          Object.entries(validated).map(([key, value]) => [
            key,
            channelSecrets.has(key) ? (config[key] ?? value) : value
          ])
        )
      }
      const agentId = updates.agentId !== undefined ? updates.agentId : existing.agentId
      if (updates.permissionMode !== undefined) {
        assertPermissionModeSupported(tx, agentId, updates.permissionMode)
      }
      if (agentId !== existing.agentId) {
        const mode = updates.permissionMode !== undefined ? updates.permissionMode : existing.permissionMode
        // Rebinding adopts the new Agent; an override its runtime cannot run falls back to that Agent's default.
        if (!mode || !supportsPermissionMode(tx, agentId, mode)) {
          fields.permissionMode = permissionModeOnBinding(tx, agentId)
        }
      }
      const normalizedUpdates = { ...fields, config }
      const updated = tx
        .update(channelsTable)
        .set(normalizedUpdates)
        .where(eq(channelsTable.id, id))
        .returning()
        .all()[0]
      if (updates.agentId !== undefined && updates.agentId !== existing.agentId) {
        tx.delete(channelTaskSubscriptionsTable).where(eq(channelTaskSubscriptionsTable.channelId, id)).run()
      }
      return updated ?? null
    })

    if (!result) return null

    logger.info('Channel updated', { channelId: id })
    this.notifyReadModelChange(id, 'projection')
    return this.rowToEntity(result)
  }

  deleteChannel(id: string): boolean {
    const result = application.get('DbService').withWriteTx((tx) => {
      const rows = tx.delete(channelsTable).where(eq(channelsTable.id, id)).returning().all()
      if (rows.length) application.get('VaultService').deleteSecretScopeTx(tx, 'channels', [id])
      return rows
    })
    if (result.length > 0) {
      logger.info('Channel deleted', { channelId: id })
      notifyDataApiDataChange([{ endpoint: '/agent-sessions', kind: 'projection' }])
      this.notifyReadModelChange(id, 'membership')
    }
    return result.length > 0
  }

  private validateStreamBot(tx: DbOrTx, type: AgentChannelType, config: unknown, active: boolean, id?: string): void {
    if ((type !== 'wecom' && type !== 'dingtalk') || !active) return
    const key = type === 'wecom' ? 'bot_id' : 'client_id'
    const botId = (config as Record<string, string>)[key]
    const conflict = tx
      .select()
      .from(channelsTable)
      .where(and(eq(channelsTable.type, type), eq(channelsTable.isActive, true)))
      .all()
      .some((row) => row.id !== id && (row.config as Record<string, string>)[key]?.trim() === botId)
    if (conflict)
      throw DataApiErrorFactory.invalidOperation(
        'activate channel',
        type === 'wecom' ? t('common.wecom_duplicate_bot') : t('common.dingtalk_duplicate_bot')
      )
  }

  notifyReadModelChange(id: string, kind: 'membership' | 'projection'): void {
    notifyDataApiDataChange([
      { endpoint: '/agent-workspaces', kind: 'membership' },
      { endpoint: '/agent-channels', kind, entityIds: [id] },
      { endpoint: '/agent-channels/:channelId', routeParams: { channelId: id }, entityIds: [id] }
    ])
  }

  // ---- Task subscription methods ----

  subscribeToTask(channelId: string, taskId: string): void {
    const database = application.get('DbService').getDb()
    database.insert(channelTaskSubscriptionsTable).values({ channelId, taskId }).onConflictDoNothing().run()
    logger.info('Channel subscribed to task', { channelId, taskId })
  }

  unsubscribeFromTask(channelId: string, taskId: string): void {
    const database = application.get('DbService').getDb()
    database
      .delete(channelTaskSubscriptionsTable)
      .where(
        and(eq(channelTaskSubscriptionsTable.channelId, channelId), eq(channelTaskSubscriptionsTable.taskId, taskId))
      )
      .run()
    logger.info('Channel unsubscribed from task', { channelId, taskId })
  }

  replaceTaskSubscriptionsTx(tx: DbOrTx, taskId: string, channelIds: readonly string[]): void {
    tx.delete(channelTaskSubscriptionsTable).where(eq(channelTaskSubscriptionsTable.taskId, taskId)).run()
    if (channelIds.length > 0) {
      tx.insert(channelTaskSubscriptionsTable)
        .values(channelIds.map((channelId) => ({ channelId, taskId })))
        .onConflictDoNothing()
        .run()
    }
  }

  clearTaskSubscriptionsForChannel(channelId: string): void {
    const database = application.get('DbService').getDb()
    database.delete(channelTaskSubscriptionsTable).where(eq(channelTaskSubscriptionsTable.channelId, channelId)).run()
    logger.info('Channel task subscriptions cleared', { channelId })
  }

  getSubscribedChannelIdsByTaskIdsTx(tx: DbOrTx, taskIds: readonly string[]): Map<string, string[]> {
    const result = new Map<string, string[]>()
    const uniqueIds = [...new Set(taskIds)]
    if (uniqueIds.length === 0) return result
    for (let i = 0; i < uniqueIds.length; i += 500) {
      const rows = tx
        .select({
          taskId: channelTaskSubscriptionsTable.taskId,
          channelId: channelTaskSubscriptionsTable.channelId
        })
        .from(channelTaskSubscriptionsTable)
        .where(inArray(channelTaskSubscriptionsTable.taskId, uniqueIds.slice(i, i + 500)))
        .all()
      for (const row of rows) {
        const list = result.get(row.taskId)
        if (list) list.push(row.channelId)
        else result.set(row.taskId, [row.channelId])
      }
    }
    return result
  }

  getSubscribedChannelIdsByTaskIds(taskIds: readonly string[]): Map<string, string[]> {
    return this.getSubscribedChannelIdsByTaskIdsTx(application.get('DbService').getDb(), taskIds)
  }

  getSubscribedChannels(taskId: string): AgentChannelEntity[] {
    const database = application.get('DbService').getDb()
    const subs = database
      .select({ channelId: channelTaskSubscriptionsTable.channelId })
      .from(channelTaskSubscriptionsTable)
      .where(eq(channelTaskSubscriptionsTable.taskId, taskId))
      .all()

    if (subs.length === 0) return []

    const channelIds = subs.map((s) => s.channelId)
    const rows = database.select().from(channelsTable).where(inArray(channelsTable.id, channelIds)).all()
    return rows.map((row) => this.rowToEntity(row))
  }

  getSubscribedTasks(channelId: string): string[] {
    const database = application.get('DbService').getDb()
    const subs = database
      .select({ taskId: channelTaskSubscriptionsTable.taskId })
      .from(channelTaskSubscriptionsTable)
      .where(eq(channelTaskSubscriptionsTable.channelId, channelId))
      .all()
    return subs.map((s) => s.taskId)
  }
}

export const agentChannelService = new AgentChannelService()

/** Whether the channel's Agent runtime can run this permission override; no override, or no Agent, always can. */
function supportsPermissionMode(
  tx: DbOrTx,
  agentId: string | null | undefined,
  mode: string | null | undefined
): boolean {
  if (!mode || !agentId) return true
  const agent = tx.select({ type: agentTable.type }).from(agentTable).where(eq(agentTable.id, agentId)).get()
  return !agent || AGENT_RUNTIME_CAPABILITIES[agent.type].permissionModes.some((supported) => supported === mode)
}

/**
 * The mode a channel without one stores when it becomes bound to this Agent. Cherry Assistant's own mode
 * runs commands for anyone the channel admits, so its channels start stricter; `null` inherits the Agent's.
 */
function permissionModeOnBinding(tx: DbOrTx, agentId: string | null | undefined): AgentPermissionMode | null {
  if (!agentId) return null
  const agent = tx
    .select({ configuration: agentTable.configuration })
    .from(agentTable)
    .where(eq(agentTable.id, agentId))
    .get()
  return agent?.configuration?.builtin_role === BUILTIN_AGENT_ROLE.ASSISTANT ? 'default' : null
}

function assertPermissionModeSupported(
  tx: DbOrTx,
  agentId: string | null | undefined,
  mode: string | null | undefined
): void {
  if (!supportsPermissionMode(tx, agentId, mode)) {
    throw DataApiErrorFactory.invalidOperation(
      'save channel',
      `permission mode ${mode} is not supported by the Agent runtime`
    )
  }
}
