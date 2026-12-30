import { randomUUID } from 'node:crypto'

import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm'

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
import { agentSessionTable } from '@data/db/schemas/agentSession'
import type { DbOrTx } from '@data/db/types'
import { getDataService } from '@data/services/dataServiceRegistry'
import { nullsToUndefined, timestampToISO } from '@data/services/utils/rowMappers'
import { maskSecret } from '@data/vault/vaultMask'
import { type TransformVaultCredentials, channelSecrets } from '@data/vault/vaultMigration'
import { loggerService } from '@logger'
import { t } from '@main/i18n'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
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
      permissionMode: data.permissionMode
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
    if (result[0]) return this.rowToEntity(result[0].channel)
    // Legacy channels carry their session on the channel row itself instead
    // of an agent_channel_session row; classify those sessions as
    // channel-linked too, matching the conversation attribution in
    // {@link listChannelLinkedAgentIds} (a missed match would treat a
    // channel conversation as a desktop session).
    const legacy = database
      .select()
      .from(channelsTable)
      .where(eq(channelsTable.sessionId, sessionId))
      .orderBy(desc(channelsTable.updatedAt))
      .limit(1)
      .all()
    return legacy[0] ? this.rowToEntity(legacy[0]) : null
  }

  /** Whether any channel is currently bound to this Agent, active or not. */
  hasBoundChannel(agentId: string): boolean {
    if (!agentId) return false
    const database = application.get('DbService').getDb()
    const [row] = database
      .select({ id: channelsTable.id })
      .from(channelsTable)
      .where(eq(channelsTable.agentId, agentId))
      .limit(1)
      .all()
    return row !== undefined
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

  /**
   * Activate a channel conversation session and record durable
   * channel-linked provenance on its Agent. Returns whether the provenance
   * marker was newly written, so the caller can notify the Agent read
   * model after its transaction commits (the session membership
   * notification alone does not cover the Agent configuration change).
   */
  activateSessionTx(
    tx: DbOrTx,
    input: {
      channelId: string
      conversationId: string
      sessionId: string
    }
  ): boolean {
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
    return this.markAgentEverChannelLinkedTx(tx, input.sessionId)
  }

  /**
   * Record durable channel-linked provenance on the session's Agent
   * (#25615), delegating the Agent-configuration write to the owning
   * `AgentService` (transaction-aware, so the caller's transaction stays
   * atomic). The channel-session rows alone are not enough — they cascade
   * away when the channel or session is deleted — so the marker lives in
   * the Agent's own configuration, where only this activation path writes
   * it (`AgentService` skips the key in configuration patches, so it cannot
   * be cleared or forged via PATCH). The caller owns read-model
   * notification after its transaction commits. Returns whether the
   * marker was newly written.
   */
  private markAgentEverChannelLinkedTx(tx: DbOrTx, sessionId: string): boolean {
    const [session] = tx
      .select({ agentId: agentSessionTable.agentId })
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, sessionId))
      .limit(1)
      .all()
    return session?.agentId ? getDataService('AgentService').markEverChannelLinkedTx(tx, session.agentId) : false
  }

  /** Agent ids owning sessions attributed to a channel (conversations/default session). */
  private listChannelConversationAgentIdsTx(tx: DbOrTx, channelId?: string): string[] {
    const conversationAgentIds = tx
      .select({ agentId: agentSessionTable.agentId })
      .from(channelSessionsTable)
      .innerJoin(agentSessionTable, eq(channelSessionsTable.sessionId, agentSessionTable.id))
      .where(
        channelId
          ? and(eq(channelSessionsTable.channelId, channelId), isNotNull(agentSessionTable.agentId))
          : isNotNull(agentSessionTable.agentId)
      )
      .all()
      .map((row) => row.agentId)
    const defaultSessionAgentIds = tx
      .select({ agentId: agentSessionTable.agentId })
      .from(channelsTable)
      .innerJoin(agentSessionTable, eq(channelsTable.sessionId, agentSessionTable.id))
      .where(
        channelId
          ? and(eq(channelsTable.id, channelId), isNotNull(agentSessionTable.agentId))
          : isNotNull(agentSessionTable.agentId)
      )
      .all()
      .map((row) => row.agentId)
    return [...new Set([...conversationAgentIds, ...defaultSessionAgentIds])].filter((agentId): agentId is string =>
      Boolean(agentId)
    )
  }

  /**
   * Backfill the durable marker for Agents whose channel conversations
   * predate activation-time marking (#25615): any session already attributed
   * to a channel (channel-session rows or a legacy channel default session)
   * proves external participants may have written the Agent's `USER.md`.
   * Without this one-time pass (run by the provenance seeder at upgrade),
   * deleting the channel and its session rows would erase the only record
   * of that history and launder the profile back into a trusted inheritance
   * source. Agents merely bound to a channel — no conversation ever held —
   * are deliberately not marked.
   *
   * A channel deleted *before* upgrading cascades its session rows away, so
   * surviving associations alone miss that history. The channel handler
   * names every session it creates `Channel session` (on the frozen base
   * too), and those session rows survive channel deletion, so they are
   * used as additional fail-closed evidence: a desktop session a user
   * happened to name exactly that way only loses inheritance eligibility,
   * never gains it. Renamed pre-upgrade channel sessions leave no provable
   * trace; going forward, `deleteChannel` marks the marker before the
   * cascade instead. Returns how many Agents were newly marked.
   */
  backfillEverChannelLinkedMarkersTx(tx: DbOrTx): number {
    const namedChannelSessionAgentIds = tx
      .select({ agentId: agentSessionTable.agentId })
      .from(agentSessionTable)
      .where(and(eq(agentSessionTable.name, 'Channel session'), isNotNull(agentSessionTable.agentId)))
      .all()
      .map((row) => row.agentId)
    const agentIds = new Set([
      ...this.listChannelConversationAgentIdsTx(tx),
      ...namedChannelSessionAgentIds.filter((agentId): agentId is string => Boolean(agentId))
    ])
    let marked = 0
    for (const agentId of agentIds) {
      if (getDataService('AgentService').markEverChannelLinkedTx(tx, agentId)) marked++
    }
    return marked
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

  /**
   * Ids of Agents that are bound to a channel now or have channel-linked
   * sessions on record. Binding is mutable (a channel can be rebound or
   * unbound), so current assignment alone is not a durable signal: session
   * rows keep attributing past channel conversations to the Agent whose
   * session they belong to, even after the channel moves elsewhere. The
   * durable `ever_channel_linked` configuration marker (set at
   * channel-session activation and backfilled for pre-marker channel
   * history) additionally survives deletion of the
   * channel or session rows themselves, which would otherwise erase the
   * history and launder a possibly externally-written `USER.md` back into
   * a trusted inheritance source (#25615).
   */
  listChannelLinkedAgentIds(): string[] {
    const database = application.get('DbService').getDb()
    const boundAgentIds = database
      .select({ agentId: channelsTable.agentId })
      .from(channelsTable)
      .where(isNotNull(channelsTable.agentId))
      .all()
      .map((row) => row.agentId)
    // No join to the channel row: a channel-session row already proves a
    // channel conversation happened, and joining would drop the attribution
    // if the channel row is gone but the session history remains.
    const sessionAgentIds = database
      .select({ agentId: agentSessionTable.agentId })
      .from(channelSessionsTable)
      .innerJoin(agentSessionTable, eq(channelSessionsTable.sessionId, agentSessionTable.id))
      .where(isNotNull(agentSessionTable.agentId))
      .all()
      .map((row) => row.agentId)
    // A channel's bound default session also attributes past channel
    // conversations to its owning Agent.
    const defaultSessionAgentIds = database
      .select({ agentId: agentSessionTable.agentId })
      .from(channelsTable)
      .innerJoin(agentSessionTable, eq(channelsTable.sessionId, agentSessionTable.id))
      .where(isNotNull(agentSessionTable.agentId))
      .all()
      .map((row) => row.agentId)
    const markedAgentIds = database
      .select({ id: agentTable.id, configuration: agentTable.configuration })
      .from(agentTable)
      .all()
      .filter((row) => (row.configuration as Record<string, unknown> | undefined)?.ever_channel_linked === true)
      .map((row) => row.id)
    return [
      ...new Set(
        [...boundAgentIds, ...sessionAgentIds, ...defaultSessionAgentIds, ...markedAgentIds].filter(
          (agentId): agentId is string => Boolean(agentId)
        )
      )
    ]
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
      } else if (agentId !== existing.agentId && !supportsPermissionMode(tx, agentId, existing.permissionMode)) {
        // Rebinding adopts the new Agent; an override its runtime cannot run falls back to that Agent's own mode.
        fields.permissionMode = null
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
    // Deleting a channel cascades its session-association rows, erasing the
    // record that its conversations happened (#25615). Mark every Agent
    // that held a conversation through this channel (conversation sessions
    // or the legacy default session) as ever channel-linked *before* the
    // cascade, in the same transaction, so the deletion cannot launder a
    // possibly externally-written `USER.md` back into a trusted inheritance
    // source. Agents merely bound to the channel are not marked.
    const { deleted, markedAgentIds } = application.get('DbService').withWriteTx((tx) => {
      const markedAgentIds: string[] = []
      for (const agentId of this.listChannelConversationAgentIdsTx(tx, id)) {
        if (getDataService('AgentService').markEverChannelLinkedTx(tx, agentId)) markedAgentIds.push(agentId)
      }
      const result = tx.delete(channelsTable).where(eq(channelsTable.id, id)).returning().all()
      if (result.length > 0) application.get('VaultService').deleteSecretScopeTx(tx, 'channels', [id])
      return { deleted: result.length > 0, markedAgentIds }
    })
    if (deleted) {
      logger.info('Channel deleted', { channelId: id })
      notifyDataApiDataChange([{ endpoint: '/agent-sessions', kind: 'projection' }])
      this.notifyReadModelChange(id, 'membership')
      if (markedAgentIds.length > 0) getDataService('AgentService').notifyReadModelChange(markedAgentIds, 'projection')
    }
    return deleted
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
