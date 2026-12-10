import '@data/services/AgentGlobalSkillService'
import '@data/services/AgentSessionMessageService'
import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { groupTable } from '@data/db/schemas/group'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { generateOrderKeyBetween } from '@data/services/utils/orderKey'
import { AgentEntitySchema, sanitizeAgentConfiguration } from '@shared/data/api/schemas/agents'
import { AgentSessionMessageEntitySchema } from '@shared/data/api/schemas/agentSessionMessages'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

const TEST_MODEL_ID = 'anthropic::claude-3-5-sonnet'
const TEST_GROUP_ID = '11111111-1111-4111-8111-111111111111'
const TEST_GROUP_ID_2 = '22222222-2222-4222-8222-222222222222'

describe('AgentService unified configuration, groupId, and emoji', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'en-US')
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'anthropic', name: 'anthropic', orderKey: generateOrderKeyBetween(null, null) })
      .onConflictDoNothing()
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: TEST_MODEL_ID,
        providerId: 'anthropic',
        modelId: 'claude-3-5-sonnet',
        name: 'claude-3-5-sonnet',
        capabilities: [],
        supportsStreaming: true,
        orderKey: generateOrderKeyBetween(null, null)
      })
      .onConflictDoNothing()
      .run()
    dbh.db
      .insert(groupTable)
      .values([
        { id: TEST_GROUP_ID, entityType: 'agent', name: 'Group One', orderKey: 'a0' },
        { id: TEST_GROUP_ID_2, entityType: 'agent', name: 'Group Two', orderKey: 'a1' }
      ])
      .onConflictDoNothing()
      .run()
  })

  it('persists groupId, emoji, and unified configuration fields on create and normalizes null columns to undefined', () => {
    const created = agentService.createAgentWithId(randomUUID(), {
      type: 'claude-code',
      name: 'Unified Agent',
      model: TEST_MODEL_ID,
      groupId: TEST_GROUP_ID,
      emoji: '🦊',
      configuration: {
        temperature: 0.4,
        enable_temperature: true,
        prompt_mode: 'instructions-only',
        reply_language: { mode: 'custom', language: 'Simplified Chinese' },
        context_settings: {
          enabled: true,
          truncateThreshold: 25_000,
          maxMessages: null,
          compress: { enabled: true, thresholdPercent: 75 }
        }
      }
    })

    expect(created.groupId).toBe(TEST_GROUP_ID)
    expect(created.emoji).toBe('🦊')
    expect(created.configuration).toMatchObject({
      temperature: 0.4,
      enable_temperature: true,
      prompt_mode: 'instructions-only',
      reply_language: { mode: 'custom', language: 'Simplified Chinese' },
      context_settings: {
        enabled: true,
        truncateThreshold: 25_000,
        maxMessages: null,
        compress: { enabled: true, thresholdPercent: 75 }
      }
    })
    expect(AgentEntitySchema.parse(created)).toEqual(created)

    const fetched = agentService.getAgent(created.id)
    expect(fetched).toEqual(created)
    expect(AgentEntitySchema.parse(fetched)).toEqual(fetched)

    const bare = agentService.createAgentWithId(randomUUID(), {
      type: 'claude-code',
      name: 'Bare Agent',
      model: TEST_MODEL_ID
    })
    expect(bare.groupId).toBeUndefined()
    expect(bare.emoji).toBeUndefined()
    expect(AgentEntitySchema.parse(bare)).toEqual(bare)
  })

  it('updates and clears groupId, emoji, and context_settings via PATCH while preserving maxMessages: null', () => {
    const created = agentService.createAgentWithId(randomUUID(), {
      type: 'claude-code',
      name: 'Patchable Agent',
      model: TEST_MODEL_ID,
      groupId: TEST_GROUP_ID,
      emoji: '🤖',
      configuration: {
        temperature: 0.7,
        enable_temperature: true,
        prompt_mode: 'composed',
        context_settings: { truncateThreshold: 12_000, maxMessages: 10 }
      }
    })

    const updated = agentService.updateAgent(created.id, {
      groupId: TEST_GROUP_ID_2,
      emoji: '🦉',
      configuration: {
        temperature: 0.2,
        enable_temperature: false,
        prompt_mode: 'instructions-only',
        reply_language: { mode: 'off' },
        context_settings: { maxMessages: null }
      }
    })

    expect(updated?.groupId).toBe(TEST_GROUP_ID_2)
    expect(updated?.emoji).toBe('🦉')
    expect(updated?.configuration).toMatchObject({
      temperature: 0.2,
      enable_temperature: false,
      prompt_mode: 'instructions-only',
      reply_language: { mode: 'off' },
      context_settings: { maxMessages: null }
    })
    expect(AgentEntitySchema.parse(updated)).toEqual(updated)

    // Clear groupId, emoji, and context_settings via explicit null PATCH
    const cleared = agentService.updateAgent(created.id, {
      groupId: null,
      emoji: null,
      configuration: {
        context_settings: null
      }
    })

    expect(cleared?.groupId).toBeUndefined()
    expect(cleared?.emoji).toBeUndefined()
    expect(cleared?.configuration?.context_settings).toBeUndefined()
    expect(cleared?.configuration).not.toHaveProperty('context_settings')
    expect(AgentEntitySchema.parse(cleared)).toEqual(cleared)

    const [rawRow] = dbh.db.select().from(agentTable).where(eq(agentTable.id, created.id)).all()
    expect(rawRow.groupId).toBeNull()
    expect(rawRow.emoji).toBeNull()
    expect(rawRow.configuration).not.toHaveProperty('context_settings')
    expect(sanitizeAgentConfiguration(rawRow.configuration).data).not.toHaveProperty('context_settings')
  })
})

