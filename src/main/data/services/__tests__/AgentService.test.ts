import '@data/services/AgentSessionMessageService'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentChannelTable } from '@data/db/schemas/agentChannel'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSkillTable } from '@data/db/schemas/agentSkill'
import { agentTaskConversationTable } from '@data/db/schemas/agentTaskConversation'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentKnowledgeBaseTable, agentMcpServerTable } from '@data/db/schemas/assistantRelations'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { promptBindingTable, promptTable } from '@data/db/schemas/prompt'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
// Importing the singleton loads AgentGlobalSkillService so it self-registers in the
// data-service registry, which createAgent resolves lazily for skill validation/join.
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { mcpServerService } from '@data/services/McpServerService'
import { modelService } from '@data/services/ModelService'
import { pinService } from '@data/services/PinService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { generateOrderKeyBetween, generateOrderKeySequence } from '@data/services/utils/orderKey'
import { loadBuiltinAgentDefaults } from '@main/ai/agents/builtin/builtinAgentDefinition'
import { CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'
import { ErrorCode } from '@shared/data/api/errors'
import { UpdateAgentSchema } from '@shared/data/api/schemas/agents'
import { createUniqueModelId, MODEL_CAPABILITY } from '@shared/data/types/model'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

// The data-service layer is synchronous under better-sqlite3: failing calls
// throw inline instead of rejecting a promise. Capture the thrown error so we
// can assert on its shape.
function captureError(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('Expected the call to throw, but it returned normally')
}

function createAgentForTest(request: Parameters<typeof agentService.createAgentWithId>[1]) {
  return agentService.createAgentWithId(randomUUID(), request)
}

vi.mock('@main/apiServer/services/mcp', () => ({
  mcpApiService: {
    getServerInfo: vi.fn()
  }
}))

vi.mock('@main/apiServer/utils', () => ({
  validateModelId: vi.fn()
}))

vi.mock('@main/apiServer/services/models', () => ({
  modelsService: {
    getModels: vi.fn()
  }
}))

describe('AgentService', () => {
  const dbh = setupTestDatabase()

  it('filters requested IDs before pagination and excludes deleted agents', async () => {
    const rows = generateOrderKeySequence(502).map((orderKey, index) => ({
      id: `agent-${index}`,
      name: `Agent ${index}`,
      type: 'claude-code',
      instructions: '',
      orderKey,
      deletedAt: index === 501 ? Date.now() : null
    }))
    dbh.db.insert(agentTable).values(rows).run()
    const result = agentService.listAgents({ ids: ['agent-500', 'agent-501', 'missing'], limit: 1 })
    expect(result.agents.map((agent) => agent.id)).toEqual(['agent-500'])
    expect(result.total).toBe(1)
  })

  // Seed a user_model row whose id is the canonical FK form, so createAgent
  // calls with `model: <canonical id>` satisfy the FK.
  const TEST_MODEL_ID = 'anthropic::claude-3-5-sonnet'
  beforeEach(async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'en-US')
    await dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'anthropic', name: 'anthropic', orderKey: generateOrderKeyBetween(null, null) })
      .onConflictDoNothing()
    await dbh.db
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
  })

  async function insertAgent(
    overrides: Partial<typeof agentTable.$inferInsert> & { mcps?: string[]; knowledgeBaseIds?: string[] } = {}
  ): Promise<{ id: string }> {
    const id = overrides.id ?? `agent_test_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`
    const { mcps, knowledgeBaseIds, ...rest } = overrides
    const base: typeof agentTable.$inferInsert = {
      type: 'claude-code',
      name: 'Test Agent',
      instructions: 'You are a helpful assistant.',
      // Default to NULL; model-behavior tests override it with a seeded user_model FK.
      model: null,
      orderKey: 'a0',
      ...rest,
      id
    }
    await dbh.db.insert(agentTable).values(base)
    // Insert junction rows for MCP associations
    if (mcps && mcps.length > 0) {
      await dbh.db.insert(agentMcpServerTable).values(mcps.map((mcpId) => ({ agentId: id, mcpServerId: mcpId })))
    }
    if (knowledgeBaseIds && knowledgeBaseIds.length > 0) {
      await dbh.db
        .insert(agentKnowledgeBaseTable)
        .values(knowledgeBaseIds.map((knowledgeBaseId) => ({ agentId: id, knowledgeBaseId })))
    }
    return { id }
  }

  async function seedModelRefs() {
    await dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'anthropic',
        name: 'Anthropic',
        orderKey: generateOrderKeyBetween(null, null)
      })
      .onConflictDoNothing()
    await dbh.db
      .insert(userModelTable)
      .values({
        id: createUniqueModelId('anthropic', 'claude-sonnet-4-5'),
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        presetModelId: null,
        name: 'Claude Sonnet 4.5',
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        isHidden: false,
        orderKey: generateOrderKeyBetween(null, null)
      })
      .onConflictDoNothing()
  }

  // Subscription (external-CLI `claude-code` registry preset) and gateway providers for tier routing.
  const SUBSCRIPTION_MODEL_ID = 'claude-code::claude-sonnet-4-5'
  const SUBSCRIPTION_MODEL_2_ID = 'claude-code::claude-opus-4-5'
  const SUBSCRIPTION_TIER_ID = 'claude-code::claude-haiku-4-5'
  const GATEWAY_MODEL_ID = 'openai::gpt-5'
  const GATEWAY_MODEL_2_ID = 'openai::gpt-5-mini'
  const GATEWAY_MODEL_3_ID = 'openai::gpt-5-nano'

  async function seedTierModels() {
    await dbh.db
      .insert(userProviderTable)
      .values([
        {
          providerId: 'claude-code',
          presetProviderId: 'claude-code',
          name: 'Claude Code',
          orderKey: generateOrderKeyBetween(null, null)
        },
        {
          providerId: 'openai',
          presetProviderId: 'openai',
          name: 'OpenAI',
          orderKey: generateOrderKeyBetween(null, null)
        }
      ])
      .onConflictDoNothing()
    await dbh.db
      .insert(userModelTable)
      .values([
        {
          id: SUBSCRIPTION_MODEL_ID,
          providerId: 'claude-code',
          modelId: 'claude-sonnet-4-5',
          name: 'Claude Sonnet 4.5',
          capabilities: [],
          supportsStreaming: true,
          orderKey: generateOrderKeyBetween(null, null)
        },
        {
          id: SUBSCRIPTION_MODEL_2_ID,
          providerId: 'claude-code',
          modelId: 'claude-opus-4-5',
          name: 'Claude Opus 4.5',
          capabilities: [],
          supportsStreaming: true,
          orderKey: generateOrderKeyBetween(null, null)
        },
        {
          id: SUBSCRIPTION_TIER_ID,
          providerId: 'claude-code',
          modelId: 'claude-haiku-4-5',
          name: 'Claude Haiku 4.5',
          capabilities: [],
          supportsStreaming: true,
          orderKey: generateOrderKeyBetween(null, null)
        },
        {
          id: GATEWAY_MODEL_ID,
          providerId: 'openai',
          modelId: 'gpt-5',
          name: 'GPT-5',
          capabilities: [],
          supportsStreaming: true,
          orderKey: generateOrderKeyBetween(null, null)
        },
        {
          id: GATEWAY_MODEL_2_ID,
          providerId: 'openai',
          modelId: 'gpt-5-mini',
          name: 'GPT-5 mini',
          capabilities: [],
          supportsStreaming: true,
          orderKey: generateOrderKeyBetween(null, null)
        },
        {
          id: GATEWAY_MODEL_3_ID,
          providerId: 'openai',
          modelId: 'gpt-5-nano',
          name: 'GPT-5 nano',
          capabilities: [],
          supportsStreaming: true,
          orderKey: generateOrderKeyBetween(null, null)
        }
      ])
      .onConflictDoNothing()
  }

  async function insertMcpServer(id: string, name?: string): Promise<void> {
    await dbh.db
      .insert(mcpServerTable)
      .values({ id, name: name ?? id, sortOrder: 0, isActive: false })
      .onConflictDoNothing()
  }

  // BM25-only base: no embedding model / dimensions, which keeps the status/error check
  // constraint happy without needing to seed a user_model for the embedding FK.
  async function insertKnowledgeBase(id: string): Promise<void> {
    await dbh.db
      .insert(knowledgeBaseTable)
      .values({
        orderKey: 'a0',
        id,
        name: id,
        status: 'completed',
        error: null,
        embeddingModelId: null,
        dimensions: null,
        chunkSize: 1024,
        chunkOverlap: 200
      })
      .onConflictDoNothing()
  }

  async function insertGlobalSkill(id: string, folderName?: string, source: string = 'local'): Promise<void> {
    await dbh.db
      .insert(agentGlobalSkillTable)
      .values({ id, name: id, folderName: folderName ?? id, source, contentHash: `hash-${id}` })
      .onConflictDoNothing()
  }

  describe('createAgent', () => {
    it('creates preset and custom provider agents inside database initialization transactions', () => {
      const presetProviderId = 'startup-preset'
      const customProviderId = 'startup-custom'
      const presetModelId = createUniqueModelId(presetProviderId, 'claude-sonnet-4-5')
      const customModelId = createUniqueModelId(customProviderId, 'gpt-oss-120b')

      dbh.db
        .insert(userProviderTable)
        .values([
          {
            providerId: presetProviderId,
            presetProviderId: 'anthropic',
            name: 'Startup Anthropic',
            orderKey: generateOrderKeyBetween(null, null)
          },
          {
            providerId: customProviderId,
            name: 'Startup Custom',
            presetProviderId: 'groq',
            orderKey: generateOrderKeyBetween(null, null)
          }
        ])
        .run()
      dbh.db
        .insert(userModelTable)
        .values([
          {
            id: presetModelId,
            providerId: presetProviderId,
            modelId: 'claude-sonnet-4-5',
            presetModelId: 'claude-sonnet-4-5',
            name: 'Preset Reasoner',
            capabilities: [MODEL_CAPABILITY.REASONING],
            orderKey: generateOrderKeyBetween(null, null)
          },
          {
            id: customModelId,
            providerId: customProviderId,
            modelId: 'gpt-oss-120b',
            presetModelId: 'gpt-oss-120b',
            name: 'Custom Reasoner',
            capabilities: [MODEL_CAPABILITY.REASONING],
            reasoning: { controls: [{ kind: 'effort', values: ['low', 'high'] }] },
            supportsStreaming: true,
            orderKey: generateOrderKeyBetween(null, null)
          }
        ])
        .run()

      const getPathMock = vi.mocked(application.getPath)
      const originalGetPathImplementation = getPathMock.getMockImplementation()
      getPathMock.mockImplementation((key, filename) =>
        key === 'feature.provider_registry.data' && filename
          ? resolve(process.cwd(), 'packages/provider-registry/data', filename)
          : key === 'app.root'
            ? resolve(process.cwd(), filename ?? '')
            : (originalGetPathImplementation?.(key, filename) ?? `/mock/${key}${filename ? `/${filename}` : ''}`)
      )
      providerRegistryService.clearCache()

      const dbService = application.get('DbService')
      const getDbMock = vi.mocked(dbService.getDb)
      getDbMock.mockImplementation(() => {
        throw new Error('Database is not initialized, please call init() first!')
      })

      const [presetCreated, customCreated, presetModel, customModel] = (() => {
        try {
          return dbh.db.transaction((tx) => {
            const presetCreated = agentService.createAgentTx(tx, 'startup-preset-agent', {
              id: 'startup-preset-agent',
              type: 'claude-code',
              name: 'Preset Agent',
              description: '',
              instructions: '',
              model: presetModelId,
              configuration: { reasoning_effort: 'high' }
            })
            const customCreated = agentService.createAgentTx(tx, 'startup-custom-agent', {
              id: 'startup-custom-agent',
              type: 'claude-code',
              name: 'Custom Agent',
              description: '',
              instructions: '',
              model: customModelId,
              configuration: { reasoning_effort: 'low' }
            })
            return [
              presetCreated,
              customCreated,
              modelService.findByIdTx(tx, presetModelId),
              modelService.findByIdTx(tx, customModelId)
            ] as const
          })
        } finally {
          getDbMock.mockImplementation(() => dbh.db)
          if (originalGetPathImplementation) getPathMock.mockImplementation(originalGetPathImplementation)
          providerRegistryService.clearCache()
        }
      })()

      expect(presetCreated?.modelName).toBe('Preset Reasoner')
      expect(customCreated?.modelName).toBe('Custom Reasoner')

      expect(presetModel?.capabilities).toContain(MODEL_CAPABILITY.REASONING)
      expect(presetModel?.reasoning?.controls).toHaveLength(2)
      expect(presetModel?.reasoning?.controls).toEqual(
        expect.arrayContaining([{ kind: 'budget', min: 1024, max: 64_000 }, { kind: 'toggle' }])
      )
      expect(customModel?.capabilities).toContain(MODEL_CAPABILITY.REASONING)
      expect(customModel?.reasoning?.controls).toEqual([{ kind: 'effort', values: ['low', 'medium', 'high'] }])
      expect(customModel?.requestControls?.serviceTier).toEqual({
        default: 'standard',
        options: ['standard', 'auto', 'fast', 'flex'],
        values: { standard: 'on_demand', auto: 'auto', fast: 'performance', flex: 'flex' }
      })
      expect(agentService.getAgent('startup-preset-agent')?.configuration?.reasoning_effort).toBe('high')
      expect(agentService.getAgent('startup-custom-agent')?.configuration?.reasoning_effort).toBe('low')
    })

    it('notifies live agent lists after creation', () => {
      notifyDataApiDataChangeMock.mockClear()

      const agent = createAgentForTest({
        type: 'claude-code',
        name: 'Externally Created',
        model: TEST_MODEL_ID
      })

      expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
        { endpoint: '/agents', kind: 'membership', entityIds: [agent.id] }
      ])
    })

    it('notifies live agent reads after an update, including main-process writers', () => {
      const agent = createAgentForTest({ type: 'claude-code', name: 'Before', model: TEST_MODEL_ID })
      notifyDataApiDataChangeMock.mockClear()

      agentService.updateAgent(agent.id, { name: 'After' })

      expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
        { endpoint: '/agents', kind: 'projection', entityIds: [agent.id] },
        { endpoint: '/agents/:agentId', entityIds: [agent.id] }
      ])
    })

    it('sets the conversation override and Agent default together', async () => {
      await seedModelRefs()
      const initialModel = createUniqueModelId('anthropic', 'claude-sonnet-4-5')
      const agent = createAgentForTest({ type: 'claude-code', name: 'Agent', model: initialModel })
      const session = agentSessionService.create({ agentId: agent.id, name: 'Current', workspace: { type: 'system' } })
      const sibling = agentSessionService.create({
        agentId: agent.id,
        name: 'Sibling',
        model: initialModel,
        workspace: { type: 'system' }
      })

      agentService.updateAgent(agent.id, { model: TEST_MODEL_ID, modelSessionId: session.id })

      expect(agentService.getAgent(agent.id)?.model).toBe(TEST_MODEL_ID)
      expect(agentSessionService.getById(session.id).model).toBe(TEST_MODEL_ID)
      expect(agentSessionService.getById(sibling.id).model).toBe(initialModel)
    })

    it('rejects a stale model switch after the conversation moves to another Agent', async () => {
      const agent = await insertAgent({ model: null })
      const nextAgent = createAgentForTest({ type: 'claude-code', name: 'New Agent', model: TEST_MODEL_ID })
      const session = agentSessionService.create({ agentId: agent.id, name: 'Current', workspace: { type: 'system' } })
      agentSessionService.update(session.id, { agentId: nextAgent.id })

      expect(() => agentService.updateAgent(agent.id, { model: TEST_MODEL_ID, modelSessionId: session.id })).toThrow()

      expect(agentService.getAgent(agent.id)?.model).toBeNull()
      expect(agentSessionService.getById(session.id).model).toBeNull()
    })

    it('persists plan and small models when provided', async () => {
      const agent = createAgentForTest({
        type: 'claude-code',
        name: 'Model Roles Test',
        model: TEST_MODEL_ID,
        planModel: TEST_MODEL_ID,
        smallModel: TEST_MODEL_ID
      })

      expect(agent).toMatchObject({
        model: TEST_MODEL_ID,
        planModel: TEST_MODEL_ID,
        smallModel: TEST_MODEL_ID
      })
    })

    it('clears plan and small models when PATCHed with null', async () => {
      const created = await insertAgent({
        model: TEST_MODEL_ID,
        planModel: TEST_MODEL_ID,
        smallModel: TEST_MODEL_ID
      })

      const updated = agentService.updateAgent(created.id, { planModel: null, smallModel: null })

      // The entity reports the tiers as unset; the row itself holds SQL NULL.
      expect(updated).toMatchObject({ planModel: undefined, smallModel: undefined })
      const [row] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, created.id))
      expect(row.planModel).toBeNull()
      expect(row.smallModel).toBeNull()
    })

    // The composer agent-default switch PATCHes only model/modelSessionId; the service is
    // the shared boundary that must drop tiers the new primary cannot route.
    it('clears subscription tiers when a model-only update switches to a gateway primary', async () => {
      await seedTierModels()
      const agent = await insertAgent({
        model: SUBSCRIPTION_MODEL_ID,
        planModel: SUBSCRIPTION_TIER_ID,
        smallModel: SUBSCRIPTION_TIER_ID
      })

      const updated = agentService.updateAgent(agent.id, { model: TEST_MODEL_ID })

      expect(updated).toMatchObject({ model: TEST_MODEL_ID, planModel: undefined, smallModel: undefined })
      const [row] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, agent.id))
      expect(row.planModel).toBeNull()
      expect(row.smallModel).toBeNull()
    })

    it('clears off-provider gateway tiers when a model-only update switches to a subscription primary', async () => {
      await seedTierModels()
      const agent = await insertAgent({
        model: TEST_MODEL_ID,
        planModel: SUBSCRIPTION_TIER_ID,
        smallModel: TEST_MODEL_ID
      })

      const updated = agentService.updateAgent(agent.id, { model: SUBSCRIPTION_MODEL_ID })

      // Same-provider subscription tier stays; the gateway tier cannot be pinned by it.
      expect(updated).toMatchObject({
        model: SUBSCRIPTION_MODEL_ID,
        planModel: SUBSCRIPTION_TIER_ID,
        smallModel: undefined
      })
    })

    it('keeps gateway tiers across a gateway-to-gateway primary switch', async () => {
      await seedTierModels()
      const agent = await insertAgent({ model: TEST_MODEL_ID, planModel: TEST_MODEL_ID, smallModel: GATEWAY_MODEL_ID })

      const updated = agentService.updateAgent(agent.id, { model: GATEWAY_MODEL_ID })

      expect(updated).toMatchObject({ model: GATEWAY_MODEL_ID, planModel: TEST_MODEL_ID, smallModel: GATEWAY_MODEL_ID })
    })

    // Historical tiers can be incompatible with the agent default yet be the
    // working pins of a session carrying its own model override on another
    // route. An unrelated PATCH must not normalize (erase) them; only a
    // primary change or an explicit tier edit re-checks routability.
    it('preserves historical tiers on an unrelated PATCH', async () => {
      await seedTierModels()
      const agent = await insertAgent({
        model: SUBSCRIPTION_MODEL_ID,
        planModel: GATEWAY_MODEL_ID,
        smallModel: TEST_MODEL_ID
      })

      agentService.updateAgent(agent.id, { name: 'Renamed' })

      const [row] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, agent.id))
      expect(row.name).toBe('Renamed')
      expect(row.planModel).toBe(GATEWAY_MODEL_ID)
      expect(row.smallModel).toBe(TEST_MODEL_ID)
    })

    // The composer agent-default switch PATCHes only model/modelSessionId and
    // can stay within one credential route (subscription → subscription). That
    // must not erase gateway tiers still serving another conversation whose
    // session override is a gateway model: its aliases resolve from the tiers.
    it('preserves tiers another session still uses when the agent-default switch stays within the subscription provider', async () => {
      await seedTierModels()
      const agent = await insertAgent({
        model: SUBSCRIPTION_MODEL_ID,
        planModel: GATEWAY_MODEL_ID,
        smallModel: GATEWAY_MODEL_ID
      })
      const gatewaySession = agentSessionService.create({
        agentId: agent.id,
        name: 'Gateway conversation',
        model: TEST_MODEL_ID,
        workspace: { type: 'system' }
      })
      const subscriptionSession = agentSessionService.create({
        agentId: agent.id,
        name: 'Subscription conversation',
        model: SUBSCRIPTION_MODEL_ID,
        workspace: { type: 'system' }
      })

      agentService.updateAgent(agent.id, { model: SUBSCRIPTION_MODEL_2_ID, modelSessionId: subscriptionSession.id })

      const [row] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, agent.id))
      expect(row.model).toBe(SUBSCRIPTION_MODEL_2_ID)
      expect(row.planModel).toBe(GATEWAY_MODEL_ID)
      expect(row.smallModel).toBe(GATEWAY_MODEL_ID)
      expect(agentSessionService.getById(gatewaySession.id).model).toBe(TEST_MODEL_ID)
      expect(agentSessionService.getById(subscriptionSession.id).model).toBe(SUBSCRIPTION_MODEL_2_ID)
    })

    it('still clears tiers no other session can route on a same-provider subscription switch', async () => {
      await seedTierModels()
      const agent = await insertAgent({
        model: SUBSCRIPTION_MODEL_ID,
        planModel: GATEWAY_MODEL_ID,
        smallModel: GATEWAY_MODEL_ID
      })
      // The only other session override is the old subscription model itself:
      // a gateway tier is pinned to that primary at runtime, never resolved
      // from the stored tier, so the switch still clears it.
      agentSessionService.create({
        agentId: agent.id,
        name: 'Subscription conversation',
        model: SUBSCRIPTION_MODEL_ID,
        workspace: { type: 'system' }
      })
      const originSession = agentSessionService.create({
        agentId: agent.id,
        name: 'Origin conversation',
        model: SUBSCRIPTION_MODEL_ID,
        workspace: { type: 'system' }
      })

      agentService.updateAgent(agent.id, { model: SUBSCRIPTION_MODEL_2_ID, modelSessionId: originSession.id })

      const [row] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, agent.id))
      expect(row.planModel).toBeNull()
      expect(row.smallModel).toBeNull()
    })

    // The edit dialog and the config tool encode their derived auto-clear as an
    // *omitted* tier in the same PATCH as the primary change (an explicit
    // `null` is reserved for a deliberate clear). That is the primary change
    // dropping the tier, not a standalone clear, so a tier another session
    // still routes must survive it too.
    it('preserves tiers another session still uses when the PATCH bundles the primary change with omitted tiers', async () => {
      await seedTierModels()
      const agent = await insertAgent({
        model: SUBSCRIPTION_MODEL_ID,
        planModel: GATEWAY_MODEL_ID,
        smallModel: GATEWAY_MODEL_ID
      })
      agentSessionService.create({
        agentId: agent.id,
        name: 'Gateway conversation',
        model: TEST_MODEL_ID,
        workspace: { type: 'system' }
      })
      agentSessionService.create({
        agentId: agent.id,
        name: 'Subscription conversation',
        model: SUBSCRIPTION_MODEL_ID,
        workspace: { type: 'system' }
      })

      agentService.updateAgent(agent.id, {
        model: SUBSCRIPTION_MODEL_2_ID
      })

      const [row] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, agent.id))
      expect(row.model).toBe(SUBSCRIPTION_MODEL_2_ID)
      expect(row.planModel).toBe(GATEWAY_MODEL_ID)
      expect(row.smallModel).toBe(GATEWAY_MODEL_ID)
    })

    // An explicit `null` is a deliberate clear, so it lands even when bundled
    // with a primary change the new primary cannot route the tier under and
    // another conversation could still route the stored tier.
    it('honours a deliberate clear bundled with an incompatible primary change even when another session routes the tiers', async () => {
      await seedTierModels()
      const agent = await insertAgent({
        model: SUBSCRIPTION_MODEL_ID,
        planModel: GATEWAY_MODEL_ID,
        smallModel: GATEWAY_MODEL_ID
      })
      agentSessionService.create({
        agentId: agent.id,
        name: 'Gateway conversation',
        model: TEST_MODEL_ID,
        workspace: { type: 'system' }
      })

      agentService.updateAgent(agent.id, {
        model: SUBSCRIPTION_MODEL_2_ID,
        planModel: null,
        smallModel: null
      })

      const [row] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, agent.id))
      expect(row.model).toBe(SUBSCRIPTION_MODEL_2_ID)
      expect(row.planModel).toBeNull()
      expect(row.smallModel).toBeNull()
    })

    it('still honours a bundled explicit null clear when no other session can route the tiers', async () => {
      await seedTierModels()
      const agent = await insertAgent({
        model: SUBSCRIPTION_MODEL_ID,
        planModel: GATEWAY_MODEL_ID,
        smallModel: GATEWAY_MODEL_ID
      })
      agentSessionService.create({
        agentId: agent.id,
        name: 'Subscription conversation',
        model: SUBSCRIPTION_MODEL_ID,
        workspace: { type: 'system' }
      })
      const originSession = agentSessionService.create({
        agentId: agent.id,
        name: 'Origin conversation',
        model: SUBSCRIPTION_MODEL_ID,
        workspace: { type: 'system' }
      })

      agentService.updateAgent(agent.id, {
        model: SUBSCRIPTION_MODEL_2_ID,
        modelSessionId: originSession.id,
        planModel: null,
        smallModel: null
      })

      const [row] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, agent.id))
      expect(row.planModel).toBeNull()
      expect(row.smallModel).toBeNull()
    })

    it('still clears tiers on a standalone explicit clear even when another session routes them', async () => {
      await seedTierModels()
      const agent = await insertAgent({
        model: SUBSCRIPTION_MODEL_ID,
        planModel: GATEWAY_MODEL_ID,
        smallModel: GATEWAY_MODEL_ID
      })
      agentSessionService.create({
        agentId: agent.id,
        name: 'Gateway conversation',
        model: TEST_MODEL_ID,
        workspace: { type: 'system' }
      })

      agentService.updateAgent(agent.id, { planModel: null, smallModel: null })

      const [row] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, agent.id))
      expect(row.planModel).toBeNull()
      expect(row.smallModel).toBeNull()
    })

    // An explicit `null` is a deliberate clear batched into the same PATCH as
    // a compatible (gateway → gateway) primary change — it must survive even
    // when another conversation could still route the stored tier.
    it('honours a deliberate clear bundled with a compatible primary change even when another session routes the tiers', async () => {
      await seedTierModels()
      const agent = await insertAgent({
        model: TEST_MODEL_ID,
        planModel: GATEWAY_MODEL_ID,
        smallModel: GATEWAY_MODEL_ID
      })
      agentSessionService.create({
        agentId: agent.id,
        name: 'Gateway conversation',
        model: GATEWAY_MODEL_2_ID,
        workspace: { type: 'system' }
      })

      agentService.updateAgent(agent.id, {
        model: GATEWAY_MODEL_3_ID,
        planModel: null,
        smallModel: null
      })

      const [row] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, agent.id))
      expect(row.model).toBe(GATEWAY_MODEL_3_ID)
      expect(row.planModel).toBeNull()
      expect(row.smallModel).toBeNull()
    })

    it('re-checks only the explicitly edited tier, leaving the other historical tier alone', async () => {
      await seedTierModels()
      const agent = await insertAgent({
        model: SUBSCRIPTION_MODEL_ID,
        planModel: GATEWAY_MODEL_ID,
        smallModel: GATEWAY_MODEL_ID
      })

      agentService.updateAgent(agent.id, { planModel: SUBSCRIPTION_TIER_ID })

      const [row] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, agent.id))
      expect(row.planModel).toBe(SUBSCRIPTION_TIER_ID)
      expect(row.smallModel).toBe(GATEWAY_MODEL_ID)
    })

    it('does not mislabel non-skill FK failures as stale selected skills', async () => {
      const error = captureError(() =>
        createAgentForTest({
          type: 'claude-code',
          name: 'Missing Model',
          model: 'anthropic::missing-model'
        })
      )
      expect(error).toMatchObject({
        code: ErrorCode.NOT_FOUND,
        details: { resource: 'Agent' },
        message: expect.not.stringContaining('selected skill no longer exists')
      })

      const agents = await dbh.db.select().from(agentTable).where(eq(agentTable.name, 'Missing Model'))
      expect(agents).toHaveLength(0)
    })

    describe('with channels', () => {
      const telegram = {
        type: 'telegram' as const,
        name: 'Telegram',
        isActive: true,
        config: { bot_token: 'token-1', allowed_chat_ids: ['42'] }
      }

      it('creates the channels bound to the new Agent in the system workspace', async () => {
        notifyDataApiDataChangeMock.mockClear()
        const agent = createAgentForTest({
          type: 'claude-code',
          name: 'With Channels',
          model: TEST_MODEL_ID,
          channels: [telegram, { ...telegram, name: 'Second', isActive: false, permissionMode: 'plan' }]
        })

        const channels = await dbh.db.select().from(agentChannelTable).where(eq(agentChannelTable.agentId, agent.id))
        expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
          { endpoint: '/agents', kind: 'membership', entityIds: [agent.id] },
          { endpoint: '/agent-workspaces', kind: 'membership' },
          { endpoint: '/agent-channels', kind: 'membership', entityIds: channels.map(({ id }) => id) },
          ...channels.map(({ id }) => ({
            endpoint: '/agent-channels/:channelId',
            routeParams: { channelId: id },
            entityIds: [id]
          }))
        ])
        expect(
          channels.map(({ name, type, isActive, permissionMode, workspace, config }) => ({
            name,
            type,
            isActive,
            permissionMode,
            workspace,
            config
          }))
        ).toEqual([
          {
            name: 'Telegram',
            type: 'telegram',
            isActive: true,
            permissionMode: null,
            workspace: { type: 'system' },
            config: telegram.config
          },
          {
            name: 'Second',
            type: 'telegram',
            isActive: false,
            permissionMode: 'plan',
            workspace: { type: 'system' },
            config: telegram.config
          }
        ])
      })

      it('leaves neither the Agent nor any channel when one channel is rejected', async () => {
        const error = captureError(() =>
          createAgentForTest({
            type: 'claude-code',
            name: 'Rolled Back',
            model: TEST_MODEL_ID,
            // The first channel is valid; the second is active without a token.
            channels: [telegram, { ...telegram, name: 'No token', config: { bot_token: '' } }]
          })
        )

        expect(error).toMatchObject({ code: ErrorCode.VALIDATION_ERROR })
        expect(await dbh.db.select().from(agentTable).where(eq(agentTable.name, 'Rolled Back'))).toHaveLength(0)
        expect(await dbh.db.select().from(agentChannelTable)).toHaveLength(0)
      })

      it('creates QR-login channels inactive, and Feishu with credentials as requested', async () => {
        const feishuConfig = { app_id: '', app_secret: '', encrypt_key: '', verification_token: '', domain: 'feishu' }
        const agent = createAgentForTest({
          type: 'claude-code',
          name: 'QR Channels',
          model: TEST_MODEL_ID,
          channels: [
            { type: 'wechat', name: 'WeChat', isActive: true, config: { token_path: '' } },
            { type: 'feishu', name: 'Feishu QR', isActive: true, config: { ...feishuConfig, domain: 'feishu' } },
            {
              type: 'feishu',
              name: 'Feishu App',
              isActive: true,
              config: { ...feishuConfig, domain: 'lark', app_id: 'cli_1', app_secret: 'secret' }
            }
          ]
        })

        const channels = await dbh.db.select().from(agentChannelTable).where(eq(agentChannelTable.agentId, agent.id))
        expect(Object.fromEntries(channels.map((channel) => [channel.name, channel.isActive]))).toEqual({
          WeChat: false,
          'Feishu QR': false,
          'Feishu App': true
        })
      })
    })
  })

  describe('ensureBuiltinAgent', () => {
    const defaults: Parameters<typeof agentService.ensureBuiltinAgent>[0] = {
      builtinRole: 'assistant',
      name: 'Cherry Assistant',
      preferredModelId: TEST_MODEL_ID,
      type: 'claude-code',
      configuration: {
        avatar: '🍒',
        permission_mode: 'default' as const,
        env_vars: {}
      }
    }

    function builtinRows() {
      return dbh.db
        .select()
        .from(agentTable)
        .where(sql`json_extract(${agentTable.configuration}, '$.builtin_role') = 'assistant'`)
        .all()
    }

    function activeBuiltinRows() {
      return dbh.db
        .select()
        .from(agentTable)
        .where(
          sql`${agentTable.deletedAt} IS NULL AND json_extract(${agentTable.configuration}, '$.builtin_role') = 'assistant'`
        )
        .all()
    }

    it('creates a new Doctor Agent on demand with Pi Durable restrictions', () => {
      vi.spyOn(application, 'getPath').mockReturnValueOnce(resolve('resources/builtin-agents'))
      const doctor = agentService.ensureBuiltinAgent({
        ...loadBuiltinAgentDefaults('doctor', 'en-US'),
        builtinRole: 'doctor',
        preferredModelId: TEST_MODEL_ID
      })
      expect(agentService.getAgent(doctor.id)).toMatchObject({
        type: 'pi-durable',
        model: TEST_MODEL_ID,
        disabledTools: expect.arrayContaining(['bash', 'powershell', 'read', 'edit', 'write', 'codemode'])
      })
    })

    it('creates one protected assistant and returns it unchanged on repeated calls', () => {
      const first = agentService.ensureBuiltinAgent(defaults)
      const second = agentService.ensureBuiltinAgent({
        builtinRole: 'assistant',
        name: 'Replacement Name',
        preferredModelId: null,
        type: 'claude-code',
        configuration: { avatar: '🤖' }
      })

      expect(second).toEqual(first)
      expect(first).toMatchObject({
        name: 'Cherry Assistant',
        model: TEST_MODEL_ID,
        configuration: {
          avatar: '🍒',
          permission_mode: 'default',
          env_vars: {},
          builtin_role: 'assistant'
        }
      })
      expect(activeBuiltinRows()).toHaveLength(1)
    })

    it('restores exactly one active assistant after the previous row was soft-deleted', () => {
      const first = agentService.ensureBuiltinAgent(defaults)
      dbh.db
        .update(agentTable)
        .set({ deletedAt: Date.UTC(2026, 0, 1) })
        .where(eq(agentTable.id, first.id))
        .run()

      const restored = agentService.ensureBuiltinAgent(defaults)
      const repeated = agentService.ensureBuiltinAgent(defaults)

      expect(restored.id).not.toBe(first.id)
      expect(repeated.id).toBe(restored.id)
      expect(builtinRows()).toHaveLength(2)
      expect(activeBuiltinRows()).toHaveLength(1)
    })

    it('restores the assistant after the Agent delete endpoint removed its row', () => {
      const first = agentService.ensureBuiltinAgent(defaults)

      expect(agentService.deleteAgent(first.id, { deleteSessions: true })).toMatchObject({ deleted: true })

      const restored = agentService.ensureBuiltinAgent(defaults)

      expect(restored.id).not.toBe(first.id)
      expect(agentService.getAgent(first.id)).toBeNull()
      expect(activeBuiltinRows()).toHaveLength(1)
    })

    // Catches a Support agent restored in place without telling Agent lists it is back.
    it('announces a soft-deleted Support agent restored in place', () => {
      const supportDefaults: Parameters<typeof agentService.ensureBuiltinAgent>[0] = {
        ...defaults,
        builtinRole: 'support',
        name: 'Cherry Support'
      }
      const first = agentService.ensureBuiltinAgent(supportDefaults)
      dbh.db
        .update(agentTable)
        .set({ deletedAt: Date.UTC(2026, 0, 1) })
        .where(eq(agentTable.id, first.id))
        .run()

      notifyDataApiDataChangeMock.mockClear()
      const restored = agentService.ensureBuiltinAgent(supportDefaults)
      // Restored in place under the reserved identity — not a fresh row.
      expect(restored.id).toBe(first.id)
      // An active repeat announces nothing.
      agentService.ensureBuiltinAgent(supportDefaults)

      expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
        { endpoint: '/agents', kind: 'membership', entityIds: [first.id] }
      ])
    })

    it('leaves the model unset when the default cannot run the Agent runtime', () => {
      dbh.db
        .insert(userProviderTable)
        .values({ providerId: 'embedding', name: 'Embedding', orderKey: generateOrderKeyBetween(null, null) })
        .run()
      dbh.db
        .insert(userModelTable)
        .values({
          id: 'embedding::vectors',
          providerId: 'embedding',
          modelId: 'vectors',
          name: 'Vectors',
          capabilities: ['embedding'],
          supportsStreaming: false,
          orderKey: generateOrderKeyBetween(null, null)
        })
        .run()

      const assistant = agentService.ensureBuiltinAgent({
        ...defaults,
        preferredModelId: 'embedding::vectors'
      })

      expect(assistant.model).toBeNull()
    })

    it('does not trust a Support role on an ordinary ID and restores the fixed identity in place', async () => {
      await insertAgent({
        id: 'ordinary-support',
        name: 'User Agent',
        instructions: 'User instructions',
        configuration: { builtin_role: 'support', avatar: 'U' }
      })
      await insertAgent({
        id: CHERRY_SUPPORT_AGENT_ID,
        name: 'Existing Support',
        description: 'Keep description',
        instructions: 'Keep fixed instructions',
        model: TEST_MODEL_ID,
        deletedAt: Date.UTC(2026, 0, 1),
        configuration: { avatar: 'S', heartbeat_interval: 7 }
      })

      const support = agentService.ensureBuiltinAgent({ ...defaults, builtinRole: 'support' })

      expect(support).toMatchObject({
        id: CHERRY_SUPPORT_AGENT_ID,
        name: 'Existing Support',
        description: 'Keep description',
        instructions: 'Keep fixed instructions',
        model: TEST_MODEL_ID,
        configuration: { avatar: 'S', heartbeat_interval: 7, builtin_role: 'support' }
      })
      const [restoredRow] = dbh.db
        .select({ deletedAt: agentTable.deletedAt })
        .from(agentTable)
        .where(eq(agentTable.id, CHERRY_SUPPORT_AGENT_ID))
        .all()
      expect(restoredRow.deletedAt).toBeNull()
      expect(agentService.getAgent('ordinary-support')).toMatchObject({
        name: 'User Agent',
        instructions: 'User instructions',
        configuration: { avatar: 'U' }
      })
    })
  })

  describe('model updates', () => {
    it('normalizes a stored medium effort when switching the agent to Kimi K3', async () => {
      const kimiK3ModelId = createUniqueModelId('moonshot', 'kimi-k3')
      await dbh.db
        .insert(userProviderTable)
        .values({
          providerId: 'moonshot',
          presetProviderId: 'moonshot',
          name: 'Moonshot',
          orderKey: generateOrderKeyBetween(null, null)
        })
        .onConflictDoNothing()
      await dbh.db
        .insert(userModelTable)
        .values({
          id: kimiK3ModelId,
          providerId: 'moonshot',
          modelId: 'kimi-k3',
          presetModelId: 'kimi-k3',
          orderKey: generateOrderKeyBetween(null, null)
        })
        .onConflictDoNothing()
      const created = await insertAgent({ configuration: { reasoning_effort: 'medium' } })

      const updated = agentService.updateAgent(created.id, { model: kimiK3ModelId })

      expect(updated).toMatchObject({
        model: kimiK3ModelId,
        configuration: { reasoning_effort: 'high' }
      })
    })

    it('atomically normalizes the agent reasoning effort and preserves configuration', async () => {
      const created = await insertAgent({
        configuration: { avatar: '🤖', reasoning_effort: 'high' }
      })

      const updated = agentService.updateAgent(created.id, { model: TEST_MODEL_ID })

      expect(updated).toMatchObject({
        model: TEST_MODEL_ID,
        configuration: { avatar: '🤖', reasoning_effort: 'default' }
      })
    })

    it('merges a reasoning patch before normalizing it for the new model', async () => {
      const created = await insertAgent({
        configuration: { avatar: '🤖', bootstrap_completed: true, reasoning_effort: 'low' }
      })

      const updated = agentService.updateAgent(created.id, {
        model: TEST_MODEL_ID,
        configuration: { reasoning_effort: 'high' }
      })

      expect(updated).toMatchObject({
        model: TEST_MODEL_ID,
        configuration: {
          avatar: '🤖',
          bootstrap_completed: true,
          reasoning_effort: 'default'
        }
      })
    })

    it('validates a reasoning patch against the caller-supplied session model (inv_98911732422a84bf)', async () => {
      const kimiK3ModelId = createUniqueModelId('moonshot', 'kimi-k3')
      await dbh.db
        .insert(userProviderTable)
        .values({
          providerId: 'moonshot',
          presetProviderId: 'moonshot',
          name: 'Moonshot',
          orderKey: generateOrderKeyBetween(null, null)
        })
        .onConflictDoNothing()
      await dbh.db
        .insert(userModelTable)
        .values({
          id: kimiK3ModelId,
          providerId: 'moonshot',
          modelId: 'kimi-k3',
          presetModelId: 'kimi-k3',
          orderKey: generateOrderKeyBetween(null, null)
        })
        .onConflictDoNothing()
      // The agent's own model stays TEST_MODEL_ID (which supports only the
      // default effort); the session steering this edit overrides to Kimi K3,
      // so `high` must validate against the override, not the agent default
      // (cherry-pr-review inv_98911732422a84bf).
      const parsed = UpdateAgentSchema.parse({
        configuration: { reasoning_effort: 'high' },
        reasoningValidationModelId: kimiK3ModelId
      })
      expect(parsed.reasoningValidationModelId).toBe(kimiK3ModelId)
      const created = await insertAgent({ model: TEST_MODEL_ID, configuration: { reasoning_effort: 'low' } })

      const updated = agentService.updateAgent(created.id, {
        configuration: { reasoning_effort: 'high' },
        reasoningValidationModelId: kimiK3ModelId
      })
      expect(updated?.configuration?.reasoning_effort).toBe('high')

      // Without the hint the agent's unchanged model remains the basis.
      const updatedWithoutHint = agentService.updateAgent(created.id, {
        configuration: { reasoning_effort: 'high' }
      })
      expect(updatedWithoutHint?.configuration?.reasoning_effort).toBe('default')
    })

    it('preserves an explicit reasoning tombstone while changing the model', async () => {
      const created = await insertAgent({
        configuration: { avatar: '🤖', reasoning_effort: 'high' }
      })

      const updated = agentService.updateAgent(created.id, {
        model: TEST_MODEL_ID,
        configuration: { reasoning_effort: undefined }
      })

      expect(updated).toMatchObject({
        model: TEST_MODEL_ID,
        configuration: { avatar: '🤖' }
      })
      expect(updated?.configuration).not.toHaveProperty('reasoning_effort')
    })
  })

  describe('configuration patches', () => {
    it('merges each patch into the latest persisted configuration', async () => {
      const created = await insertAgent({
        configuration: { avatar: '🤖', plugin_state: 'keep-me' }
      })

      agentService.updateAgent(created.id, { configuration: { bootstrap_completed: true } })
      const updated = agentService.updateAgent(created.id, {
        configuration: { reasoning_effort: 'high' }
      })

      expect(updated?.configuration).toEqual({
        avatar: '🤖',
        plugin_state: 'keep-me',
        bootstrap_completed: true,
        reasoning_effort: 'high'
      })
    })

    it('normalizes an explicit reasoning patch against the current persisted model', async () => {
      const created = await insertAgent({
        model: TEST_MODEL_ID,
        configuration: { avatar: '🤖', reasoning_effort: 'low' }
      })

      const updated = agentService.updateAgent(created.id, {
        configuration: { reasoning_effort: 'high' }
      })

      expect(updated?.configuration).toEqual({
        avatar: '🤖',
        reasoning_effort: 'default'
      })
    })

    it('replaces nested configuration values instead of deep-merging them', async () => {
      const created = await insertAgent({
        configuration: { avatar: '🤖', env_vars: { A: '1', B: '2' } }
      })

      const updated = agentService.updateAgent(created.id, {
        configuration: { env_vars: { A: '3' } }
      })

      expect(updated?.configuration).toEqual({
        avatar: '🤖',
        env_vars: { A: '3' }
      })
    })

    it('removes an explicitly undefined key while preserving omitted siblings', async () => {
      const created = await insertAgent({
        configuration: { avatar: '🤖', heartbeat_interval: 10 }
      })

      const updated = agentService.updateAgent(created.id, {
        configuration: { heartbeat_interval: undefined }
      })

      expect(updated?.configuration).toEqual({ avatar: '🤖' })
    })

    // Catches two settings windows saving different prompt blocks, where the second save dropped the first.
    it('applies prompt overrides block by block, with null restoring a block', async () => {
      const created = await insertAgent({ configuration: { avatar: '🤖' } })

      agentService.updateAgent(created.id, { configuration: { prompt_overrides: { skills: 'My skills.' } } })
      agentService.updateAgent(created.id, {
        configuration: { prompt_overrides: { workspace_system: 'My workspace.' } }
      })
      expect(agentService.getAgent(created.id)?.configuration?.prompt_overrides).toEqual({
        skills: 'My skills.',
        workspace_system: 'My workspace.'
      })

      agentService.updateAgent(created.id, { configuration: { prompt_overrides: { skills: null } } })
      expect(agentService.getAgent(created.id)?.configuration?.prompt_overrides).toEqual({
        workspace_system: 'My workspace.'
      })

      agentService.updateAgent(created.id, { configuration: { prompt_overrides: { workspace_system: null } } })
      expect(agentService.getAgent(created.id)?.configuration).toEqual({ avatar: '🤖' })
    })
  })

  describe('builtin_role write protection', () => {
    it('does not expose a legacy Support marker on an ordinary Agent', async () => {
      await insertAgent({ id: 'legacy-support-read', configuration: { builtin_role: 'support', avatar: 'U' } })

      expect(agentService.getAgent('legacy-support-read')?.configuration).toEqual({ avatar: 'U' })
    })

    it('rejects createAgent when configuration carries a builtin_role', async () => {
      const error = captureError(() =>
        createAgentForTest({
          type: 'claude-code',
          name: 'Forged Assistant',
          model: TEST_MODEL_ID,
          configuration: { builtin_role: 'assistant' }
        })
      )
      expect(error).toMatchObject({
        code: ErrorCode.INVALID_OPERATION,
        message: expect.stringContaining('builtin_role')
      })

      const agents = await dbh.db.select().from(agentTable).where(eq(agentTable.name, 'Forged Assistant'))
      expect(agents).toHaveLength(0)
    })

    it('rejects updateAgent adding a builtin_role to an ordinary agent', async () => {
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'Ordinary Agent',
        model: TEST_MODEL_ID
      })

      const error = captureError(() =>
        agentService.updateAgent(created.id, { configuration: { builtin_role: 'assistant' } })
      )
      expect(error).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
      expect(agentService.getAgent(created.id)?.configuration?.builtin_role).toBeUndefined()
    })

    it('rejects updateAgent changing an existing builtin_role', async () => {
      // Seed through the internal tx path, as the Cherry Assistant seeder does.
      const agentId = 'agent_builtin_change'
      await insertAgent({ id: agentId, configuration: { builtin_role: 'assistant' } })

      const error = captureError(() =>
        agentService.updateAgent(agentId, { configuration: { builtin_role: 'other' as never } })
      )
      expect(error).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
      expect(agentService.getAgent(agentId)?.configuration?.builtin_role).toBe('assistant')
    })

    it('preserves the builtin_role when an update omits it from configuration', async () => {
      const agentId = 'agent_builtin_preserve'
      await insertAgent({ id: agentId, configuration: { builtin_role: 'assistant', avatar: '🍒' } })

      const updated = agentService.updateAgent(agentId, { configuration: { avatar: '🅰️' } })
      expect(updated?.configuration?.builtin_role).toBe('assistant')
      expect(updated?.configuration?.avatar).toBe('🅰️')
    })

    it('accepts an update that carries the existing builtin_role unchanged', async () => {
      const agentId = 'agent_builtin_roundtrip'
      await insertAgent({ id: agentId, configuration: { builtin_role: 'assistant' } })

      const updated = agentService.updateAgent(agentId, {
        configuration: { builtin_role: 'assistant', avatar: '🍒' }
      })
      expect(updated?.configuration?.builtin_role).toBe('assistant')
      expect(updated?.configuration?.avatar).toBe('🍒')
    })

    it('rejects preserving a legacy Support marker on a non-system ID', async () => {
      const agentId = 'legacy-forged-support'
      await insertAgent({ id: agentId, configuration: { builtin_role: 'support', avatar: 'U' } })

      const error = captureError(() =>
        agentService.updateAgent(agentId, { configuration: { builtin_role: 'support', avatar: 'changed' } })
      )

      expect(error).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
      expect(agentService.getAgent(agentId)?.configuration).toEqual({ avatar: 'U' })
    })
  })

  describe('disabledTools round-trip', () => {
    it('persists disabledTools on create and update', async () => {
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'Disabled Tools',
        model: TEST_MODEL_ID,
        disabledTools: ['Bash']
      })
      expect(created.disabledTools).toEqual(['Bash'])

      const updated = agentService.updateAgent(created.id, { disabledTools: ['Bash', 'Workflow'] })
      expect(updated?.disabledTools).toEqual(['Bash', 'Workflow'])

      const reloaded = agentService.getAgent(created.id)
      expect(reloaded?.disabledTools).toEqual(['Bash', 'Workflow'])
    })
  })

  describe('mcps round-trip', () => {
    it('persists mcps on create through the service', async () => {
      await insertMcpServer('mcp_a')
      await insertMcpServer('mcp_b')

      const created = createAgentForTest({
        type: 'claude-code',
        name: 'MCP Create',
        model: TEST_MODEL_ID,
        mcps: ['mcp_a', 'mcp_b']
      })
      expect([...(created.mcps ?? [])].sort()).toEqual(['mcp_a', 'mcp_b'])

      const reloaded = agentService.getAgent(created.id)
      expect([...(reloaded?.mcps ?? [])].sort()).toEqual(['mcp_a', 'mcp_b'])
    })

    it('replaces mcps when update provides a new array', async () => {
      await insertMcpServer('mcp_a')
      await insertMcpServer('mcp_b')
      await insertMcpServer('mcp_c')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'MCP Replace',
        model: TEST_MODEL_ID,
        mcps: ['mcp_a', 'mcp_b']
      })

      const updated = agentService.updateAgent(created.id, { mcps: ['mcp_c'] })
      expect(updated?.mcps).toEqual(['mcp_c'])

      const reloaded = agentService.getAgent(created.id)
      expect(reloaded?.mcps).toEqual(['mcp_c'])
    })

    // Load-bearing: the `if (newMcps !== undefined)` guard in updateAgent. If it
    // ever regressed to an unconditional delete, every unrelated update (e.g. a
    // rename) would wipe an agent's MCP servers — the exact data-loss class this
    // PR fixes.
    it('preserves existing mcps when update omits the field', async () => {
      await insertMcpServer('mcp_a')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'MCP Preserve',
        model: TEST_MODEL_ID,
        mcps: ['mcp_a']
      })

      const updated = agentService.updateAgent(created.id, { name: 'Renamed' })
      expect(updated?.name).toBe('Renamed')
      expect(updated?.mcps).toEqual(['mcp_a'])

      const reloaded = agentService.getAgent(created.id)
      expect(reloaded?.mcps).toEqual(['mcp_a'])
    })

    it('clears mcps when update passes an empty array', async () => {
      await insertMcpServer('mcp_a')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'MCP Clear',
        model: TEST_MODEL_ID,
        mcps: ['mcp_a']
      })

      const updated = agentService.updateAgent(created.id, { mcps: [] })
      expect(updated?.mcps).toEqual([])

      const reloaded = agentService.getAgent(created.id)
      expect(reloaded?.mcps).toEqual([])
    })
  })

  describe('knowledgeBaseIds round-trip', () => {
    it('reports a missing create binding as KnowledgeBase and leaves no agent row', async () => {
      const error = captureError(() =>
        createAgentForTest({
          type: 'claude-code',
          name: 'Missing KB Create',
          model: TEST_MODEL_ID,
          knowledgeBaseIds: ['missing-kb']
        })
      )

      expect(error).toMatchObject({
        code: ErrorCode.NOT_FOUND,
        details: { resource: 'KnowledgeBase', id: 'missing-kb' }
      })
      const rows = await dbh.db.select().from(agentTable).where(eq(agentTable.name, 'Missing KB Create'))
      expect(rows).toHaveLength(0)
    })

    it('rechecks knowledge-base bindings inside the create transaction', async () => {
      await insertKnowledgeBase('kb_create_race')
      ;(application.get('DbService').withWriteTx as Mock).mockImplementationOnce((fn) => {
        dbh.db.delete(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, 'kb_create_race')).run()
        return dbh.db.transaction(fn as never)
      })

      const error = captureError(() =>
        createAgentForTest({
          type: 'claude-code',
          name: 'KB Create Race',
          model: TEST_MODEL_ID,
          knowledgeBaseIds: ['kb_create_race']
        })
      )

      expect(error).toMatchObject({
        code: ErrorCode.NOT_FOUND,
        details: { resource: 'KnowledgeBase', id: 'kb_create_race' }
      })
      const rows = await dbh.db.select().from(agentTable).where(eq(agentTable.name, 'KB Create Race'))
      expect(rows).toHaveLength(0)
    })

    it('persists knowledgeBaseIds on create through the service', async () => {
      await insertKnowledgeBase('kb_a')
      await insertKnowledgeBase('kb_b')

      const created = createAgentForTest({
        type: 'claude-code',
        name: 'KB Create',
        model: TEST_MODEL_ID,
        knowledgeBaseIds: ['kb_a', 'kb_b']
      })
      expect([...(created.knowledgeBaseIds ?? [])].sort()).toEqual(['kb_a', 'kb_b'])

      const reloaded = agentService.getAgent(created.id)
      expect([...(reloaded?.knowledgeBaseIds ?? [])].sort()).toEqual(['kb_a', 'kb_b'])
    })

    it('replaces knowledgeBaseIds when update provides a new array', async () => {
      await insertKnowledgeBase('kb_a')
      await insertKnowledgeBase('kb_b')
      await insertKnowledgeBase('kb_c')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'KB Replace',
        model: TEST_MODEL_ID,
        knowledgeBaseIds: ['kb_a', 'kb_b']
      })

      const updated = agentService.updateAgent(created.id, { knowledgeBaseIds: ['kb_c'] })
      expect(updated?.knowledgeBaseIds).toEqual(['kb_c'])

      const reloaded = agentService.getAgent(created.id)
      expect(reloaded?.knowledgeBaseIds).toEqual(['kb_c'])
    })

    it('reports a missing update binding as KnowledgeBase and preserves the existing binding', async () => {
      await insertKnowledgeBase('kb_a')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'Missing KB Update',
        model: TEST_MODEL_ID,
        knowledgeBaseIds: ['kb_a']
      })

      const error = captureError(() => agentService.updateAgent(created.id, { knowledgeBaseIds: ['missing-kb'] }))

      expect(error).toMatchObject({
        code: ErrorCode.NOT_FOUND,
        details: { resource: 'KnowledgeBase', id: 'missing-kb' }
      })
      expect(agentService.getAgent(created.id)?.knowledgeBaseIds).toEqual(['kb_a'])
    })

    it('rechecks knowledge-base bindings inside the update transaction', async () => {
      await insertKnowledgeBase('kb_a')
      await insertKnowledgeBase('kb_b')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'KB Update Race',
        model: TEST_MODEL_ID,
        knowledgeBaseIds: ['kb_a']
      })
      ;(application.get('DbService').withWriteTx as Mock).mockImplementationOnce((fn) => {
        dbh.db.delete(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, 'kb_b')).run()
        return dbh.db.transaction(fn as never)
      })

      const error = captureError(() => agentService.updateAgent(created.id, { knowledgeBaseIds: ['kb_b'] }))

      expect(error).toMatchObject({
        code: ErrorCode.NOT_FOUND,
        details: { resource: 'KnowledgeBase', id: 'kb_b' }
      })
      expect(agentService.getAgent(created.id)?.knowledgeBaseIds).toEqual(['kb_a'])
    })

    // Load-bearing: the `if (newKnowledgeBaseIds !== undefined)` guard in updateAgent —
    // an unconditional delete would wipe an agent's knowledge bindings on any unrelated
    // update (e.g. a rename).
    it('preserves existing knowledgeBaseIds when update omits the field', async () => {
      await insertKnowledgeBase('kb_a')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'KB Preserve',
        model: TEST_MODEL_ID,
        knowledgeBaseIds: ['kb_a']
      })

      const updated = agentService.updateAgent(created.id, { name: 'Renamed' })
      expect(updated?.name).toBe('Renamed')
      expect(updated?.knowledgeBaseIds).toEqual(['kb_a'])

      const reloaded = agentService.getAgent(created.id)
      expect(reloaded?.knowledgeBaseIds).toEqual(['kb_a'])
    })

    it('clears knowledgeBaseIds when update passes an empty array', async () => {
      await insertKnowledgeBase('kb_a')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'KB Clear',
        model: TEST_MODEL_ID,
        knowledgeBaseIds: ['kb_a']
      })

      const updated = agentService.updateAgent(created.id, { knowledgeBaseIds: [] })
      expect(updated?.knowledgeBaseIds).toEqual([])

      const reloaded = agentService.getAgent(created.id)
      expect(reloaded?.knowledgeBaseIds).toEqual([])
    })

    // FK ON DELETE CASCADE: deleting a knowledge base must drop the agent's binding so a
    // stale id can never scope kb_search to a base that no longer exists.
    it('drops the binding when the bound knowledge base is deleted', async () => {
      await insertKnowledgeBase('kb_a')
      await insertKnowledgeBase('kb_b')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'KB Cascade',
        model: TEST_MODEL_ID,
        knowledgeBaseIds: ['kb_a', 'kb_b']
      })

      await dbh.db.delete(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, 'kb_a'))

      const reloaded = agentService.getAgent(created.id)
      expect(reloaded?.knowledgeBaseIds).toEqual(['kb_b'])
      const junctionRows = await dbh.db
        .select()
        .from(agentKnowledgeBaseTable)
        .where(eq(agentKnowledgeBaseTable.agentId, created.id))
      expect(junctionRows.map((r) => r.knowledgeBaseId)).toEqual(['kb_b'])
    })
  })

  describe('skill enablement round-trip', () => {
    it('enables the provided global skills for the new agent on create', async () => {
      await insertGlobalSkill('skill_a')
      await insertGlobalSkill('skill_b')

      const created = createAgentForTest({
        type: 'claude-code',
        name: 'Skill Create',
        model: TEST_MODEL_ID,
        skillIds: ['skill_a', 'skill_b', 'skill_a'] // duplicate is deduped
      })

      const rows = await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.agentId, created.id))
      expect(rows.map((r) => r.skillId).sort()).toEqual(['skill_a', 'skill_b'])
      expect(rows.every((r) => r.isEnabled)).toBe(true)
    })

    it('writes no skill rows when skillIds is omitted or empty', async () => {
      const omitted = createAgentForTest({ type: 'claude-code', name: 'No Skills', model: TEST_MODEL_ID })
      const empty = createAgentForTest({
        type: 'claude-code',
        name: 'Empty Skills',
        model: TEST_MODEL_ID,
        skillIds: []
      })

      for (const id of [omitted.id, empty.id]) {
        const rows = await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.agentId, id))
        expect(rows).toHaveLength(0)
      }
    })

    it('rejects with NOT_FOUND and persists no agent when a skillId does not exist', async () => {
      const error = captureError(() =>
        createAgentForTest({
          type: 'claude-code',
          name: 'Bad Skill',
          model: TEST_MODEL_ID,
          skillIds: ['does_not_exist']
        })
      )
      expect(error).toMatchObject({ code: ErrorCode.NOT_FOUND })

      const agents = await dbh.db.select().from(agentTable).where(eq(agentTable.name, 'Bad Skill'))
      expect(agents).toHaveLength(0)
    })

    it('reports a stale selected skill if the FK races after pre-validation', async () => {
      await insertGlobalSkill('skill_race')
      const originalGetById = agentGlobalSkillService.getById.bind(agentGlobalSkillService)
      const getByIdSpy = vi.spyOn(agentGlobalSkillService, 'getById').mockImplementationOnce((skillId) => {
        const skill = originalGetById(skillId)
        dbh.db.delete(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.id, skillId)).run()
        return skill
      })

      try {
        const error = captureError(() =>
          createAgentForTest({
            type: 'claude-code',
            name: 'Raced Skill',
            model: TEST_MODEL_ID,
            skillIds: ['skill_race']
          })
        )
        expect(error).toMatchObject({
          code: ErrorCode.INVALID_OPERATION,
          message: expect.stringContaining('selected skill no longer exists')
        })
      } finally {
        getByIdSpy.mockRestore()
      }

      const agents = await dbh.db.select().from(agentTable).where(eq(agentTable.name, 'Raced Skill'))
      expect(agents).toHaveLength(0)
    })

    it('leaves skill rows unchanged when update omits skillUpdates', async () => {
      await insertGlobalSkill('skill_a')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'Skill Preserve',
        model: TEST_MODEL_ID,
        skillIds: ['skill_a']
      })

      agentService.updateAgent(created.id, { name: 'Renamed Skill Preserve' })

      const rows = await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.agentId, created.id))
      expect(rows.map((r) => r.skillId)).toEqual(['skill_a'])
      expect(rows.every((r) => r.isEnabled)).toBe(true)
    })

    it('applies skillUpdates without replacing omitted skill rows', async () => {
      await insertGlobalSkill('skill_a')
      await insertGlobalSkill('skill_b')
      await insertGlobalSkill('skill_c')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'Skill Replace',
        model: TEST_MODEL_ID,
        skillIds: ['skill_a', 'skill_b']
      })

      agentService.updateAgent(created.id, {
        skillUpdates: [
          { skillId: 'skill_a', isEnabled: false },
          { skillId: 'skill_c', isEnabled: true }
        ]
      })

      const rows = await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.agentId, created.id))
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ skillId: 'skill_a', isEnabled: false }),
          expect.objectContaining({ skillId: 'skill_b', isEnabled: true }),
          expect.objectContaining({ skillId: 'skill_c', isEnabled: true })
        ])
      )
      expect(rows).toHaveLength(3)
    })

    it('writes an explicit disabled row when a builtin skill is disabled', async () => {
      await insertGlobalSkill('skill_builtin', undefined, 'builtin')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'Builtin Disable',
        model: TEST_MODEL_ID
      })

      agentService.updateAgent(created.id, {
        skillUpdates: [{ skillId: 'skill_builtin', isEnabled: false }]
      })

      const rows = await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.agentId, created.id))
      expect(rows).toEqual([expect.objectContaining({ skillId: 'skill_builtin', isEnabled: false })])
    })

    it('preserves disabled builtin rows when applying other skill updates', async () => {
      await insertGlobalSkill('skill_builtin', undefined, 'builtin')
      await insertGlobalSkill('skill_regular')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'Builtin Preserve',
        model: TEST_MODEL_ID
      })
      await dbh.db.insert(agentSkillTable).values({ agentId: created.id, skillId: 'skill_builtin', isEnabled: false })

      agentService.updateAgent(created.id, {
        skillUpdates: [{ skillId: 'skill_regular', isEnabled: true }]
      })

      const rows = await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.agentId, created.id))
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ skillId: 'skill_builtin', isEnabled: false }),
          expect.objectContaining({ skillId: 'skill_regular', isEnabled: true })
        ])
      )
      expect(rows).toHaveLength(2)
    })

    it('rejects update skillUpdates when a selected skill does not exist', async () => {
      await insertGlobalSkill('skill_a')
      const created = createAgentForTest({
        type: 'claude-code',
        name: 'Skill Bad Update',
        model: TEST_MODEL_ID,
        skillIds: ['skill_a']
      })

      const error = captureError(() =>
        agentService.updateAgent(created.id, { skillUpdates: [{ skillId: 'missing_skill', isEnabled: true }] })
      )
      expect(error).toMatchObject({ code: ErrorCode.NOT_FOUND })

      const rows = await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.agentId, created.id))
      expect(rows.map((r) => r.skillId)).toEqual(['skill_a'])
    })
  })

  describe('deleteAgent', () => {
    it('hard-deletes an agent and removes the row', async () => {
      const { id } = await insertAgent({ id: 'agent_regular_test_001' })
      agentService.deleteAgent(id)
      notifyDataApiDataChangeMock.mockClear()

      const result = agentService.deleteAgent(id, { permanent: true })

      expect(result.deleted).toBe(true)
      expect(result.deletedSessionIds).toBeUndefined()
      const rows = await dbh.db.select().from(agentTable)
      expect(rows.find((r) => r.id === id)).toBeUndefined()
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/agents', kind: 'membership', entityIds: [id] },
        { endpoint: '/agents/:agentId', entityIds: [id] }
      ])
    })

    it('returns retention purge impact and publishes detached child projections post-commit', async () => {
      const purgedAgent = await insertAgent({ id: 'agent-retention-impact', deletedAt: 1 })
      const retainedAgent = await insertAgent({ id: 'agent-retention-retained', deletedAt: 2_000 })
      await dbh.db.insert(agentWorkspaceTable).values({
        id: 'workspace-retention-impact',
        name: 'Workspace',
        path: '/tmp/agent-retention-impact',
        orderKey: 'a0'
      })
      await dbh.db.insert(agentSessionTable).values([
        {
          id: 'session-retention-impact',
          agentId: purgedAgent.id,
          name: '',
          workspaceId: 'workspace-retention-impact',
          orderKey: 'a0'
        },
        {
          id: 'session-retention-retained',
          agentId: retainedAgent.id,
          name: '',
          workspaceId: 'workspace-retention-impact',
          orderKey: 'a1'
        }
      ])
      await dbh.db.insert(agentChannelTable).values([
        {
          id: 'channel-retention-impact',
          type: 'telegram',
          name: 'Impact',
          agentId: purgedAgent.id,
          workspace: { type: 'system' },
          config: {}
        },
        {
          id: 'channel-retention-retained',
          type: 'telegram',
          name: 'Retained',
          agentId: retainedAgent.id,
          workspace: { type: 'system' },
          config: {}
        }
      ])
      notifyDataApiDataChangeMock.mockClear()

      const impact = dbh.db.transaction((tx) => agentService.purgeExpiredTx(tx, 1_000, 10))

      expect(impact).toEqual({
        purgedIds: [purgedAgent.id],
        affectedSessionIds: ['session-retention-impact'],
        affectedChannelIds: ['channel-retention-impact']
      })
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
      expect(
        dbh.db
          .select({ id: agentSessionTable.id, agentId: agentSessionTable.agentId })
          .from(agentSessionTable)
          .orderBy(agentSessionTable.id)
          .all()
      ).toEqual([
        { id: 'session-retention-impact', agentId: null },
        { id: 'session-retention-retained', agentId: retainedAgent.id }
      ])
      expect(
        dbh.db
          .select({ id: agentChannelTable.id, agentId: agentChannelTable.agentId })
          .from(agentChannelTable)
          .orderBy(agentChannelTable.id)
          .all()
      ).toEqual([
        { id: 'channel-retention-impact', agentId: null },
        { id: 'channel-retention-retained', agentId: retainedAgent.id }
      ])

      agentService.notifyPurged(impact)

      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/agent-sessions', kind: 'projection', entityIds: ['session-retention-impact'] },
        {
          endpoint: '/agent-sessions',
          kind: 'order',
          dimension: 'lastActivityAt',
          entityIds: ['session-retention-impact']
        },
        { endpoint: '/agent-sessions/:sessionId', entityIds: ['session-retention-impact'] },
        { endpoint: '/agent-sessions/latest' }
      ])
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/agent-channels', kind: 'projection', entityIds: ['channel-retention-impact'] },
        { endpoint: '/agent-channels/:channelId', entityIds: ['channel-retention-impact'] }
      ])
    })

    it('keeps active sessions attached when moving only the agent to the Recycle Bin', async () => {
      const { id } = await insertAgent({ id: 'agent_standalone_trash_001' })
      await dbh.db.insert(agentWorkspaceTable).values({
        id: 'workspace-standalone-trash',
        name: 'Workspace',
        path: '/tmp/agent-standalone-trash',
        orderKey: 'a0'
      })
      await dbh.db.insert(agentSessionTable).values({
        id: 'session-standalone-trash',
        agentId: id,
        name: '',
        workspaceId: 'workspace-standalone-trash',
        orderKey: 'a0'
      })

      const result = agentService.deleteAgent(id)

      expect(result).toEqual({ deleted: true })
      const [session] = await dbh.db
        .select({ agentId: agentSessionTable.agentId, deletedAt: agentSessionTable.deletedAt })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.id, 'session-standalone-trash'))
      expect(session).toEqual({ agentId: id, deletedAt: null })
    })

    it('trashes only active sessions and restores them with the agent', async () => {
      const { id } = await insertAgent({ id: 'agent_trash_restore_001' })
      await dbh.db.insert(agentWorkspaceTable).values([
        { id: 'workspace-trash-1', name: 'W1', path: '/tmp/agent-trash-1', orderKey: 'a0' },
        { id: 'workspace-trash-2', name: 'W2', path: '/tmp/agent-trash-2', orderKey: 'a1' }
      ])
      await dbh.db.insert(agentSessionTable).values([
        { id: 'session-with-agent', agentId: id, name: '', workspaceId: 'workspace-trash-1', orderKey: 'a0' },
        { id: 'session-trashed-earlier', agentId: id, name: '', workspaceId: 'workspace-trash-2', orderKey: 'a1' }
      ])
      await dbh.db
        .update(agentSessionTable)
        .set({ deletedAt: 100 })
        .where(eq(agentSessionTable.id, 'session-trashed-earlier'))
      notifyDataApiDataChangeMock.mockClear()

      const result = agentService.deleteAgent(id, { deleteSessions: true })

      expect(result).toEqual({ deleted: true, deletedSessionIds: ['session-with-agent'] })
      const trashedSessions = await dbh.db
        .select({ id: agentSessionTable.id, deletedAt: agentSessionTable.deletedAt })
        .from(agentSessionTable)
      expect(trashedSessions.find((session) => session.id === 'session-with-agent')?.deletedAt).toEqual(
        expect.any(Number)
      )
      expect(trashedSessions.find((session) => session.id === 'session-trashed-earlier')?.deletedAt).toBe(100)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/agents', kind: 'membership', entityIds: [id] },
        { endpoint: '/agents/:agentId', entityIds: [id] }
      ])
      expect(await dbh.db.select().from(agentTable).where(eq(agentTable.id, id))).toHaveLength(1)

      notifyDataApiDataChangeMock.mockClear()
      agentService.restoreAgent(id)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/agents', kind: 'membership', entityIds: [id] },
        { endpoint: '/agents/:agentId', entityIds: [id] }
      ])

      const sessions = await dbh.db
        .select({ id: agentSessionTable.id, deletedAt: agentSessionTable.deletedAt })
        .from(agentSessionTable)
      expect(sessions.find((s) => s.id === 'session-with-agent')?.deletedAt).toBeNull()
      // Trashed on its own before the agent — restoring the agent must not revive it.
      expect(sessions.find((s) => s.id === 'session-trashed-earlier')?.deletedAt).toBe(100)
    })

    it('does not reclaim a related session that was independently restored and reassigned', async () => {
      const { id } = await insertAgent({ id: 'agent-former-owner-001' })
      const nextOwner = await insertAgent({ id: 'agent-next-owner-001' })
      await dbh.db.insert(agentWorkspaceTable).values({
        id: 'workspace-independent-reassign',
        name: 'Workspace',
        path: '/tmp/agent-independent-reassign',
        orderKey: 'a0'
      })
      await dbh.db.insert(agentSessionTable).values({
        id: 'session-independent-reassign',
        agentId: id,
        name: '',
        workspaceId: 'workspace-independent-reassign',
        orderKey: 'a0'
      })

      agentService.deleteAgent(id, { deleteSessions: true })
      agentSessionService.restore('session-independent-reassign')
      agentSessionService.update('session-independent-reassign', { agentId: nextOwner.id })
      agentService.restoreAgent(id)

      const [session] = await dbh.db
        .select({ agentId: agentSessionTable.agentId, deletedAt: agentSessionTable.deletedAt })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.id, 'session-independent-reassign'))
      expect(session).toEqual({ agentId: nextOwner.id, deletedAt: null })
    })

    it('purges agent pins on delete (pin table has no FK)', async () => {
      const { id } = await insertAgent({ id: 'agent_with_pin_001' })
      const otherAgent = await insertAgent({ id: 'agent_other_002' })
      pinService.pin({ entityType: 'agent', entityId: id })
      const otherPin = pinService.pin({ entityType: 'agent', entityId: otherAgent.id })
      notifyDataApiDataChangeMock.mockClear()

      agentService.deleteAgent(id)

      const remaining = pinService.listByEntityType('agent')
      expect(remaining.map((p) => p.entityId)).toEqual([otherPin.entityId])
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([{ endpoint: '/pins', kind: 'membership' }])
    })

    it('purges prompt bindings on permanent delete without deleting the global prompt', async () => {
      const { id } = await insertAgent({ id: 'agent_with_prompt_001' })
      const promptId = '550e8400-e29b-41d4-a716-446655440021'
      await dbh.db
        .insert(promptTable)
        .values({ id: promptId, title: 'Bound', content: 'Body', visibility: 'restricted', orderKey: 'a0' })
      await dbh.db.insert(promptBindingTable).values({ promptId, targetType: 'agent', targetId: id, orderKey: 'a0' })

      agentService.deleteAgent(id)
      agentService.deleteAgent(id, { permanent: true })

      expect(await dbh.db.select().from(promptBindingTable)).toHaveLength(0)
      expect(await dbh.db.select().from(promptTable)).toHaveLength(1)
    })

    it('keeps prompt bindings when moving to the Recycle Bin, so restore returns the agent fully bound', async () => {
      const { id } = await insertAgent({ id: 'agent_with_prompt_002' })
      const promptId = '550e8400-e29b-41d4-a716-446655440022'
      await dbh.db
        .insert(promptTable)
        .values({ id: promptId, title: 'Bound', content: 'Body', visibility: 'restricted', orderKey: 'a0' })
      await dbh.db.insert(promptBindingTable).values({ promptId, targetType: 'agent', targetId: id, orderKey: 'a0' })

      agentService.deleteAgent(id)

      // Unlike pins, bindings survive Delete — only a purge drops them.
      expect(await dbh.db.select().from(promptBindingTable)).toHaveLength(1)

      agentService.restoreAgent(id)
      expect(await dbh.db.select().from(promptBindingTable)).toHaveLength(1)
    })

    it('cascade-removes knowledge-base bindings when deleting an agent', async () => {
      await insertKnowledgeBase('kb_agent_delete')
      const { id } = await insertAgent({ id: 'agent_with_kb_001', knowledgeBaseIds: ['kb_agent_delete'] })

      agentService.deleteAgent(id)
      agentService.deleteAgent(id, { permanent: true })

      const rows = await dbh.db.select().from(agentKnowledgeBaseTable).where(eq(agentKnowledgeBaseTable.agentId, id))
      expect(rows).toHaveLength(0)
    })

    it('permanently deletes only the agent and ignores deleteSessions', async () => {
      const { id } = await insertAgent({ id: 'agent_with_sessions_001' })
      const otherAgent = await insertAgent({ id: 'agent_with_sessions_002' })
      await dbh.db.insert(agentWorkspaceTable).values([
        { id: 'workspace-agent-delete-1', name: 'Workspace 1', path: '/tmp/agent-delete-1', orderKey: 'a0' },
        { id: 'workspace-agent-delete-2', name: 'Workspace 2', path: '/tmp/agent-delete-2', orderKey: 'a1' }
      ])
      await dbh.db.insert(agentSessionTable).values([
        {
          id: 'session-delete-with-agent',
          agentId: id,
          name: '',
          workspaceId: 'workspace-agent-delete-1',
          orderKey: 'a0'
        },
        {
          id: 'session-trashed-with-agent',
          agentId: id,
          name: '',
          workspaceId: 'workspace-agent-delete-1',
          orderKey: 'a1',
          deletedAt: 222
        },
        {
          id: 'session-keep-with-other-agent',
          agentId: otherAgent.id,
          name: '',
          workspaceId: 'workspace-agent-delete-2',
          orderKey: 'a2'
        }
      ])
      agentService.deleteAgent(id)
      notifyDataApiDataChangeMock.mockClear()

      const result = agentService.deleteAgent(id, { deleteSessions: true, permanent: true })

      expect(result.deleted).toBe(true)
      expect(result.deletedSessionIds).toBeUndefined()
      const agentRows = await dbh.db.select().from(agentTable).where(eq(agentTable.id, id))
      expect(agentRows).toHaveLength(0)
      const sessionRows = await dbh.db
        .select({
          id: agentSessionTable.id,
          agentId: agentSessionTable.agentId,
          deletedAt: agentSessionTable.deletedAt
        })
        .from(agentSessionTable)
      expect(sessionRows).toEqual(
        expect.arrayContaining([
          { id: 'session-delete-with-agent', agentId: null, deletedAt: null },
          { id: 'session-trashed-with-agent', agentId: null, deletedAt: 222 },
          { id: 'session-keep-with-other-agent', agentId: otherAgent.id, deletedAt: null }
        ])
      )
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        {
          endpoint: '/agent-sessions',
          kind: 'projection',
          entityIds: ['session-delete-with-agent', 'session-trashed-with-agent']
        },
        {
          endpoint: '/agent-sessions',
          kind: 'order',
          dimension: 'lastActivityAt',
          entityIds: ['session-delete-with-agent', 'session-trashed-with-agent']
        },
        {
          endpoint: '/agent-sessions/:sessionId',
          entityIds: ['session-delete-with-agent', 'session-trashed-with-agent']
        },
        { endpoint: '/agent-sessions/latest' }
      ])
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([{ endpoint: '/pins', kind: 'membership' }])
    })

    it('clears a task binding before permanent agent deletion detaches its session', async () => {
      const { id } = await insertAgent({ id: 'agent_default_detach_001' })
      const task = jobScheduleService.create({
        type: 'agent.task',
        name: 'default-detach-task',
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: { agentId: id, prompt: 'test', timeoutMinutes: 0, workspace: { type: 'system' } },
        catchUpPolicy: { kind: 'skip-missed' },
        metadata: { reuse: { enabled: true, revision: 0 } }
      })
      await dbh.db.insert(agentWorkspaceTable).values({
        id: 'workspace-default-detach',
        name: 'Workspace',
        path: '/tmp/default-detach',
        orderKey: 'a0'
      })
      await dbh.db.insert(agentSessionTable).values({
        id: 'session-default-detach',
        agentId: id,
        name: '',
        workspaceId: 'workspace-default-detach',
        orderKey: 'a0'
      })
      dbh.db.transaction((tx) => agentTaskConversationService.bindTx(tx, task.id, 'session-default-detach'))
      agentService.deleteAgent(id)
      notifyDataApiDataChangeMock.mockClear()

      expect(agentService.deleteAgent(id, { permanent: true })).toMatchObject({ deleted: true })

      const [session] = await dbh.db
        .select({ agentId: agentSessionTable.agentId })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.id, 'session-default-detach'))
      expect(session).toEqual({ agentId: null })
      expect(
        dbh.db
          .select({ isBound: agentTaskConversationTable.isBound })
          .from(agentTaskConversationTable)
          .where(eq(agentTaskConversationTable.sessionId, 'session-default-detach'))
          .all()
          .some((link) => link.isBound)
      ).toBe(false)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/agent-sessions', kind: 'projection', entityIds: ['session-default-detach'] },
        {
          endpoint: '/agent-sessions',
          kind: 'order',
          dimension: 'lastActivityAt',
          entityIds: ['session-default-detach']
        },
        { endpoint: '/agent-sessions/:sessionId', entityIds: ['session-default-detach'] },
        { endpoint: '/agent-sessions/latest' }
      ])
    })

    it('rolls back the soft-cascade parent and child updates when agent pin cleanup fails', async () => {
      const { id } = await insertAgent({ id: 'agent_delete_rollback_001' })
      await dbh.db
        .insert(agentWorkspaceTable)
        .values({ id: 'workspace-rollback-1', name: 'Workspace', path: '/tmp/agent-rollback-1', orderKey: 'a0' })
      await dbh.db.insert(agentSessionTable).values({
        id: 'session-rollback-1',
        agentId: id,
        name: '',
        workspaceId: 'workspace-rollback-1',
        orderKey: 'a0'
      })
      ;(application.get('DbService').withWriteTx as Mock).mockImplementationOnce((fn) =>
        dbh.db.transaction(fn as never)
      )
      const purgePinSpy = vi.spyOn(pinService, 'purgeForEntityTx').mockImplementationOnce(() => {
        throw new Error('agent pin purge failed')
      })

      try {
        expect(() => agentService.deleteAgent(id, { deleteSessions: true })).toThrow('agent pin purge failed')
      } finally {
        purgePinSpy.mockRestore()
      }

      const [agent] = await dbh.db
        .select({ deletedAt: agentTable.deletedAt })
        .from(agentTable)
        .where(eq(agentTable.id, id))
      expect(agent.deletedAt).toBeNull()
      const [session] = await dbh.db
        .select({ deletedAt: agentSessionTable.deletedAt })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.id, 'session-rollback-1'))
      expect(session.deletedAt).toBeNull()
    })

    it('rejects permanent deletion of an active agent and keeps it active', async () => {
      const { id } = await insertAgent({ id: 'agent_active_permanent_001' })

      expect(agentService.deleteAgent(id, { permanent: true })).toMatchObject({ deleted: false })

      const [row] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, id))
      expect(row).toMatchObject({ id, deletedAt: null })
    })

    it('rejects a stale permanent delete after the agent has been restored', async () => {
      const { id } = await insertAgent({ id: 'agent_restored_permanent_001' })
      agentService.deleteAgent(id)
      agentService.restoreAgent(id)

      expect(agentService.deleteAgent(id, { permanent: true })).toMatchObject({ deleted: false })

      const [row] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, id))
      expect(row).toMatchObject({ id, deletedAt: null })
    })
  })

  describe('McpServerService.delete() cascade', () => {
    it('removes a deleted MCP server and cascade-removes references from all agents', async () => {
      const mcpId = 'mcp_to_delete'
      await insertMcpServer(mcpId)
      await insertMcpServer('mcp_keep')
      await insertAgent({ id: 'agent_with_mcp_1', mcps: [mcpId, 'mcp_keep'] })
      await insertAgent({ id: 'agent_with_mcp_2', mcps: [mcpId] })
      await insertAgent({ id: 'agent_without_mcp', mcps: ['mcp_keep'] })

      const events: Array<{ agentId: string; mcps: string[] }> = []
      const disposable = agentService.onAgentUpdated((e) => {
        if (e.updates.mcps) events.push({ agentId: e.agentId, mcps: e.updates.mcps })
      })

      mcpServerService.delete(mcpId)

      // MCP server row should be deleted
      const remainingMcps = await dbh.db.select().from(mcpServerTable).where(eq(mcpServerTable.id, mcpId))
      expect(remainingMcps).toHaveLength(0)

      const agent1 = agentService.getAgent('agent_with_mcp_1')
      const agent2 = agentService.getAgent('agent_with_mcp_2')
      const agent3 = agentService.getAgent('agent_without_mcp')

      expect(agent1?.mcps).toEqual(['mcp_keep'])
      expect(agent2?.mcps).toEqual([])
      expect(agent3?.mcps).toEqual(['mcp_keep'])

      expect(events).toHaveLength(2)
      expect(events.find((e) => e.agentId === 'agent_with_mcp_1')?.mcps).toEqual(['mcp_keep'])
      expect(events.find((e) => e.agentId === 'agent_with_mcp_2')?.mcps).toEqual([])

      disposable.dispose()
    })

    it('emits no events when no agents reference the deleted MCP', async () => {
      await insertMcpServer('mcp_alone')
      await insertMcpServer('mcp_other')
      await insertAgent({ id: 'agent_no_ref', mcps: ['mcp_other'] })

      const events: Array<{ agentId: string; mcps: string[] }> = []
      const disposable = agentService.onAgentUpdated((e) => {
        if (e.updates.mcps) events.push({ agentId: e.agentId, mcps: e.updates.mcps })
      })

      mcpServerService.delete('mcp_alone')

      const agent = agentService.getAgent('agent_no_ref')
      expect(agent?.mcps).toEqual(['mcp_other'])

      expect(events).toHaveLength(0)

      disposable.dispose()
    })

    it('handles agents with empty mcps arrays gracefully', async () => {
      await insertMcpServer('mcp_standalone')
      await insertAgent({ id: 'agent_empty_mcps' })

      const events: Array<{ agentId: string; mcps: string[] }> = []
      const disposable = agentService.onAgentUpdated((e) => {
        if (e.updates.mcps) events.push({ agentId: e.agentId, mcps: e.updates.mcps })
      })

      mcpServerService.delete('mcp_standalone')

      const agent = agentService.getAgent('agent_empty_mcps')
      expect(agent?.mcps).toEqual([])

      expect(events).toHaveLength(0)

      disposable.dispose()
    })
  })

  describe('KnowledgeBaseService.delete() cascade', () => {
    it('removes bindings and emits the refreshed knowledgeBaseIds for affected agents', async () => {
      const deletedKbId = '10000000-0000-4000-8000-000000000001'
      const keptKbId = '10000000-0000-4000-8000-000000000002'
      await insertKnowledgeBase(deletedKbId)
      await insertKnowledgeBase(keptKbId)
      await insertAgent({ id: 'agent_with_kb_1', knowledgeBaseIds: [deletedKbId, keptKbId] })
      await insertAgent({ id: 'agent_with_kb_2', knowledgeBaseIds: [deletedKbId] })
      await insertAgent({ id: 'agent_without_deleted_kb', knowledgeBaseIds: [keptKbId] })

      const events: Array<{ agentId: string; knowledgeBaseIds: string[] }> = []
      const disposable = agentService.onAgentUpdated((event) => {
        if (event.updates.knowledgeBaseIds !== undefined) {
          events.push({ agentId: event.agentId, knowledgeBaseIds: event.updates.knowledgeBaseIds })
        }
      })

      knowledgeBaseService.delete(deletedKbId)

      expect(agentService.getAgent('agent_with_kb_1')?.knowledgeBaseIds).toEqual([keptKbId])
      expect(agentService.getAgent('agent_with_kb_2')?.knowledgeBaseIds).toEqual([])
      expect(agentService.getAgent('agent_without_deleted_kb')?.knowledgeBaseIds).toEqual([keptKbId])
      expect(events).toHaveLength(2)
      expect(events.find((event) => event.agentId === 'agent_with_kb_1')?.knowledgeBaseIds).toEqual([keptKbId])
      expect(events.find((event) => event.agentId === 'agent_with_kb_2')?.knowledgeBaseIds).toEqual([])

      disposable.dispose()
    })

    it('does not emit an agent update when no agent references the deleted knowledge base', async () => {
      const unreferencedKbId = '10000000-0000-4000-8000-000000000003'
      const otherKbId = '10000000-0000-4000-8000-000000000004'
      await insertKnowledgeBase(unreferencedKbId)
      await insertKnowledgeBase(otherKbId)
      await insertAgent({ id: 'agent_other_kb', knowledgeBaseIds: [otherKbId] })
      const events: string[] = []
      const disposable = agentService.onAgentUpdated((event) => events.push(event.agentId))

      knowledgeBaseService.delete(unreferencedKbId)

      expect(events).toEqual([])
      disposable.dispose()
    })

    it('keeps a committed delete successful when the post-commit agent refresh fails', async () => {
      const knowledgeBaseId = '10000000-0000-4000-8000-000000000005'
      await insertKnowledgeBase(knowledgeBaseId)
      await insertAgent({ id: 'agent_refresh_failure', knowledgeBaseIds: [knowledgeBaseId] })
      const emitSpy = vi.spyOn(agentService, 'emitAgentUpdatedForIds').mockImplementationOnce(() => {
        throw new Error('refresh failed')
      })

      try {
        expect(() => knowledgeBaseService.delete(knowledgeBaseId)).not.toThrow()

        const rows = await dbh.db.select().from(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, knowledgeBaseId))
        expect(rows).toHaveLength(0)
      } finally {
        emitSpy.mockRestore()
      }
    })
  })

  describe('listAgents', () => {
    it('filters by builtin role, matching Support only on its reserved ID', async () => {
      await insertAgent({ id: 'plain' })
      await insertAgent({ id: 'cherry', configuration: { builtin_role: 'assistant' } })
      await insertAgent({ id: 'legacy-support', configuration: { builtin_role: 'support' } })
      await insertAgent({ id: CHERRY_SUPPORT_AGENT_ID, configuration: { builtin_role: 'support' } })

      const idsFor = (builtinRole: 'assistant' | 'support') =>
        agentService.listAgents({ builtinRole }).agents.map((agent) => agent.id)
      expect(idsFor('assistant')).toEqual(['cherry'])
      expect(idsFor('support')).toEqual([CHERRY_SUPPORT_AGENT_ID])
    })

    it('respects limit and offset', async () => {
      for (let i = 0; i < 5; i++) {
        await insertAgent({ name: `Agent ${i}` })
      }

      const page1 = agentService.listAgents({ limit: 2, offset: 0 })
      const page2 = agentService.listAgents({ limit: 2, offset: 2 })

      expect(page1.agents).toHaveLength(2)
      expect(page2.agents).toHaveLength(2)
      expect(page1.total).toBe(5)
      // Pages should not overlap
      const ids1 = page1.agents.map((a) => a.id)
      const ids2 = page2.agents.map((a) => a.id)
      expect(ids1.some((id) => ids2.includes(id))).toBe(false)
    })

    it('sorts by name ascending when sortBy=name and sortOrder=asc', async () => {
      await insertAgent({ name: 'Zebra' })
      await insertAgent({ name: 'Alpha' })
      await insertAgent({ name: 'Mango' })

      const { agents } = agentService.listAgents({ sortBy: 'name', sortOrder: 'asc' })

      const names = agents.map((a) => a.name)
      expect(names).toEqual([...names].sort())
    })

    it('sorts unpinned agents by orderKey by default', async () => {
      await insertAgent({ id: 'agent_order_c', name: 'C', orderKey: 'c' })
      await insertAgent({ id: 'agent_order_a', name: 'A', orderKey: 'a' })
      await insertAgent({ id: 'agent_order_b', name: 'B', orderKey: 'b' })

      const { agents } = agentService.listAgents()

      expect(agents.map((agent) => agent.id)).toEqual(['agent_order_a', 'agent_order_b', 'agent_order_c'])
    })

    it('surfaces pinned agents ahead of unpinned agents under the default orderKey sort', async () => {
      await insertAgent({ id: 'agent_pin_a', name: 'A', orderKey: 'a' })
      await insertAgent({ id: 'agent_pin_b', name: 'B', orderKey: 'b' })
      await insertAgent({ id: 'agent_pin_c', name: 'C', orderKey: 'c' })
      pinService.pin({ entityType: 'agent', entityId: 'agent_pin_c' })
      pinService.pin({ entityType: 'agent', entityId: 'agent_pin_b' })

      const { agents } = agentService.listAgents()

      expect(agents.map((agent) => agent.id)).toEqual(['agent_pin_c', 'agent_pin_b', 'agent_pin_a'])
    })

    it('orders rows with equal updatedAt by id using the requested direction (tiebreaker)', async () => {
      await insertAgent({ id: 'agent_aaa', name: 'A', updatedAt: 5000, createdAt: 5000 })
      await insertAgent({ id: 'agent_zzz', name: 'Z', updatedAt: 5000, createdAt: 5000 })

      const { agents } = agentService.listAgents({ sortBy: 'updatedAt', sortOrder: 'desc' })

      const ids = agents.map((a) => a.id)
      expect(ids.indexOf('agent_zzz')).toBeLessThan(ids.indexOf('agent_aaa'))
    })

    it('sorts by updatedAt without pin-first ordering', async () => {
      await insertAgent({ id: 'agent_updated_old', name: 'Old', updatedAt: 100, createdAt: 100 })
      await insertAgent({ id: 'agent_updated_new', name: 'New', updatedAt: 200, createdAt: 200 })
      pinService.pin({ entityType: 'agent', entityId: 'agent_updated_old' })

      const { agents } = agentService.listAgents({ sortBy: 'updatedAt', sortOrder: 'desc' })

      expect(agents.map((agent) => agent.id).slice(0, 2)).toEqual(['agent_updated_new', 'agent_updated_old'])
    })

    it('does not expose tags in agent rows', async () => {
      const { id: taggedId } = await insertAgent({ id: 'agent_tag_test_1', name: 'tagged' })
      const { id: untaggedId } = await insertAgent({ id: 'agent_tag_test_2', name: 'untagged' })

      const { agents } = agentService.listAgents()

      const tagged = agents.find((agent) => agent.id === taggedId)
      const untagged = agents.find((agent) => agent.id === untaggedId)
      expect(tagged).toBeDefined()
      expect(untagged).toBeDefined()
      expect('tags' in (tagged as object)).toBe(false)
      expect('tags' in (untagged as object)).toBe(false)
    })

    it('embeds modelName resolved from user_model', async () => {
      await seedModelRefs()
      const deletedModelId = createUniqueModelId('anthropic', 'deleted-model')
      await dbh.db.insert(userModelTable).values({
        id: deletedModelId,
        providerId: 'anthropic',
        modelId: 'deleted-model',
        name: 'Deleted Model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: generateOrderKeyBetween(null, null)
      })

      const bound = await insertAgent({
        id: 'agent_model_test_1',
        name: 'bound',
        model: 'anthropic::claude-sonnet-4-5'
      })
      const unbound = await insertAgent({
        id: 'agent_model_test_2',
        name: 'missing',
        model: deletedModelId
      })

      // Drop the row; FK is `ON DELETE set null`, so agent.model becomes NULL.
      await dbh.db.delete(userModelTable).where(eq(userModelTable.id, deletedModelId))

      const { agents } = agentService.listAgents()
      const byId = new Map(agents.map((agent) => [agent.id, agent]))

      expect(byId.get(bound.id)?.modelName).toBe('Claude Sonnet 4.5')
      expect(byId.get(unbound.id)?.modelName).toBeNull()
    })

    it('filters by search against name OR description', async () => {
      await insertAgent({ id: 'agent_search_1', name: 'Research Bot' })
      await insertAgent({ id: 'agent_search_2', name: 'unrelated', description: 'used for research' })
      await insertAgent({ id: 'agent_search_3', name: 'noise' })

      const { agents } = agentService.listAgents({ search: 'research' })

      expect(agents.map((agent) => agent.id).sort()).toEqual(['agent_search_1', 'agent_search_2'])
    })

    it('searches the localized blank builtin description server-side and returns it for display', async () => {
      await insertAgent({
        id: 'agent_builtin_assistant',
        name: 'Cherry Assistant',
        description: '',
        configuration: { builtin_role: 'assistant' }
      })

      const { agents, total } = agentService.listAgents({ search: 'diagnose issues' })

      expect(total).toBe(1)
      expect(agents).toEqual([
        expect.objectContaining({
          id: 'agent_builtin_assistant',
          // Preserve the persistence contract: renderer display fallback must not
          // masquerade as a user-owned database description.
          description: ''
        })
      ])
    })
  })

  describe('search', () => {
    it('returns lean navigation items ordered by updatedAt', async () => {
      await insertAgent({
        id: 'agent_search_old',
        name: 'Needle Old Agent',
        description: 'old agent',
        configuration: { avatar: 'A' },
        updatedAt: 100
      })
      await insertAgent({
        id: 'agent_search_new',
        name: 'Needle New Agent',
        description: 'new agent',
        configuration: { avatar: 'B' },
        updatedAt: 200
      })
      await insertAgent({ id: 'agent_search_miss', name: 'Other', updatedAt: 300 })

      const result = agentService.search({ q: 'Needle', limit: 5 })

      expect(result).toEqual([
        {
          type: 'agent',
          id: 'agent_search_new',
          title: 'Needle New Agent',
          subtitle: 'new agent',
          emoji: 'B',
          updatedAt: '1970-01-01T00:00:00.200Z',
          target: { agentId: 'agent_search_new' }
        },
        {
          type: 'agent',
          id: 'agent_search_old',
          title: 'Needle Old Agent',
          subtitle: 'old agent',
          emoji: 'A',
          updatedAt: '1970-01-01T00:00:00.100Z',
          target: { agentId: 'agent_search_old' }
        }
      ])
      expect(result[0]).not.toHaveProperty('modelName')
    })

    it('matches and displays the localized blank builtin description in global search', async () => {
      await insertAgent({
        id: 'agent_builtin_global_search',
        name: 'Cherry Assistant',
        description: '',
        configuration: { builtin_role: 'assistant' },
        updatedAt: 100
      })

      expect(agentService.search({ q: 'collect FAQs', limit: 5 })).toEqual([
        expect.objectContaining({
          id: 'agent_builtin_global_search'
        })
      ])
    })

    it('matches and displays Cherry Support through its localized fallback description', async () => {
      await insertAgent({
        id: CHERRY_SUPPORT_AGENT_ID,
        name: 'Cherry Support',
        description: '',
        configuration: { builtin_role: 'support' },
        updatedAt: 100
      })

      expect(agentService.search({ q: 'troubleshooting', limit: 5 })).toEqual([
        expect.objectContaining({
          id: CHERRY_SUPPORT_AGENT_ID
        })
      ])
    })
  })

  describe('reorder', () => {
    async function listAgentIds() {
      const { agents } = agentService.listAgents()
      return agents.map((agent) => agent.id)
    }

    it('moves a single active agent by orderKey', async () => {
      const [firstKey, secondKey, thirdKey] = generateOrderKeySequence(3)
      await insertAgent({ id: 'agent_reorder_a', name: 'A', orderKey: firstKey })
      await insertAgent({ id: 'agent_reorder_b', name: 'B', orderKey: secondKey })
      await insertAgent({ id: 'agent_reorder_c', name: 'C', orderKey: thirdKey })

      agentService.reorder('agent_reorder_c', { before: 'agent_reorder_a' })

      expect(await listAgentIds()).toEqual(['agent_reorder_c', 'agent_reorder_a', 'agent_reorder_b'])
    })

    it('rejects a soft-deleted single target without mutating active order', async () => {
      const [firstKey, secondKey, deletedKey] = generateOrderKeySequence(3)
      await insertAgent({ id: 'agent_reorder_a', name: 'A', orderKey: firstKey })
      await insertAgent({ id: 'agent_reorder_b', name: 'B', orderKey: secondKey })
      await insertAgent({ id: 'agent_reorder_deleted', name: 'Deleted', orderKey: deletedKey, deletedAt: 123 })

      const beforeRejectedMove = await listAgentIds()
      expect(captureError(() => agentService.reorder('agent_reorder_deleted', { position: 'first' }))).toMatchObject({
        code: ErrorCode.NOT_FOUND
      })
      expect(await listAgentIds()).toEqual(beforeRejectedMove)
    })

    it('applies batch moves and rejects soft-deleted targets without mutating active order', async () => {
      const [firstKey, secondKey, thirdKey, deletedKey] = generateOrderKeySequence(4)
      await insertAgent({ id: 'agent_reorder_a', name: 'A', orderKey: firstKey })
      await insertAgent({ id: 'agent_reorder_b', name: 'B', orderKey: secondKey })
      await insertAgent({ id: 'agent_reorder_c', name: 'C', orderKey: thirdKey })
      await insertAgent({ id: 'agent_reorder_deleted', name: 'Deleted', orderKey: deletedKey, deletedAt: 123 })

      agentService.reorderBatch([
        { id: 'agent_reorder_b', anchor: { position: 'first' } },
        { id: 'agent_reorder_c', anchor: { after: 'agent_reorder_b' } }
      ])
      expect(await listAgentIds()).toEqual(['agent_reorder_b', 'agent_reorder_c', 'agent_reorder_a'])

      const beforeRejectedMove = await listAgentIds()
      expect(
        captureError(() =>
          agentService.reorderBatch([
            { id: 'agent_reorder_a', anchor: { position: 'first' } },
            { id: 'agent_reorder_deleted', anchor: { position: 'last' } }
          ])
        )
      ).toMatchObject({
        code: ErrorCode.NOT_FOUND
      })
      expect(await listAgentIds()).toEqual(beforeRejectedMove)
    })
  })
})
