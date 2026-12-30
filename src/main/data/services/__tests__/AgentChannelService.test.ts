import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentChannelSessionTable, agentChannelTable, agentChannelTaskTable } from '@data/db/schemas/agentChannel'
import { jobScheduleTable } from '@data/db/schemas/job'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentSessionService } from '@data/services/AgentSessionService'
// Self-registers AgentService in `dataServiceRegistry`; the channel backfill
// and delete paths resolve it at call time to write the provenance marker.
import '@data/services/AgentService'
import { ErrorCode } from '@shared/data/api/errors'
import { UpdateAgentChannelSchema } from '@shared/data/api/schemas/agentChannels'

const notifyDataApiDataChange = vi.hoisted(() => vi.fn())
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange }))

const TELEGRAM_CONFIG = { bot_token: 'test-token-123', allowed_chat_ids: [] }
const DISCORD_CONFIG = { bot_token: 'test-token-123', allowed_channel_ids: [] }
const SYSTEM_WORKSPACE = { type: 'system' as const }

describe('AgentChannelService', () => {
  const dbh = setupTestDatabase({ vault: true })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  /** Insert a minimal agent row directly so agentId FK constraints are satisfied. */
  async function insertAgent(id: string, type: 'claude-code' | 'pi-durable' = 'claude-code'): Promise<void> {
    await dbh.db.insert(agentTable).values({
      id,
      type,
      name: `Agent ${id}`,
      instructions: 'test',
      model: null,
      orderKey: 'a0'
    })
  }

  async function insertSchedule(id: string): Promise<void> {
    await dbh.db.insert(jobScheduleTable).values({
      id,
      type: 'agent.task',
      name: id,
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: {},
      catchUpPolicy: { kind: 'skip-missed' }
    })
  }

  it('stores channel credentials by owner and rejects references borrowed from another channel', () => {
    const input = {
      type: 'telegram' as const,
      name: 'Bot',
      workspace: SYSTEM_WORKSPACE,
      isActive: false,
      config: { bot_token: 'fixture-channel-token' }
    }
    const original = agentChannelService.createChannel(input)
    const other = agentChannelService.createChannel({ ...input, config: { bot_token: '' } })
    const row = application.get('DbService').getDb().select().from(agentChannelTable).get()
    const ref = (row?.config as Record<string, string> | undefined)?.bot_token
    expect(ref).toMatch(/^__cherry_vault_v1__:/)
    expect(JSON.stringify(original)).not.toMatch(/fixture-channel-token|__cherry_vault_v1__/)
    expect(() => agentChannelService.updateChannel(other.id, { configPatch: { bot_token: ref! } })).toThrow()
    expect(agentChannelService.getChannelWithSecrets(original.id)?.config).toMatchObject(input.config)
  })

  it('replaces omitted channel settings on a full config update', () => {
    const channel = agentChannelService.createChannel({
      type: 'wecom',
      name: 'WeCom',
      workspace: SYSTEM_WORKSPACE,
      isActive: false,
      config: { bot_id: 'old', secret: 'old', allowed_chat_ids: ['dm:alice'], allowed_user_ids: [] }
    })
    agentChannelService.updateChannel(channel.id, { config: { bot_id: 'replacement', secret: 'new' } })
    expect(agentChannelService.getChannelWithSecrets(channel.id)?.config).not.toMatchObject({
      allowed_chat_ids: ['dm:alice']
    })
  })
  it('applies separate configuration field patches to the latest persisted channel', () => {
    const channel = agentChannelService.createChannel({
      type: 'wecom',
      name: 'WeCom',
      workspace: SYSTEM_WORKSPACE,
      isActive: false,
      config: { bot_id: 'old', secret: 'original', allowed_chat_ids: ['dm:alice'], allowed_user_ids: [] }
    })
    agentChannelService.updateChannel(channel.id, UpdateAgentChannelSchema.parse({ configPatch: { bot_id: 'new' } }))
    agentChannelService.updateChannel(
      channel.id,
      UpdateAgentChannelSchema.parse({ configPatch: { secret: ' secret ' } })
    )
    expect(agentChannelService.getChannelWithSecrets(channel.id)?.config).toEqual({
      bot_id: 'new',
      secret: ' secret ',
      allowed_chat_ids: ['dm:alice'],
      allowed_user_ids: []
    })
    expect(() => agentChannelService.updateChannel(channel.id, { configPatch: { unknown: true } })).toThrow()
    expect(
      UpdateAgentChannelSchema.safeParse({ config: channel.config, configPatch: { bot_id: 'ambiguous' } }).success
    ).toBe(false)
    expect(agentChannelService.getChannelWithSecrets(channel.id)?.config).toMatchObject({
      bot_id: 'new',
      secret: ' secret '
    })
  })

  describe('createChannel', () => {
    it('creates a channel and returns the entity', async () => {
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'My Bot',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG,
        isActive: true
      })

      expect(channel.id).toBeTruthy()
      expect(channel.type).toBe('telegram')
      expect(channel.name).toBe('My Bot')
      expect(channel.isActive).toBe(true)
      expect(channel.config).toMatchObject({ bot_token: '••••••••-123' })
      expect(notifyDataApiDataChange).toHaveBeenCalledWith([
        { endpoint: '/agent-workspaces', kind: 'membership' },
        { endpoint: '/agent-channels', kind: 'membership', entityIds: [channel.id] },
        {
          endpoint: '/agent-channels/:channelId',
          routeParams: { channelId: channel.id },
          entityIds: [channel.id]
        }
      ])
    })

    it('creates an inactive channel', async () => {
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Draft Bot',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG,
        isActive: false
      })

      expect(channel.isActive).toBe(false)
    })

    it('returns ISO 8601 timestamps (rowToEntity converts SQLite integer timestamps)', async () => {
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Timestamp Test',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG
      })

      expect(channel.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
      expect(channel.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    })
  })

  describe('getChannel', () => {
    it('returns channel by id', async () => {
      const created = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Get Test',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG
      })

      const found = agentChannelService.getChannel(created.id)
      expect(found).not.toBeNull()
      expect(found!.id).toBe(created.id)
    })

    it('returns null for unknown id', async () => {
      const result = agentChannelService.getChannel('nonexistent-id')
      expect(result).toBeNull()
    })
  })

  describe('listChannels', () => {
    it('lists all channels when no filters applied', async () => {
      agentChannelService.createChannel({
        type: 'telegram',
        name: 'TG',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG
      })
      agentChannelService.createChannel({
        type: 'discord',
        name: 'DC',
        workspace: SYSTEM_WORKSPACE,
        config: { bot_token: 'dc-token' }
      })

      const channels = agentChannelService.listChannels()
      expect(channels.length).toBeGreaterThanOrEqual(2)
    })

    it('filters by type', async () => {
      agentChannelService.createChannel({
        type: 'telegram',
        name: 'TG Filter',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG
      })

      const channels = agentChannelService.listChannels({ type: 'telegram' })
      expect(channels.every((c) => c.type === 'telegram')).toBe(true)
    })

    it('filters by agentId alone', async () => {
      const agentId = `agent-filter-${Date.now()}`
      await insertAgent(agentId)
      agentChannelService.createChannel({
        type: 'telegram',
        name: 'AgentA Bot',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG,
        agentId
      })
      agentChannelService.createChannel({
        type: 'telegram',
        name: 'No-Agent Bot',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG
        // agentId intentionally omitted
      })

      const channels = agentChannelService.listChannels({ agentId })
      expect(channels.length).toBeGreaterThanOrEqual(1)
      expect(channels.every((c) => c.agentId === agentId)).toBe(true)
    })

    it('filters by agentId AND type combined (both eq predicates compose)', async () => {
      const agentId = `agent-combo-${Date.now()}`
      await insertAgent(agentId)
      agentChannelService.createChannel({
        type: 'telegram',
        name: 'TG Agent Bot',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG,
        agentId
      })
      agentChannelService.createChannel({
        type: 'discord',
        name: 'DC Agent Bot',
        workspace: SYSTEM_WORKSPACE,
        config: { bot_token: 'dc-tok' },
        agentId
      })
      // telegram channel for a different agent — must NOT appear
      agentChannelService.createChannel({
        type: 'telegram',
        name: 'TG Other Bot',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG
      })

      const channels = agentChannelService.listChannels({ agentId, type: 'telegram' })
      expect(channels.length).toBeGreaterThanOrEqual(1)
      expect(channels.every((c) => c.agentId === agentId && c.type === 'telegram')).toBe(true)
    })
  })

  // Pi has no Plan mode; a saved Plan override made every inbound turn on the channel fail.
  describe('permission mode against the bound Agent runtime', () => {
    it('refuses to save Plan on a pi-durable channel', async () => {
      await insertAgent('pi-agent', 'pi-durable')

      expect(() =>
        agentChannelService.createChannel({
          type: 'telegram',
          name: 'Pi',
          agentId: 'pi-agent',
          workspace: SYSTEM_WORKSPACE,
          config: TELEGRAM_CONFIG,
          permissionMode: 'plan'
        })
      ).toThrow(/not supported/)
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Pi',
        agentId: 'pi-agent',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG
      })
      expect(() => agentChannelService.updateChannel(channel.id, { permissionMode: 'plan' })).toThrow(/not supported/)
      expect(agentChannelService.getChannel(channel.id)?.permissionMode).toBeUndefined()
    })

    it('drops a Plan override when the channel is rebound to a Pi Agent, and keeps one Pi supports', async () => {
      await insertAgent('claude-agent')
      await insertAgent('pi-agent', 'pi-durable')
      const create = (permissionMode: 'plan' | 'acceptEdits') =>
        agentChannelService.createChannel({
          type: 'telegram',
          name: permissionMode,
          agentId: 'claude-agent',
          workspace: SYSTEM_WORKSPACE,
          config: TELEGRAM_CONFIG,
          permissionMode
        })
      const plan = create('plan')
      const acceptEdits = create('acceptEdits')

      expect(agentChannelService.updateChannel(plan.id, { agentId: 'pi-agent' })?.permissionMode).toBeUndefined()
      expect(agentChannelService.updateChannel(acceptEdits.id, { agentId: 'pi-agent' })?.permissionMode).toBe(
        'acceptEdits'
      )
    })
  })

  describe('updateChannel', () => {
    it('updates channel name', async () => {
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Before',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG
      })

      const updated = agentChannelService.updateChannel(channel.id, { name: 'After' })
      expect(updated!.name).toBe('After')
    })

    it('returns null when channel does not exist', async () => {
      const result = agentChannelService.updateChannel('nonexistent', { name: 'x' })
      expect(result).toBeNull()
    })

    it('toggles isActive', async () => {
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Toggle',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG,
        isActive: true
      })

      const updated = agentChannelService.updateChannel(channel.id, { isActive: false })
      expect(updated!.isActive).toBe(false)
    })

    it('rejects activation with incomplete credentials without partially updating the row', async () => {
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Draft',
        workspace: SYSTEM_WORKSPACE,
        config: { bot_token: '', allowed_chat_ids: [] },
        isActive: false
      })

      expect(() => agentChannelService.updateChannel(channel.id, { name: 'Changed', isActive: true })).toThrow(
        expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR })
      )

      const stored = agentChannelService.getChannel(channel.id)
      expect(stored).toMatchObject({ name: 'Draft', isActive: false })
    })

    it('clears task subscriptions atomically when ownership moves to another Agent', async () => {
      await insertAgent('agent-old')
      await insertAgent('agent-new')
      await insertSchedule('schedule-clear')
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Rebound',
        agentId: 'agent-old',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG
      })
      await dbh.db.insert(agentChannelTaskTable).values({ channelId: channel.id, taskId: 'schedule-clear' })

      agentChannelService.updateChannel(channel.id, { agentId: 'agent-new' })

      expect(
        dbh.db.select().from(agentChannelTaskTable).where(eq(agentChannelTaskTable.channelId, channel.id)).all()
      ).toEqual([])
      expect(dbh.db.select().from(agentChannelTable).where(eq(agentChannelTable.id, channel.id)).get()?.agentId).toBe(
        'agent-new'
      )
    })
  })

  describe('normalizeChannelConfig (via createChannel)', () => {
    it('persists an explicit Feishu mention_only=false', () => {
      const channel = agentChannelService.createChannel({
        type: 'feishu',
        name: 'Feishu',
        workspace: SYSTEM_WORKSPACE,
        config: {
          app_id: 'app-id',
          app_secret: 'app-secret',
          encrypt_key: 'encrypt-key',
          verification_token: 'verification-token',
          domain: 'lark',
          allowed_chat_ids: ['chat-1'],
          mention_only: false
        }
      })

      expect(agentChannelService.getChannelWithSecrets(channel.id)?.config).toEqual({
        app_id: 'app-id',
        app_secret: 'app-secret',
        encrypt_key: 'encrypt-key',
        verification_token: 'verification-token',
        domain: 'lark',
        allowed_chat_ids: ['chat-1'],
        mention_only: false
      })
    })

    it('clears only the optional Feishu encryption key', () => {
      const channel = agentChannelService.createChannel({
        type: 'feishu',
        name: 'Feishu',
        workspace: SYSTEM_WORKSPACE,
        config: {
          app_id: 'id',
          app_secret: 'fixture',
          encrypt_key: 'optional',
          verification_token: '',
          domain: 'feishu'
        }
      })
      agentChannelService.updateChannel(channel.id, { configPatch: { encrypt_key: null } })
      expect(agentChannelService.getChannelWithSecrets(channel.id)?.config).toMatchObject({
        app_secret: 'fixture',
        encrypt_key: ''
      })
    })
    it('updates a legacy Feishu channel from mention-only to all-user messages and back', () => {
      const config = {
        app_id: 'app-id',
        app_secret: 'app-secret',
        encrypt_key: 'encrypt-key',
        verification_token: 'verification-token',
        domain: 'lark' as const,
        allowed_chat_ids: ['chat-1']
      }
      const channel = agentChannelService.createChannel({
        type: 'feishu',
        name: 'Legacy Feishu',
        workspace: SYSTEM_WORKSPACE,
        config
      })

      for (const mentionOnly of [false, true]) {
        const existing = agentChannelService.getChannelWithSecrets(channel.id)!
        agentChannelService.updateChannel(
          channel.id,
          UpdateAgentChannelSchema.parse({ config: { ...existing.config, mention_only: mentionOnly } })
        )
        expect(agentChannelService.getChannelWithSecrets(channel.id)?.config).toEqual({
          app_id: 'app-id',
          app_secret: 'app-secret',
          encrypt_key: 'encrypt-key',
          verification_token: 'verification-token',
          domain: 'lark',
          allowed_chat_ids: ['chat-1'],
          mention_only: mentionOnly
        })
      }
    })

    it('strips the type key from the stored config', async () => {
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Norm Test',
        workspace: SYSTEM_WORKSPACE,
        config: { bot_token: 'tok', type: 'telegram' } as any
      })

      expect(channel.config).not.toHaveProperty('type')
      expect(agentChannelService.getChannelWithSecrets(channel.id)?.config).toMatchObject({ bot_token: 'tok' })
    })

    it('rejects a non-object config before writing', () => {
      expect(() =>
        agentChannelService.createChannel({
          type: 'telegram',
          name: 'Non-obj Config',
          workspace: SYSTEM_WORKSPACE,
          config: 'bad-value' as any
        })
      ).toThrow(expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR }))
    })
  })

  describe('deleteChannel', () => {
    it('deletes a channel and returns true', async () => {
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'To Delete',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG
      })

      const deleted = agentChannelService.deleteChannel(channel.id)
      expect(deleted).toBe(true)

      const found = agentChannelService.getChannelWithSecrets(channel.id)
      expect(found).toBeNull()
    })

    it('returns false when channel does not exist', async () => {
      const result = agentChannelService.deleteChannel('nonexistent')
      expect(result).toBe(false)
    })
  })

  describe('conversation sessions', () => {
    it('rotates one active session per conversation while retaining channel ownership for inactive sessions', async () => {
      const agentId = 'agent-channel-session'
      await insertAgent(agentId)
      const channel = agentChannelService.createChannel({
        type: 'feishu',
        name: 'Feishu',
        agentId,
        workspace: SYSTEM_WORKSPACE,
        config: {
          app_id: 'app',
          app_secret: 'secret',
          encrypt_key: '',
          verification_token: '',
          domain: 'feishu'
        }
      })
      const first = agentSessionService.create({ agentId, name: 'First', workspace: SYSTEM_WORKSPACE })
      const second = agentSessionService.create({ agentId, name: 'Second', workspace: SYSTEM_WORKSPACE })

      application.get('DbService').withWriteTx((tx) => {
        agentChannelService.activateSessionTx(tx, {
          channelId: channel.id,
          conversationId: 'dm-alice',
          sessionId: first.id
        })
        agentChannelService.activateSessionTx(tx, {
          channelId: channel.id,
          conversationId: 'dm-alice',
          sessionId: second.id
        })
      })

      expect(agentChannelService.getActiveSessionId(channel.id, 'dm-alice')).toBe(second.id)
      const channelRows = agentSessionService.listByCursor({ ids: [first.id, second.id] }).items
      expect(channelRows.map((row) => row.linkedSource)).toEqual(['channel', 'channel'])
      expect(agentChannelService.findBySessionId(first.id)).toBeNull()
      expect(agentChannelService.findBySessionId(second.id)?.id).toBe(channel.id)
      const rows = dbh.db
        .select()
        .from(agentChannelSessionTable)
        .where(eq(agentChannelSessionTable.channelId, channel.id))
        .all()
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ sessionId: first.id, isActive: false }),
          expect.objectContaining({ sessionId: second.id, isActive: true })
        ])
      )

      const invalid = agentSessionService.create({ agentId, name: 'Invalid', workspace: SYSTEM_WORKSPACE })
      expect(() =>
        dbh.db
          .insert(agentChannelSessionTable)
          .values({ sessionId: invalid.id, channelId: channel.id, isActive: true })
          .run()
      ).toThrow(/CHECK constraint failed/)

      const duplicate = agentSessionService.create({ agentId, name: 'Duplicate', workspace: SYSTEM_WORKSPACE })
      expect(() =>
        dbh.db
          .insert(agentChannelSessionTable)
          .values({
            sessionId: duplicate.id,
            channelId: channel.id,
            conversationId: 'dm-alice',
            isActive: true
          })
          .run()
      ).toThrow(/UNIQUE constraint failed/)
    })

    it('keeps active sessions isolated by channel and conversation id', async () => {
      const agentId = 'agent-isolated-conversations'
      await insertAgent(agentId)
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Telegram',
        agentId,
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG
      })
      const otherChannel = agentChannelService.createChannel({
        type: 'discord',
        name: 'Discord',
        agentId,
        workspace: SYSTEM_WORKSPACE,
        config: DISCORD_CONFIG
      })
      const alice = agentSessionService.create({ agentId, name: 'Alice', workspace: SYSTEM_WORKSPACE })
      const otherAlice = agentSessionService.create({ agentId, name: 'Other Alice', workspace: SYSTEM_WORKSPACE })

      application.get('DbService').withWriteTx((tx) => {
        agentChannelService.activateSessionTx(tx, {
          channelId: channel.id,
          conversationId: 'alice',
          sessionId: alice.id
        })
        agentChannelService.activateSessionTx(tx, {
          channelId: otherChannel.id,
          conversationId: 'alice',
          sessionId: otherAlice.id
        })
      })

      expect(agentChannelService.getActiveSessionId(channel.id, 'alice')).toBe(alice.id)
      expect(agentChannelService.getActiveSessionId(otherChannel.id, 'alice')).toBe(otherAlice.id)
    })

    it('lists channel-linked agents from current bindings and past channel sessions', async () => {
      const boundAgentId = 'agent-linked-bound'
      const historyAgentId = 'agent-linked-history'
      await insertAgent(boundAgentId)
      await insertAgent(historyAgentId)
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Bound Bot',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG,
        agentId: boundAgentId
      })
      const historyChannel = agentChannelService.createChannel({
        type: 'discord',
        name: 'History Bot',
        workspace: SYSTEM_WORKSPACE,
        config: DISCORD_CONFIG,
        agentId: historyAgentId
      })
      const session = agentSessionService.create({
        agentId: historyAgentId,
        name: 'History',
        workspace: SYSTEM_WORKSPACE
      })
      application.get('DbService').withWriteTx((tx) => {
        agentChannelService.activateSessionTx(tx, {
          channelId: historyChannel.id,
          conversationId: 'dm-owner',
          sessionId: session.id
        })
      })
      // Unbinding afterwards must not erase the channel-onboarding history:
      // the Agent's USER.md may have been written from that conversation.
      agentChannelService.updateChannel(historyChannel.id, { agentId: null })

      const linkedAgentIds = agentChannelService.listChannelLinkedAgentIds()

      expect(linkedAgentIds).toContain(boundAgentId)
      expect(linkedAgentIds).toContain(historyAgentId)
      expect(channel.id).toBeTruthy()
    })

    it('keeps a channel-linked agent listed after its channel is deleted (durable marker)', async () => {
      const agentId = 'agent-linked-deleted-channel'
      await insertAgent(agentId)
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Deleted Bot',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG,
        agentId
      })
      const session = agentSessionService.create({
        agentId,
        name: 'External onboarding',
        workspace: SYSTEM_WORKSPACE
      })
      application.get('DbService').withWriteTx((tx) => {
        agentChannelService.activateSessionTx(tx, {
          channelId: channel.id,
          conversationId: 'dm-external',
          sessionId: session.id
        })
      })

      // Activation records durable provenance on the Agent row itself, so
      // the channel-onboarding history cannot be erased by deleting the
      // channel (which cascades the channel-session rows away).
      const [marked] = dbh.db.select().from(agentTable).where(eq(agentTable.id, agentId)).all()
      expect(marked?.configuration).toMatchObject({ ever_channel_linked: true })

      agentChannelService.deleteChannel(channel.id)

      expect(agentChannelService.listChannelLinkedAgentIds()).toContain(agentId)
    })

    it('finds a channel by its legacy default session and reports current bindings', async () => {
      const agentId = 'agent-legacy-default-session'
      await insertAgent(agentId)
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Legacy Bot',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG,
        agentId
      })
      const session = agentSessionService.create({
        agentId,
        name: 'Legacy default',
        workspace: SYSTEM_WORKSPACE
      })
      // Legacy channels carry the session on the channel row itself, with no
      // agent_channel_session row; the session still classifies as
      // channel-linked.
      await dbh.db.update(agentChannelTable).set({ sessionId: session.id }).where(eq(agentChannelTable.id, channel.id))

      expect(agentChannelService.findBySessionId(session.id)?.id).toBe(channel.id)
      expect(agentChannelService.hasBoundChannel(agentId)).toBe(true)
      expect(agentChannelService.hasBoundChannel('agent-without-channels')).toBe(false)
      expect(agentChannelService.hasBoundChannel('')).toBe(false)
    })

    it('backfills the durable marker for pre-marker channel conversations only', async () => {
      const historyAgentId = 'agent-pre-marker-history'
      const boundOnlyAgentId = 'agent-pre-marker-bound-only'
      await insertAgent(historyAgentId)
      await insertAgent(boundOnlyAgentId)
      const historyChannel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Pre-marker Bot',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG,
        agentId: historyAgentId
      })
      // A channel bound to an Agent that never held a conversation: no
      // external participant could have written its USER.md.
      agentChannelService.createChannel({
        type: 'discord',
        name: 'Bound-only Bot',
        workspace: SYSTEM_WORKSPACE,
        config: DISCORD_CONFIG,
        agentId: boundOnlyAgentId
      })
      const session = agentSessionService.create({
        agentId: historyAgentId,
        name: 'Pre-marker onboarding',
        workspace: SYSTEM_WORKSPACE
      })
      // Simulate a conversation activated before activation-time marking:
      // the session row exists, the durable marker does not.
      dbh.db
        .insert(agentChannelSessionTable)
        .values({ sessionId: session.id, channelId: historyChannel.id, conversationId: 'dm-external', isActive: false })
        .run()
      const readConfiguration = (id: string) =>
        dbh.db.select({ configuration: agentTable.configuration }).from(agentTable).where(eq(agentTable.id, id)).get()
          ?.configuration
      expect(readConfiguration(historyAgentId)).not.toMatchObject({ ever_channel_linked: true })

      const marked = application
        .get('DbService')
        .withWriteTx((tx) => agentChannelService.backfillEverChannelLinkedMarkersTx(tx))

      expect(marked).toBeGreaterThanOrEqual(1)
      expect(readConfiguration(historyAgentId)).toMatchObject({ ever_channel_linked: true })
      expect(readConfiguration(boundOnlyAgentId)).not.toMatchObject({ ever_channel_linked: true })
      // Idempotent: a second pass writes nothing new.
      expect(
        application.get('DbService').withWriteTx((tx) => agentChannelService.backfillEverChannelLinkedMarkersTx(tx))
      ).toBe(0)

      // The backfilled marker keeps the Agent excluded after its channel
      // and session history are deleted.
      agentChannelService.deleteChannel(historyChannel.id)
      expect(agentChannelService.listChannelLinkedAgentIds()).toContain(historyAgentId)
    })

    it('marks conversation Agents when their channel is deleted without activation-time marking', async () => {
      const agentId = 'agent-delete-marks-history'
      const boundOnlyAgentId = 'agent-delete-bound-only'
      await insertAgent(agentId)
      await insertAgent(boundOnlyAgentId)
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Delete Marks Bot',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG,
        agentId
      })
      const boundOnlyChannel = agentChannelService.createChannel({
        type: 'discord',
        name: 'Delete Bound-only Bot',
        workspace: SYSTEM_WORKSPACE,
        config: DISCORD_CONFIG,
        agentId: boundOnlyAgentId
      })
      const session = agentSessionService.create({ agentId, name: 'External chat', workspace: SYSTEM_WORKSPACE })
      // Pre-marker conversation: association row exists, durable marker does not.
      dbh.db
        .insert(agentChannelSessionTable)
        .values({ sessionId: session.id, channelId: channel.id, conversationId: 'dm-external', isActive: false })
        .run()
      const readConfiguration = (id: string) =>
        dbh.db.select({ configuration: agentTable.configuration }).from(agentTable).where(eq(agentTable.id, id)).get()
          ?.configuration
      expect(readConfiguration(agentId)).not.toMatchObject({ ever_channel_linked: true })

      // Deletion cascades the association rows away, so the marker must be
      // written before the cascade in the same transaction.
      agentChannelService.deleteChannel(channel.id)
      agentChannelService.deleteChannel(boundOnlyChannel.id)

      expect(readConfiguration(agentId)).toMatchObject({ ever_channel_linked: true })
      expect(agentChannelService.listChannelLinkedAgentIds()).toContain(agentId)
      // Merely bound — no conversation ever held — stays unmarked.
      expect(readConfiguration(boundOnlyAgentId)).not.toMatchObject({ ever_channel_linked: true })
    })

    it('backfills from surviving Channel session rows after a pre-upgrade channel deletion', async () => {
      const agentId = 'agent-pre-upgrade-deleted'
      await insertAgent(agentId)
      const channel = agentChannelService.createChannel({
        type: 'telegram',
        name: 'Pre-upgrade Bot',
        workspace: SYSTEM_WORKSPACE,
        config: TELEGRAM_CONFIG,
        agentId
      })
      // Sessions created by the channel handler are named `Channel session`;
      // that row survives channel deletion even though the association
      // cascades away (the pre-upgrade deletion path).
      const session = agentSessionService.create({ agentId, name: 'Channel session', workspace: SYSTEM_WORKSPACE })
      dbh.db
        .insert(agentChannelSessionTable)
        .values({ sessionId: session.id, channelId: channel.id, conversationId: 'dm-external', isActive: false })
        .run()
      // Simulate the frozen-base deletion: raw row delete, no marker write.
      dbh.db.delete(agentChannelTable).where(eq(agentChannelTable.id, channel.id)).run()
      const readConfiguration = () =>
        dbh.db
          .select({ configuration: agentTable.configuration })
          .from(agentTable)
          .where(eq(agentTable.id, agentId))
          .get()?.configuration
      expect(readConfiguration()).not.toMatchObject({ ever_channel_linked: true })

      application.get('DbService').withWriteTx((tx) => agentChannelService.backfillEverChannelLinkedMarkersTx(tx))

      expect(readConfiguration()).toMatchObject({ ever_channel_linked: true })
    })
  })
})