describe('AgentSessionMessageService siblingsGroupId and compactionSummary', () => {
  const dbh = setupTestDatabase()
  const SESSION_ID = 'unified-session-1'
  const MSG_WITH_GROUP = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d101'
  const MSG_DEFAULT = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d102'

  beforeEach(() => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-unified', name: 'ws', path: '/tmp/ws-unified', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: SESSION_ID,
        name: 'Unified Session',
        type: 'conversation',
        workspaceId: 'ws-unified',
        orderKey: 'a0'
      })
      .run()
  })

  it('persists siblingsGroupId on create, exposes compactionSummary when set, and omits 0/null defaults', () => {
    const saved = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: MSG_WITH_GROUP,
        role: 'assistant',
        status: 'success',
        siblingsGroupId: 42,
        data: { parts: [{ type: 'text', text: 'branched reply' }] }
      }
    })

    expect(saved.siblingsGroupId).toBe(42)
    expect(saved).not.toHaveProperty('compactionSummary')
    expect(AgentSessionMessageEntitySchema.parse(saved)).toEqual(saved)

    const defaultMsg = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: MSG_DEFAULT,
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'follow-up' }] }
      }
    })

    expect(defaultMsg).not.toHaveProperty('siblingsGroupId')
    expect(defaultMsg).not.toHaveProperty('compactionSummary')
    expect(AgentSessionMessageEntitySchema.parse(defaultMsg)).toEqual(defaultMsg)

    dbh.db
      .update(agentSessionMessageTable)
      .set({ compactionSummary: 'Compacted summary text' })
      .where(eq(agentSessionMessageTable.id, MSG_WITH_GROUP))
      .run()

    const reloaded = agentSessionMessageService.getSessionMessage(SESSION_ID, MSG_WITH_GROUP)
    expect(reloaded.siblingsGroupId).toBe(42)
    expect(reloaded.compactionSummary).toBe('Compacted summary text')
    expect(AgentSessionMessageEntitySchema.parse(reloaded)).toEqual(reloaded)

    const listed = agentSessionMessageService.listSessionMessages(SESSION_ID)
    const listedWithGroup = listed.items.find((item) => item.id === MSG_WITH_GROUP)
    const listedDefault = listed.items.find((item) => item.id === MSG_DEFAULT)
    expect(listedWithGroup).toBeDefined()
    expect(listedDefault).toBeDefined()
    expect(listedWithGroup?.siblingsGroupId).toBe(42)
    expect(listedWithGroup?.compactionSummary).toBe('Compacted summary text')
    expect(listedDefault).not.toHaveProperty('siblingsGroupId')
    expect(listedDefault).not.toHaveProperty('compactionSummary')

    const metadataPage = agentSessionMessageService.listLiveCreatedInRangeMetadataPage({
      fromMs: 0,
      toMs: Number.MAX_SAFE_INTEGER,
      sessionId: SESSION_ID,
      limit: 10
    })
    for (const meta of metadataPage.items) {
      const entity = agentSessionMessageService.getSessionMessage(meta.sessionId, meta.id)
      expect(meta.entityJsonBytes).toBe(Buffer.byteLength(JSON.stringify(entity), 'utf8'))
    }
  })
})
