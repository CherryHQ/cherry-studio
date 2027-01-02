/**
 * Tests for ModelService — field mapping, update behavior, and create merge logic.
 */

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import { and, eq, inArray, or } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { REASONING_FORMAT_PROFILES } from '@cherrystudio/provider-registry'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { pinTable } from '@data/db/schemas/pin'
import { preferenceTable } from '@data/db/schemas/preference'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { LocalModelSeeder } from '@data/db/seeding/seeders/LocalModelSeeder'
import { agentProviderService } from '@data/services/AgentProviderService'
import { assistantDataService } from '@data/services/AssistantService'
import { modelService, UPDATE_MODEL_FIELD_MAP } from '@data/services/ModelService'
import { pinService } from '@data/services/PinService'
import type * as ProviderRegistryServiceModule from '@data/services/ProviderRegistryService'
import { generateOrderKeyBetween, generateOrderKeySequence } from '@data/services/utils/orderKey'
import {
  encodeReasoningInvocation,
  resolveReasoningInvocation,
  resolveSelection
} from '@main/ai/utils/reasoningSerializers'
import { deriveThinkingOptions } from '@shared/ai/reasoning'
import { ErrorCode } from '@shared/data/api/errors'
import { MODELS_DELETE_MAX_IDS, type UpdateModelDto } from '@shared/data/api/schemas/models'
import {
  CHERRYAI_DEFAULT_MODEL_ID,
  CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
  CHERRYAI_PROVIDER_ID
} from '@shared/data/presets/cherryai'
import { LOCAL_LLM_PROVIDER_ID, localLlmUniqueModelId } from '@shared/data/presets/localLlm'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import {
  createUniqueModelId,
  CURRENCY,
  type EndpointType,
  MODALITY,
  MODEL_CAPABILITY,
  ModelSchema,
  type RuntimeReasoning
} from '@shared/data/types/model'
import { isVisionModel } from '@shared/utils/model'
import { createAiUsagePricingSnapshot } from '@shared/utils/usagePricing'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

const { resolveModelMock, actualProviderRegistryServiceRef } = vi.hoisted(() => ({
  // Default to no registry match; individual cases supply the preset contract
  // needed to verify stored overrides and resolved model behavior.
  resolveModelMock: vi.fn<
    (
      providerContext: ProviderRegistryServiceModule.ReasoningProviderContext,
      modelId: string,
      modelEndpointTypes?: EndpointType[]
    ) => any
  >(() => ({
    presetModel: null,
    registryOverride: null,
    reasoningProfile: { format: 'openai-chat', wire: { disabled: true } }
  })),
  actualProviderRegistryServiceRef: {
    current: null as typeof ProviderRegistryServiceModule.providerRegistryService | null
  }
}))

const OPENAI_CHAT_REASONING_PROFILE: ProviderRegistryServiceModule.ResolvedReasoningProfile = {
  format: 'openai-chat' as const,
  wire: {
    off: { operations: [{ target: 'reasoningEffort', value: { source: 'literal', value: 'none' } }] },
    auto: { operations: [{ target: 'reasoningEffort', value: { source: 'effort' } }] },
    effort: { operations: [{ target: 'reasoningEffort', value: { source: 'effort' } }] }
  }
}

const OLLAMA_REASONING_PROFILE: ProviderRegistryServiceModule.ResolvedReasoningProfile = {
  format: 'ollama' as const,
  wire: {
    off: { operations: [{ target: 'think', value: { source: 'literal', value: false } }] },
    auto: { operations: [{ target: 'think', value: { source: 'literal', value: true } }] },
    effort: { operations: [{ target: 'think', value: { source: 'effort' } }] }
  }
}

beforeEach(() => {
  resolveModelMock.mockReset()
  resolveModelMock.mockReturnValue({
    presetModel: null,
    registryOverride: null,
    reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
  })
})

vi.mock('@data/services/ProviderRegistryService', async (importOriginal) => {
  const actual = await importOriginal<typeof ProviderRegistryServiceModule>()
  actualProviderRegistryServiceRef.current = actual.providerRegistryService
  return {
    ...actual,
    providerRegistryService: {
      resolveModel: resolveModelMock
    }
  }
})

function providerRow(providerId: string, name: string, orderKey = generateOrderKeyBetween(null, null)) {
  return { providerId, name, orderKey }
}

type InsertUserModelRow = typeof userModelTable.$inferInsert

function modelRow(providerId: string, modelId: string, values: Partial<InsertUserModelRow> = {}): InsertUserModelRow {
  return {
    id: createUniqueModelId(providerId, modelId),
    providerId,
    modelId,
    name: modelId,
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false,
    isDeprecated: false,
    orderKey: generateOrderKeyBetween(null, null),
    ...values
  }
}

describe('user_model delta storage invariant', () => {
  const dbh = setupTestDatabase()

  it('rejects an incomplete custom row while allowing sparse preset rows', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))

    expect(() =>
      dbh.db
        .insert(userModelTable)
        .values(
          modelRow('openai', 'broken-custom', {
            name: null,
            capabilities: null,
            supportsStreaming: null
          })
        )
        .run()
    ).toThrow()

    expect(() =>
      dbh.db
        .insert(userModelTable)
        .values(
          modelRow('openai', 'sparse-preset', {
            presetModelId: 'sparse-preset',
            name: null,
            capabilities: null,
            supportsStreaming: null
          })
        )
        .run()
    ).not.toThrow()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// FIELD_MAP completeness — prevents forgetting to map new DTO fields
// ─────────────────────────────────────────────────────────────────────────────

describe('UPDATE_MODEL_FIELD_MAP completeness', () => {
  it('covers every key in UpdateModelDto', () => {
    const dtoKeys: (keyof UpdateModelDto)[] = [
      'name',
      'description',
      'group',
      'capabilities',
      'inputModalities',
      'outputModalities',
      'endpointTypes',
      'parameterSupport',
      'reasoning',
      'supportsStreaming',
      'contextWindow',
      'maxInputTokens',
      'maxOutputTokens',
      'pricing',
      'customParameters',
      'isEnabled',
      'isHidden',
      'isDeprecated',
      'notes'
    ]

    const mappedDtoKeys = UPDATE_MODEL_FIELD_MAP.map((entry) => (Array.isArray(entry) ? entry[0] : entry))

    for (const key of dtoKeys) {
      expect(mappedDtoKeys, `FIELD_MAP is missing DTO key: "${String(key)}"`).toContain(key)
    }
    for (const key of mappedDtoKeys) {
      expect(dtoKeys, `FIELD_MAP has stale key: "${String(key)}" not in UpdateModelDto`).toContain(key)
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ModelService.update — edge cases
// ─────────────────────────────────────────────────────────────────────────────

describe('ModelService.update', () => {
  const dbh = setupTestDatabase()

  async function seedExistingModel() {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(
      modelRow('openai', 'gpt-4o', {
        presetModelId: 'gpt-4o',
        name: 'GPT-4o',
        capabilities: ['function-call'],
        inputModalities: ['text'],
        outputModalities: ['text'],
        contextWindow: 128_000,
        maxOutputTokens: 4096,
        supportsStreaming: true,
        isEnabled: true,
        isHidden: false,
        isDeprecated: false
      })
    )
  }

  async function seedManagedCherryAiDefaultModel() {
    await dbh.db.insert(userProviderTable).values(providerRow(CHERRYAI_PROVIDER_ID, 'CherryAI'))
    await dbh.db.insert(userModelTable).values(
      modelRow(CHERRYAI_PROVIDER_ID, CHERRYAI_DEFAULT_MODEL_ID, {
        id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
        name: CHERRYAI_DEFAULT_MODEL_ID,
        isEnabled: true
      })
    )
  }

  it('only writes provided fields — partial update does not clear others', async () => {
    await seedExistingModel()

    modelService.update('openai', 'gpt-4o', { name: 'New Name' })

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.modelId, 'gpt-4o')))

    expect(row.name).toBe('New Name')
    expect(row.capabilities).toEqual(['function-call'])
    expect(row.contextWindow).toBe(128_000)
    expect(row.maxOutputTokens).toBe(4096)
  })

  it('exposes presetModelId in runtime model responses for sync diff ownership', async () => {
    await seedExistingModel()

    const [model] = modelService.list({ providerId: 'openai' })

    expect(model).toMatchObject({
      id: 'openai::gpt-4o',
      presetModelId: 'gpt-4o'
    })
  })

  it('records an explicitly empty input-modality update as user-owned', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(
      modelRow('openai', 'legacy-custom', {
        inputModalities: [],
        inputModalitiesExplicit: false
      })
    )

    modelService.update('openai', 'legacy-custom', { inputModalities: [] })

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.modelId, 'legacy-custom')))

    expect(row).toMatchObject({ inputModalities: [], inputModalitiesExplicit: true })
  })

  it('throws NOT_FOUND when model does not exist', async () => {
    let err: unknown
    try {
      modelService.update('openai', 'nonexistent', { name: 'x' })
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: ErrorCode.NOT_FOUND,
      status: 404
    })
  })

  it('stores a changed preset field directly in its sparse column', async () => {
    await seedExistingModel()

    modelService.update('openai', 'gpt-4o', { name: 'Updated Name' })

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.modelId, 'gpt-4o')))

    expect(row.name).toBe('Updated Name')
  })

  it('removes an override when a PATCH echoes the current registry baseline', async () => {
    await seedExistingModel()
    await dbh.db.update(userModelTable).set({ name: 'My GPT-4o' }).where(eq(userModelTable.id, 'openai::gpt-4o'))

    resolveModelMock.mockReturnValue({
      presetModel: { id: 'gpt-4o', name: 'GPT-4o' },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    modelService.update('openai', 'gpt-4o', { name: 'GPT-4o' })

    const [row] = await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, 'openai::gpt-4o'))
    expect(row.name).toBeNull()

    resolveModelMock.mockReturnValue({
      presetModel: { id: 'gpt-4o', name: 'GPT-4o (2026)' },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })
    expect(modelService.getByKey('openai', 'gpt-4o').name).toBe('GPT-4o (2026)')
  })

  it('compares same-canonical variants against the exact API model baseline', async () => {
    const apiModelId = 'deepseek-v4-flash-202605'
    await dbh.db.insert(userProviderTable).values(providerRow('tokenhub', 'TokenHub'))
    await dbh.db.insert(userModelTable).values(
      modelRow('tokenhub', apiModelId, {
        presetModelId: 'deepseek-v4-flash',
        name: 'My DeepSeek Flash'
      })
    )
    resolveModelMock.mockImplementation((_providerContext, modelId) => {
      const isDatedVariant = modelId === apiModelId
      return {
        presetModel: { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
        registryOverride: {
          providerId: 'tokenhub',
          modelId: 'deepseek-v4-flash',
          apiModelId: isDatedVariant ? apiModelId : 'deepseek-v4-flash',
          ...(isDatedVariant ? { name: 'DeepSeek-V4-Flash 原厂直供' } : {})
        },
        reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
      }
    })

    const updated = modelService.update('tokenhub', apiModelId, { name: 'DeepSeek-V4-Flash 原厂直供' })

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, createUniqueModelId('tokenhub', apiModelId)))
    expect(row.name).toBeNull()
    expect(updated.name).toBe('DeepSeek-V4-Flash 原厂直供')
  })

  it('preserves explicit zero rates across preset edits until both rates are cleared', async () => {
    await seedExistingModel()
    resolveModelMock.mockReturnValue({
      presetModel: { id: 'gpt-4o', name: 'GPT-4o' },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    for (const input of [2, null, 0]) {
      const pricing = {
        input: { perMillionTokens: input, currency: 'USD' as const },
        output: { perMillionTokens: 0, currency: 'USD' as const }
      }
      modelService.update('openai', 'gpt-4o', { pricing })
      expect(modelService.getByKey('openai', 'gpt-4o').pricing).toMatchObject(pricing)
    }

    modelService.update('openai', 'gpt-4o', {
      name: 'GPT-4o',
      pricing: {
        input: { perMillionTokens: null, currency: 'USD' },
        output: { perMillionTokens: null, currency: 'USD' }
      }
    })

    const [row] = await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, 'openai::gpt-4o'))
    expect(row.name).toBeNull()
    expect(row.pricing).toBeNull()
  })

  it('preserves CNY with unknown rates on an unpriced preset until reset to USD', async () => {
    await seedExistingModel()
    resolveModelMock.mockReturnValue({
      presetModel: { id: 'gpt-4o', name: 'GPT-4o' },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })
    const storedPricing = () => dbh.db.select().from(userModelTable).get()!.pricing
    const pricing = {
      input: { perMillionTokens: null, currency: 'CNY' },
      output: { perMillionTokens: null, currency: 'CNY' }
    } as const

    modelService.update('openai', 'gpt-4o', { pricing })
    expect(storedPricing()).toEqual(pricing)
    const expected = { pricing, hasCustomPricing: true }
    expect(modelService.getByKey('openai', 'gpt-4o')).toMatchObject(expected)
    expect(modelService.list({ providerId: 'openai' })).toMatchObject([expected])

    modelService.update('openai', 'gpt-4o', { name: 'My GPT-4o' })
    expect(storedPricing()).toEqual(pricing)

    modelService.update('openai', 'gpt-4o', {
      pricing: {
        input: { perMillionTokens: null, currency: 'USD' },
        output: { perMillionTokens: null, currency: 'USD' }
      }
    })
    expect(storedPricing()).toBeNull()
    const reset = modelService.getByKey('openai', 'gpt-4o')
    expect(reset.pricing).toBeUndefined()
    expect(reset.hasCustomPricing).toBe(false)

    const zeroPricing = {
      input: { perMillionTokens: 0, currency: 'USD' },
      output: { perMillionTokens: 0, currency: 'USD' }
    } as const
    modelService.update('openai', 'gpt-4o', { pricing: zeroPricing })
    expect(storedPricing()).toEqual(zeroPricing)
  })

  it('does not freeze registry pricing when the edit drawer adds the default currency', async () => {
    await seedExistingModel()
    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'gpt-4o',
        name: 'GPT-4o',
        pricing: {
          input: { perMillionTokens: 5 },
          output: { perMillionTokens: 15 }
        }
      },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    modelService.update('openai', 'gpt-4o', {
      name: 'My GPT-4o',
      pricing: {
        input: { perMillionTokens: 5, currency: 'USD' },
        output: { perMillionTokens: 15, currency: 'USD' }
      }
    })

    const [row] = await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, 'openai::gpt-4o'))
    expect(row.name).toBe('My GPT-4o')
    expect(row.pricing).toBeNull()
  })

  it('keeps an input-token tier as a sparse pricing delta over a flat registry baseline', async () => {
    await seedExistingModel()
    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'gpt-4o',
        name: 'GPT-4o',
        pricing: {
          input: { perMillionTokens: 5 },
          output: { perMillionTokens: 15 }
        }
      },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })
    const pricing = {
      input: { perMillionTokens: 5, currency: 'USD' as const },
      output: { perMillionTokens: 15, currency: 'USD' as const },
      inputTokenTiers: [
        {
          minInputTokens: 200_000,
          input: { perMillionTokens: 10, currency: 'USD' as const },
          output: { perMillionTokens: 30, currency: 'USD' as const }
        }
      ]
    }

    modelService.update('openai', 'gpt-4o', { pricing })

    const [row] = await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, 'openai::gpt-4o'))
    expect(row.pricing).toEqual(pricing)
  })

  it.each([false, true])('round-trips an image-only price for a model with registry match %s', async (hasPreset) => {
    await seedExistingModel()
    if (hasPreset) {
      resolveModelMock.mockReturnValue({
        presetModel: { id: 'gpt-4o', name: 'GPT-4o' },
        registryOverride: null,
        reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
      })
    }
    const pricing = {
      input: { perMillionTokens: null, currency: 'USD' as const },
      output: { perMillionTokens: null, currency: 'USD' as const },
      perImage: { price: 0.04, unit: 'image' as const }
    }
    modelService.update('openai', 'gpt-4o', { pricing })
    expect(modelService.getByKey('openai', 'gpt-4o').pricing).toEqual(pricing)
    modelService.update('openai', 'gpt-4o', { name: 'My image model' })
    expect(modelService.getByKey('openai', 'gpt-4o').pricing).toEqual(pricing)
    modelService.update('openai', 'gpt-4o', { pricing: { ...pricing, perImage: { price: 0, unit: 'image' } } })
    expect(modelService.getByKey('openai', 'gpt-4o').pricing?.perImage).toEqual({ price: 0, unit: 'image' })
  })

  it('stores model group edits in the sparse group column', async () => {
    await seedExistingModel()

    modelService.update('openai', 'gpt-4o', { group: 'My Models' })

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.modelId, 'gpt-4o')))

    expect(row.group).toBe('My Models')
  })

  it('updates status fields without changing preset delta columns', async () => {
    await seedExistingModel()

    modelService.update('openai', 'gpt-4o', { isEnabled: false })

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.modelId, 'gpt-4o')))

    expect(row.name).toBe('GPT-4o')
    expect(row.isEnabled).toBe(false)
  })

  it('updates isDeprecated without touching sparse deltas', async () => {
    await seedExistingModel()

    modelService.update('openai', 'gpt-4o', { isDeprecated: true })

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.modelId, 'gpt-4o')))

    expect(row.isDeprecated).toBe(true)
    expect(row.name).toBe('GPT-4o')
  })

  it('preserves existing sparse deltas when adding another one', async () => {
    await seedExistingModel()

    modelService.update('openai', 'gpt-4o', { name: 'Name V2' })
    modelService.update('openai', 'gpt-4o', { description: 'A description' })

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.modelId, 'gpt-4o')))

    expect(row.name).toBe('Name V2')
    expect(row.description).toBe('A description')
  })

  it('maps parameterSupport DTO key to the sparse parameters column', async () => {
    await seedExistingModel()

    const params = { temperature: { supported: true } } as any
    modelService.update('openai', 'gpt-4o', { parameterSupport: params })

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.modelId, 'gpt-4o')))

    expect(row.parameters).toEqual(params)
  })

  it('returns existing model unchanged when DTO is empty', async () => {
    await seedExistingModel()
    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'gpt-4o',
        name: 'GPT-4o',
        capabilities: ['function-call'],
        contextWindow: 128_000
      },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const result = modelService.update('openai', 'gpt-4o', {})

    expect(result.name).toBe('GPT-4o')
    expect(result.contextWindow).toBe(128_000)
  })

  it('allows an empty PATCH for the managed CherryAI default model', async () => {
    await seedManagedCherryAiDefaultModel()

    const result = modelService.update(CHERRYAI_PROVIDER_ID, CHERRYAI_DEFAULT_MODEL_ID, {})

    expect(result.id).toBe(CHERRYAI_DEFAULT_UNIQUE_MODEL_ID)
    expect(result.isEnabled).toBe(true)
  })

  it('rejects PATCHes for the managed CherryAI default model', async () => {
    await seedManagedCherryAiDefaultModel()

    let err: unknown
    try {
      modelService.update(CHERRYAI_PROVIDER_ID, CHERRYAI_DEFAULT_MODEL_ID, { isEnabled: false })
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: ErrorCode.INVALID_OPERATION,
      status: 400
    })

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, CHERRYAI_DEFAULT_UNIQUE_MODEL_ID))
    expect(row.isEnabled).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ModelService.create — merge behavior and batch semantics
// ─────────────────────────────────────────────────────────────────────────────

describe('ModelService.create', () => {
  const dbh = setupTestDatabase()

  it('merges and clears a user default without losing inferred custom controls', () => {
    dbh.db.insert(userProviderTable).values(providerRow('stepfun', 'StepFun')).run()
    const registryData = { presetModel: null, registryOverride: null, reasoningProfile: OPENAI_CHAT_REASONING_PROFILE }
    resolveModelMock.mockReturnValue(registryData)
    const [created] = modelService.create([
      {
        dto: {
          providerId: 'stepfun',
          modelId: 'step-5-preview',
          capabilities: [MODEL_CAPABILITY.REASONING],
          reasoning: { defaultEffort: 'high' }
        },
        registryData
      }
    ])
    const read = () => dbh.db.select().from(userModelTable).where(eq(userModelTable.id, created.id)).get()!
    const controls = [{ kind: 'effort', values: ['low', 'medium', 'high'] }]
    expect(read().reasoning).toMatchObject({ controls, defaultEffort: 'high' })
    expect(created.reasoning?.defaultEffort).toBe('high')
    expect(created.userDefaultReasoningEffort).toBe('high')
    const intrinsic = { ...read().reasoning!, thinkingTokenLimits: { min: 1024, max: 8192 } }
    dbh.db.update(userModelTable).set({ reasoning: intrinsic }).where(eq(userModelTable.id, created.id)).run()
    modelService.update('stepfun', 'step-5-preview', { reasoning: { defaultEffort: 'low' } })
    expect(read().reasoning).toMatchObject({ controls, defaultEffort: 'low' })
    modelService.update('stepfun', 'step-5-preview', { name: 'Renamed' })
    expect(read().reasoning?.defaultEffort).toBe('low')
    modelService.update('stepfun', 'step-5-preview', { reasoning: { defaultEffort: null } })
    expect(read().reasoning).toEqual({ ...intrinsic, defaultEffort: undefined })
    expect(read().reasoning?.selectableEfforts).toEqual(created.reasoning?.selectableEfforts)
    expect(read().reasoning).not.toHaveProperty('defaultEffort')
    expect(modelService.getByKey('stepfun', 'step-5-preview').userDefaultReasoningEffort).toBeUndefined()
  })

  it('keeps catalog controls while exposing the preset row user default', () => {
    dbh.db.insert(userProviderTable).values(providerRow('google', 'Google')).run()
    const controls = [{ kind: 'effort' as const, values: ['low' as const, 'medium' as const, 'high' as const] }]
    const registryData = {
      presetModel: {
        id: 'gemini-4-carbon',
        name: 'Carbon',
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: { controls, defaultEffort: 'medium' as const }
      },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    }
    resolveModelMock.mockReturnValue(registryData)
    const [created] = modelService.create([
      { dto: { providerId: 'google', modelId: 'gemini-4-carbon', reasoning: { defaultEffort: 'high' } }, registryData }
    ])
    expect(created.reasoning).toMatchObject({ controls, defaultEffort: 'high' })
    expect(created.userDefaultReasoningEffort).toBe('high')
    expect(
      encodeReasoningInvocation(
        resolveReasoningInvocation({
          model: created,
          selection: 'default',
          profile: REASONING_FORMAT_PROFILES.gemini.wire
        })
      )
    ).toEqual({ thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' } })
    modelService.update('google', 'gemini-4-carbon', { reasoning: { defaultEffort: null } })
    const cleared = modelService.getByKey('google', 'gemini-4-carbon')
    expect(cleared.reasoning).toMatchObject({ controls, defaultEffort: 'medium' })
    expect(cleared.userDefaultReasoningEffort).toBeUndefined()
  })

  it('persists and exposes effort for a manually added StepFun preview without a catalog match', () => {
    const registryData = {
      presetModel: null,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    }
    resolveModelMock.mockReturnValue(registryData)
    dbh.db.insert(userProviderTable).values(providerRow('stepfun', 'StepFun')).run()

    const [created] = modelService.create([
      {
        dto: { providerId: 'stepfun', modelId: 'step-5-preview', capabilities: [MODEL_CAPABILITY.REASONING] },
        registryData
      }
    ])
    const stored = dbh.db.select().from(userModelTable).where(eq(userModelTable.id, created.id)).get()!
    const controls = [{ kind: 'effort', values: ['low', 'medium', 'high'] }]
    expect(stored.presetModelId).toBeNull()
    expect(stored.reasoning?.controls).toEqual(controls)
    const listed = modelService.list({ providerId: 'stepfun' }).find((model) => model.id === created.id)
    expect(listed).toBeDefined()
    for (const model of [created, modelService.getByKey('stepfun', 'step-5-preview'), listed!]) {
      expect(model.reasoning?.controls).toEqual(controls)
      expect(model.reasoning?.selectableEfforts).toEqual(['low', 'medium', 'high'])
    }
  })

  it('persists providerReasoning controls without turning catalog defaultEffort into a user override (#24476)', () => {
    const registryData = {
      presetModel: null,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    }
    resolveModelMock.mockReturnValue(registryData)
    dbh.db.insert(userProviderTable).values(providerRow('openrouter', 'OpenRouter')).run()

    const controls: NonNullable<RuntimeReasoning['controls']> = [
      { kind: 'effort', values: ['max', 'xhigh', 'high', 'medium', 'low', 'minimal'], default: 'max' }
    ]

    const [created] = modelService.create([
      {
        dto: {
          providerId: 'openrouter',
          modelId: 'stealth/crouton-alpha',
          capabilities: [MODEL_CAPABILITY.REASONING],
          providerReasoning: { controls: [...controls] }
        },
        registryData
      }
    ])

    const stored = dbh.db.select().from(userModelTable).where(eq(userModelTable.id, created.id)).get()!
    expect(stored.presetModelId).toBeNull()
    expect(stored.reasoning?.controls).toEqual(controls)
    expect(stored.reasoning?.defaultEffort).toBeUndefined()
    expect(created.userDefaultReasoningEffort).toBeUndefined()
    expect(created.reasoning?.selectableEfforts).toEqual(['max', 'xhigh', 'high', 'medium', 'low', 'minimal'])
    expect(created.reasoning?.defaultEffort).toBe('max')
    expect(resolveSelection('default', created)).toBe('default')

    // Saving and clearing a user override round-trips without losing the stored provider controls.
    const updated = modelService.update('openrouter', 'stealth/crouton-alpha', { reasoning: { defaultEffort: 'low' } })
    expect(updated.userDefaultReasoningEffort).toBe('low')
    expect(updated.reasoning?.controls).toEqual(controls)
    expect(resolveSelection('default', updated)).toBe('low')

    const cleared = modelService.update('openrouter', 'stealth/crouton-alpha', { reasoning: { defaultEffort: null } })
    expect(cleared.userDefaultReasoningEffort).toBeUndefined()
    expect(cleared.reasoning?.controls).toEqual(controls)
    expect(cleared.reasoning?.defaultEffort).toBe('max')
    expect(resolveSelection('default', cleared)).toBe('default')
  })

  it('leaves the descriptor to the catalog when the registry authors the model', () => {
    const registryReasoning: RuntimeReasoning = {
      controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
      selectableEfforts: ['low', 'medium', 'high']
    }
    const registryData = {
      providerModel: {
        id: createUniqueModelId('openrouter', 'acme/thinker'),
        providerId: 'openrouter',
        apiModelId: 'acme/thinker',
        name: 'Acme Thinker',
        capabilities: [MODEL_CAPABILITY.REASONING],
        supportsStreaming: true,
        isEnabled: true,
        isHidden: false,
        reasoning: registryReasoning
      },
      presetModel: null,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    }
    resolveModelMock.mockReturnValue(registryData)
    dbh.db.insert(userProviderTable).values(providerRow('openrouter', 'OpenRouter')).run()

    const [created] = modelService.create([
      {
        dto: {
          providerId: 'openrouter',
          modelId: 'acme/thinker',
          providerReasoning: { controls: [{ kind: 'effort', values: ['high', 'max'] }] }
        },
        registryData
      }
    ])

    const stored = dbh.db.select().from(userModelTable).where(eq(userModelTable.id, created.id)).get()!
    expect(stored.reasoning).toBeNull()
    expect(created.reasoning?.controls).toEqual(registryReasoning.controls)
  })

  it('null DTO fields do not clobber preset during merge', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))

    const dto = {
      providerId: 'openai',
      modelId: 'gpt-4o'
      // all optional fields omitted → null in dtoToNewUserModel
    }

    const registryData = {
      presetModel: {
        id: 'gpt-4o',
        name: 'GPT-4o',
        capabilities: ['function-call'],
        inputModalities: ['text'],
        contextWindow: 128_000,
        maxOutputTokens: 4096
      } as any,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    }
    resolveModelMock.mockReturnValue(registryData)

    const [created] = modelService.create([{ dto, registryData }])

    expect(created.name).toBe('GPT-4o')
    expect(created.capabilities).toEqual(['function-call'])
    expect(created.contextWindow).toBe(128_000)

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.modelId, 'gpt-4o')))

    expect(row.name).toBeNull()
    expect(row.description).toBeNull()
    expect(row.capabilities).toBeNull()
    expect(row.inputModalities).toBeNull()
    expect(row.contextWindow).toBeNull()
    expect(row.maxOutputTokens).toBeNull()
    expect(row.supportsStreaming).toBeNull()
  })

  it('uses DTO maxInputTokens over registry values during merge', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))

    const [created] = modelService.create([
      {
        dto: {
          providerId: 'openai',
          modelId: 'gpt-4o',
          maxInputTokens: 64_000,
          maxOutputTokens: 8_192
        },
        registryData: {
          presetModel: {
            id: 'gpt-4o',
            name: 'GPT-4o',
            maxInputTokens: 128_000,
            maxOutputTokens: 4_096
          },
          registryOverride: null,
          reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
        }
      }
    ])

    expect(created.maxInputTokens).toBe(64_000)
    expect(created.maxOutputTokens).toBe(8_192)

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.modelId, 'gpt-4o')))

    expect(row.maxInputTokens).toBe(64_000)
    expect(row.maxOutputTokens).toBe(8_192)
    expect(row.name).toBeNull()
    expect(row.capabilities).toBeNull()
    expect(row.supportsStreaming).toBeNull()
  })

  it('preserves fetched contextWindow and maxOutputTokens on saved preset-backed and unmatched models', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('uncensoredlabs', 'UncensoredLabs'))

    const minimaxRegistryData = {
      presetModel: {
        id: 'minimax-m3-1-flash',
        name: 'MiniMax-M3.1-Flash',
        capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
        contextWindow: 1_000_000,
        maxOutputTokens: 524_288
      } as any,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    }
    const unmatchedRegistryData = {
      presetModel: null,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    }

    resolveModelMock.mockImplementation((_ctx, modelId) =>
      modelId === 'minimax-m3.1-flash' ? minimaxRegistryData : unmatchedRegistryData
    )

    const created = modelService.create([
      {
        dto: {
          providerId: 'uncensoredlabs',
          modelId: 'minimax-m3.1-flash',
          name: 'MiniMax M3.1 Flash',
          contextWindow: 1_048_576,
          maxOutputTokens: 512_000
        },
        registryData: minimaxRegistryData
      },
      {
        dto: {
          providerId: 'uncensoredlabs',
          modelId: 'deepseek-v4.1-flash-1017-abliterated',
          name: 'DeepSeek V4.1 Flash 1017 Abliterated',
          contextWindow: 1_048_576,
          maxOutputTokens: 131_072
        },
        registryData: unmatchedRegistryData
      }
    ])

    expect(created).toHaveLength(2)
    expect(created[0]).toMatchObject({
      apiModelId: 'minimax-m3.1-flash',
      contextWindow: 1_048_576,
      maxOutputTokens: 512_000
    })
    expect(created[1]).toMatchObject({
      apiModelId: 'deepseek-v4.1-flash-1017-abliterated',
      contextWindow: 1_048_576,
      maxOutputTokens: 131_072
    })

    const savedMinimax = modelService.getByKey('uncensoredlabs', 'minimax-m3.1-flash')
    expect(savedMinimax.contextWindow).toBe(1_048_576)
    expect(savedMinimax.maxOutputTokens).toBe(512_000)

    const savedDeepSeek = modelService.getByKey('uncensoredlabs', 'deepseek-v4.1-flash-1017-abliterated')
    expect(savedDeepSeek.contextWindow).toBe(1_048_576)
    expect(savedDeepSeek.maxOutputTokens).toBe(131_072)
  })

  it('persists live host pricing and vision capabilities for unmatched and diverged UncensoredLabs offers without freezing baseline-equal pricing', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('uncensoredlabs', 'UncensoredLabs'))

    const kimiRegistryData = {
      presetModel: {
        id: 'kimi-k3-1-pro',
        name: 'Kimi K3.1 Pro',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.IMAGE_RECOGNITION, MODEL_CAPABILITY.REASONING],
        inputModalities: [MODALITY.TEXT, MODALITY.IMAGE],
        outputModalities: [MODALITY.TEXT],
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072,
        pricing: {
          input: { perMillionTokens: 0.25, currency: CURRENCY.USD },
          output: { perMillionTokens: 2.5, currency: CURRENCY.USD },
          cacheRead: { perMillionTokens: 0.15, currency: CURRENCY.USD },
          cacheWrite: { perMillionTokens: null, currency: CURRENCY.USD }
        }
      } as any,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    }
    const minimaxRegistryData = {
      presetModel: {
        id: 'minimax-m3-1-flash',
        name: 'MiniMax M3.1 Flash',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.IMAGE_RECOGNITION, MODEL_CAPABILITY.REASONING],
        inputModalities: [MODALITY.TEXT, MODALITY.IMAGE],
        outputModalities: [MODALITY.TEXT],
        contextWindow: 1_048_576,
        maxOutputTokens: 512_000,
        pricing: {
          input: { perMillionTokens: 0.02, currency: CURRENCY.USD },
          output: { perMillionTokens: 0.08, currency: CURRENCY.USD },
          cacheRead: { perMillionTokens: 0.002, currency: CURRENCY.USD },
          cacheWrite: { perMillionTokens: null, currency: CURRENCY.USD }
        }
      } as any,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    }
    const unmatchedRegistryData = {
      presetModel: null,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    }

    resolveModelMock.mockImplementation((_ctx, modelId) => {
      if (modelId === 'kimi-k3.1-pro') return kimiRegistryData
      if (modelId === 'minimax-m3.1-flash') return minimaxRegistryData
      return unmatchedRegistryData
    })

    modelService.create([
      {
        // Baseline-equal offer pricing must not freeze a user override in SQLite.
        dto: {
          providerId: 'uncensoredlabs',
          modelId: 'kimi-k3.1-pro',
          name: 'Kimi K3.1 Pro',
          inputModalities: [MODALITY.TEXT, MODALITY.IMAGE],
          outputModalities: [MODALITY.TEXT],
          contextWindow: 1_048_576,
          maxOutputTokens: 131_072,
          pricing: {
            input: { perMillionTokens: 0.25, currency: CURRENCY.USD },
            output: { perMillionTokens: 2.5, currency: CURRENCY.USD },
            cacheRead: { perMillionTokens: 0.15, currency: CURRENCY.USD },
            cacheWrite: { perMillionTokens: null, currency: CURRENCY.USD }
          }
        },
        registryData: kimiRegistryData
      },
      {
        // Live host price update diverging from the bundled baseline must persist and reach usage snapshots.
        dto: {
          providerId: 'uncensoredlabs',
          modelId: 'minimax-m3.1-flash',
          name: 'MiniMax M3.1 Flash',
          pricing: {
            input: { perMillionTokens: 0.015, currency: CURRENCY.USD },
            output: { perMillionTokens: 0.06, currency: CURRENCY.USD },
            cacheRead: { perMillionTokens: 0.001, currency: CURRENCY.USD },
            cacheWrite: { perMillionTokens: null, currency: CURRENCY.USD }
          }
        },
        registryData: minimaxRegistryData
      },
      {
        // Future unmatched -abliterated offer keeps live vision capability, modalities, limits, and pricing.
        dto: {
          providerId: 'uncensoredlabs',
          modelId: 'future-vision-abliterated',
          name: 'Future Vision Abliterated',
          capabilities: [
            MODEL_CAPABILITY.FUNCTION_CALL,
            MODEL_CAPABILITY.IMAGE_RECOGNITION,
            MODEL_CAPABILITY.REASONING
          ],
          inputModalities: [MODALITY.TEXT, MODALITY.IMAGE],
          outputModalities: [MODALITY.TEXT],
          contextWindow: 1_048_576,
          maxOutputTokens: 131_072,
          pricing: {
            input: { perMillionTokens: 0.09, currency: CURRENCY.USD },
            output: { perMillionTokens: 0.36, currency: CURRENCY.USD },
            cacheRead: { perMillionTokens: 0.01, currency: CURRENCY.USD },
            cacheWrite: { perMillionTokens: null, currency: CURRENCY.USD }
          }
        },
        registryData: unmatchedRegistryData
      }
    ])

    const [kimiRow] = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'uncensoredlabs'), eq(userModelTable.modelId, 'kimi-k3.1-pro')))
    expect(kimiRow.pricing).toBeNull()

    const savedKimi = modelService.getByKey('uncensoredlabs', 'kimi-k3.1-pro')
    expect(savedKimi.hasCustomPricing).toBe(false)
    expect(createAiUsagePricingSnapshot(savedKimi.pricing, '2026-12-22T00:00:00.000Z')).toEqual({
      currency: 'USD',
      inputPerMillionTokens: 0.25,
      outputPerMillionTokens: 2.5,
      cacheReadPerMillionTokens: 0.15,
      capturedAt: '2026-12-22T00:00:00.000Z'
    })

    const savedMinimax = modelService.getByKey('uncensoredlabs', 'minimax-m3.1-flash')
    expect(createAiUsagePricingSnapshot(savedMinimax.pricing, '2026-12-22T00:00:00.000Z')).toEqual({
      currency: 'USD',
      inputPerMillionTokens: 0.015,
      outputPerMillionTokens: 0.06,
      cacheReadPerMillionTokens: 0.001,
      capturedAt: '2026-12-22T00:00:00.000Z'
    })

    const savedFuture = modelService.getByKey('uncensoredlabs', 'future-vision-abliterated')
    expect(savedFuture.capabilities).toEqual([
      MODEL_CAPABILITY.FUNCTION_CALL,
      MODEL_CAPABILITY.IMAGE_RECOGNITION,
      MODEL_CAPABILITY.REASONING
    ])
    expect(savedFuture.inputModalities).toEqual([MODALITY.TEXT, MODALITY.IMAGE])
    expect(savedFuture.outputModalities).toEqual([MODALITY.TEXT])
    expect(createAiUsagePricingSnapshot(savedFuture.pricing, '2026-12-22T00:00:00.000Z')).toEqual({
      currency: 'USD',
      inputPerMillionTokens: 0.09,
      outputPerMillionTokens: 0.36,
      cacheReadPerMillionTokens: 0.01,
      capturedAt: '2026-12-22T00:00:00.000Z'
    })
  })

  it('does not freeze baseline-equal fields sent by the create flow', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))

    modelService.create([
      {
        dto: {
          providerId: 'openai',
          modelId: 'gpt-4o',
          name: 'GPT-4o',
          capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
          supportsStreaming: true
        },
        registryData: {
          presetModel: {
            id: 'gpt-4o',
            name: 'GPT-4o',
            capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
          },
          registryOverride: null,
          reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
        }
      }
    ])

    const [row] = await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, 'openai::gpt-4o'))
    expect(row.name).toBeNull()
    expect(row.capabilities).toBeNull()
    expect(row.supportsStreaming).toBeNull()
  })

  it('creates a custom model when dto presetModelId has no registry match', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))

    modelService.create([
      {
        dto: {
          providerId: 'openai',
          modelId: 'custom-gpt',
          presetModelId: 'preset-from-dto',
          name: 'Custom GPT'
        }
      }
    ])

    const [row] = await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, 'openai::custom-gpt'))
    expect(row).toMatchObject({
      presetModelId: null,
      name: 'Custom GPT',
      capabilities: [],
      supportsStreaming: true
    })
  })

  it('translates duplicate model create into a 409 conflict', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o', { name: 'GPT-4o' }))

    let err: unknown
    try {
      modelService.create([
        {
          dto: {
            providerId: 'openai',
            modelId: 'gpt-4o',
            name: 'Duplicate GPT-4o'
          }
        }
      ])
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: ErrorCode.CONFLICT,
      status: 409,
      message: expect.stringContaining('openai/gpt-4o')
    })
  })

  it('rejects create for the managed CherryAI default model', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow(CHERRYAI_PROVIDER_ID, 'CherryAI'))

    let err: unknown
    try {
      modelService.create([
        {
          dto: {
            providerId: CHERRYAI_PROVIDER_ID,
            modelId: CHERRYAI_DEFAULT_MODEL_ID,
            name: 'Qwen'
          }
        }
      ])
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: ErrorCode.INVALID_OPERATION
    })

    const rows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.providerId, CHERRYAI_PROVIDER_ID))
    expect(rows).toHaveLength(0)
  })

  it('builds all rows with the same registry-aware merge semantics as create', async () => {
    const [openaiOrderKey, customOrderKey] = generateOrderKeySequence(2)
    await dbh.db
      .insert(userProviderTable)
      .values([providerRow('openai', 'OpenAI', openaiOrderKey), providerRow('custom', 'Custom', customOrderKey)])

    const batch = [
      {
        dto: {
          providerId: 'openai',
          modelId: 'gpt-4o'
        },
        registryData: {
          presetModel: {
            id: 'gpt-4o',
            name: 'GPT-4o',
            capabilities: ['function-call'],
            inputModalities: ['text'],
            contextWindow: 128_000,
            maxOutputTokens: 4096
          } as any,
          registryOverride: null,
          reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
        }
      },
      {
        dto: {
          providerId: 'custom',
          modelId: 'my-model',
          name: 'My Model',
          endpointTypes: ['openai']
        }
      }
    ]
    resolveModelMock.mockImplementation((providerContext, modelId) =>
      providerContext.id === 'openai' && modelId === 'gpt-4o'
        ? batch[0].registryData
        : {
            presetModel: null,
            registryOverride: null,
            reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
          }
    )

    const created = modelService.create(batch as any)

    expect(created).toHaveLength(2)
    expect(created[0]).toMatchObject({
      id: 'openai::gpt-4o',
      providerId: 'openai',
      apiModelId: 'gpt-4o',
      name: 'GPT-4o',
      capabilities: ['function-call'],
      contextWindow: 128_000
    })
    expect(created[1]).toMatchObject({
      id: 'custom::my-model',
      providerId: 'custom',
      apiModelId: 'my-model',
      name: 'My Model',
      endpointTypes: ['openai']
    })

    const rows = await dbh.db
      .select()
      .from(userModelTable)
      .where(
        or(
          and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.modelId, 'gpt-4o')),
          and(eq(userModelTable.providerId, 'custom'), eq(userModelTable.modelId, 'my-model'))
        )
      )

    expect(rows).toHaveLength(2)
    const openaiRow = rows.find((r) => r.providerId === 'openai')
    const customRow = rows.find((r) => r.providerId === 'custom')
    expect(openaiRow).toMatchObject({
      providerId: 'openai',
      modelId: 'gpt-4o',
      presetModelId: 'gpt-4o',
      name: null,
      capabilities: null,
      contextWindow: null,
      supportsStreaming: null
    })
    expect(customRow).toMatchObject({
      providerId: 'custom',
      modelId: 'my-model',
      presetModelId: null,
      name: 'My Model',
      endpointTypes: ['openai']
    })
  })

  it('rolls back all inserts when one item conflicts (transaction atomicity)', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o', { name: 'GPT-4o' }))

    let err: unknown
    try {
      modelService.create([
        {
          dto: {
            providerId: 'openai',
            modelId: 'gpt-new',
            name: 'New Model'
          }
        },
        {
          dto: {
            providerId: 'openai',
            modelId: 'gpt-4o',
            name: 'Duplicate GPT-4o'
          }
        }
      ])
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: ErrorCode.CONFLICT,
      status: 409
    })

    // Verify the new model was NOT inserted (transaction rolled back)
    const rows = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.modelId, 'gpt-new')))

    expect(rows).toHaveLength(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ModelService.delete — pin cleanup
// ─────────────────────────────────────────────────────────────────────────────

describe('ModelService.delete', () => {
  const dbh = setupTestDatabase()

  it('purges model pins when deleting the model row', async () => {
    const modelId = createUniqueModelId('openai', 'gpt-4o')

    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o', { id: modelId, name: 'GPT-4o' }))
    await dbh.db.insert(pinTable).values({
      entityType: 'model',
      entityId: modelId,
      orderKey: 'a0'
    })

    modelService.delete('openai', 'gpt-4o')

    const pins = await dbh.db.select().from(pinTable).where(eq(pinTable.entityId, modelId))
    expect(pins).toHaveLength(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ModelService.list — query and filter behavior
// ─────────────────────────────────────────────────────────────────────────────

describe('ModelService.list', () => {
  it('does not expose storage-only input provenance in the runtime schema', () => {
    expect(ModelSchema.shape).not.toHaveProperty('inputModalitiesExplicit')
  })

  const dbh = setupTestDatabase()

  it.each([
    ['openrouter', null, 'typesafe/jev-1.13'],
    ['renamed', 'openrouter', '~TypeSafe/JEV-Latest']
  ] as const)('projects Decisions rows on %s without changing storage', (providerId, presetProviderId, modelId) => {
    dbh.db
      .insert(userProviderTable)
      .values({ ...providerRow(providerId, providerId), presetProviderId })
      .run()
    const legacy = modelRow(providerId, modelId)
    const router = modelRow(providerId, 'typesafe/jev-router')
    const disabled = modelRow(providerId, 'custom', { isEnabled: false })
    dbh.db.insert(userModelTable).values([legacy, router, disabled]).run()
    const stored = () => dbh.db.select().from(userModelTable).all()
    const before = stored()
    const expected = { id: legacy.id, isEnabled: false, supportsChat: false }
    expect(modelService.getByKey(providerId, modelId)).toMatchObject(expected)
    expect(modelService.list({ providerId })).toContainEqual(expect.objectContaining(expected))
    expect(modelService.list({ providerId, enabled: true }).map((m) => m.id)).toEqual([router.id])
    const inactive = modelService.list({ providerId, enabled: false })
    expect(inactive.map((m) => m.id).sort()).toEqual([legacy.id, disabled.id].sort())
    expect(inactive.find((m) => m.id === disabled.id)?.supportsChat).toBeUndefined()
    expect(stored()).toEqual(before)
    expect(stored().find((row) => row.id === legacy.id)?.isEnabled).toBe(true)
  })

  async function seedMultipleModels() {
    const [openaiOrderKey, anthropicOrderKey] = generateOrderKeySequence(2)
    await dbh.db
      .insert(userProviderTable)
      .values([
        providerRow('openai', 'OpenAI', openaiOrderKey),
        providerRow('anthropic', 'Anthropic', anthropicOrderKey)
      ])
    await dbh.db.insert(userModelTable).values([
      modelRow('openai', 'gpt-4o', {
        name: 'GPT-4o',
        capabilities: ['function-call'],
        isEnabled: true,
        isDeprecated: false
      }),
      modelRow('openai', 'gpt-3.5', {
        name: 'GPT-3.5',
        capabilities: ['embedding'],
        isEnabled: false,
        isDeprecated: false
      }),
      modelRow('anthropic', 'claude-3', {
        name: 'Claude 3',
        capabilities: ['function-call', 'reasoning'],
        isEnabled: true,
        isDeprecated: false
      })
    ])
  }

  it('returns all models when no filters', async () => {
    await seedMultipleModels()

    const models = modelService.list({})

    expect(models).toHaveLength(3)
  })

  it('filters by providerId', async () => {
    await seedMultipleModels()

    const models = modelService.list({ providerId: 'openai' })

    expect(models).toHaveLength(2)
    expect(models.every((m) => m.providerId === 'openai')).toBe(true)
  })

  it('filters by enabled status', async () => {
    await seedMultipleModels()

    const enabled = modelService.list({ enabled: true })
    expect(enabled).toHaveLength(2)

    const disabled = modelService.list({ enabled: false })
    expect(disabled).toHaveLength(1)
    expect(disabled[0].apiModelId).toBe('gpt-3.5')
  })

  it('filters by capability (post-filter)', async () => {
    await seedMultipleModels()

    const models = modelService.list({ capability: 'reasoning' })

    expect(models).toHaveLength(1)
    expect(models[0].apiModelId).toBe('claude-3')
  })

  it('combines providerId and enabled filters', async () => {
    await seedMultipleModels()

    const models = modelService.list({ providerId: 'openai', enabled: true })

    expect(models).toHaveLength(1)
    expect(models[0].apiModelId).toBe('gpt-4o')
  })

  it('returns empty array when no models match', async () => {
    await seedMultipleModels()

    const models = modelService.list({ providerId: 'nonexistent' })

    expect(models).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ModelService.list — current registry baseline plus explicit user deltas
//
// Preset-backed rows resolve from the current registry on every read. Every
// non-null sparse config column is a stored delta.
// Registry-only metadata such as `imageGeneration` is attached at read time.
// ─────────────────────────────────────────────────────────────────────────────

describe('ModelService.list — registry enrichment', () => {
  const dbh = setupTestDatabase()

  const imageGenerationMeta = { modes: {} } as any

  beforeEach(() => {
    // Reset to the default no-op registry hit; tests opt in per model.
    resolveModelMock.mockReset()
    resolveModelMock.mockReturnValue({
      presetModel: null,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })
  })

  it('hydrates a sparse preset row entirely from the current registry baseline', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(
      modelRow('openai', 'gpt-4o', {
        presetModelId: 'gpt-4o',
        name: null,
        capabilities: null,
        supportsStreaming: null
      })
    )
    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'gpt-4o',
        name: 'GPT-4o (registry)',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
        contextWindow: 128_000
      },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const [model] = modelService.list({ providerId: 'openai' })

    expect(model).toMatchObject({
      name: 'GPT-4o (registry)',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
      contextWindow: 128_000,
      supportsStreaming: true
    })
  })

  it("keeps a sparse GPT-6 Astra row on a custom provider's Chat endpoint", async () => {
    await dbh.db.insert(userProviderTable).values({
      ...providerRow('custom-provider', 'Custom Provider'),
      presetProviderId: null,
      defaultChatEndpoint: 'openai-chat-completions',
      endpointConfigs: {
        'openai-chat-completions': { baseUrl: 'https://express-ent-admin.cherryin.net/v1' }
      }
    })
    await dbh.db.insert(userModelTable).values(
      modelRow('custom-provider', 'openai/gpt-6-astra', {
        presetModelId: 'gpt-6-astra',
        name: null,
        capabilities: null,
        endpointTypes: null,
        supportsStreaming: null
      })
    )
    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'gpt-6-astra',
        name: 'GPT-6 Astra',
        capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
        endpointTypes: ['openai-responses']
      },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const [model] = modelService.list({ providerId: 'custom-provider' })

    expect(model).toMatchObject({
      apiModelId: 'openai/gpt-6-astra',
      presetModelId: 'gpt-6-astra',
      capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL]
    })
    expect(model.endpointTypes).toBeUndefined()
  })

  it('hydrates same-canonical variants through their exact API model ID', async () => {
    const apiModelId = 'deepseek-v4-flash-202605'
    await dbh.db.insert(userProviderTable).values(providerRow('tokenhub', 'TokenHub'))
    await dbh.db.insert(userModelTable).values(
      modelRow('tokenhub', apiModelId, {
        presetModelId: 'deepseek-v4-flash',
        name: null,
        capabilities: null,
        supportsStreaming: null
      })
    )
    resolveModelMock.mockImplementation((_providerContext, modelId) => {
      const isDatedVariant = modelId === apiModelId
      return {
        presetModel: { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
        registryOverride: {
          providerId: 'tokenhub',
          modelId: 'deepseek-v4-flash',
          apiModelId: isDatedVariant ? apiModelId : 'deepseek-v4-flash',
          ...(isDatedVariant
            ? {
                name: 'DeepSeek-V4-Flash 原厂直供',
                limits: { contextWindow: 131_072 }
              }
            : {})
        },
        reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
      }
    })

    const [model] = modelService.list({ providerId: 'tokenhub' })

    expect(model).toMatchObject({
      apiModelId,
      presetModelId: 'deepseek-v4-flash',
      name: 'DeepSeek-V4-Flash 原厂直供',
      contextWindow: 131_072
    })
  })

  it('inherits registry fields added after row creation without updating the stored delta', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(
      modelRow('openai', 'gpt-4o', {
        presetModelId: 'gpt-4o',
        name: null,
        capabilities: null,
        supportsStreaming: null
      })
    )
    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'gpt-4o',
        name: 'GPT-4o',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
      },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const storedBeforeRegistryUpdate = dbh.db.select().from(userModelTable).get()
    const [beforeRegistryUpdate] = modelService.list({ providerId: 'openai' })

    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'gpt-4o',
        name: 'GPT-4o',
        family: 'GPT-4o',
        ownedBy: 'openai',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
      },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const [afterRegistryUpdate] = modelService.list({ providerId: 'openai' })
    const storedAfterRegistryUpdate = dbh.db.select().from(userModelTable).get()

    expect(beforeRegistryUpdate.family).toBeUndefined()
    expect(afterRegistryUpdate).toMatchObject({ family: 'GPT-4o', ownedBy: 'openai' })
    expect(storedAfterRegistryUpdate).toEqual(storedBeforeRegistryUpdate)
  })

  it('hydrates missing registry metadata when a custom model later gains a registry match', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    modelService.create([
      {
        dto: {
          providerId: 'openai',
          modelId: 'future-model',
          name: 'Future Model',
          maxOutputTokens: 4096
        }
      }
    ])
    const storedBeforeRegistryUpdate = dbh.db.select().from(userModelTable).get()
    expect(storedBeforeRegistryUpdate).toMatchObject({
      description: null,
      inputModalities: null,
      inputModalitiesExplicit: false,
      outputModalities: null
    })

    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'future-model',
        name: 'Future Model (registry)',
        description: 'Registry description',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
        inputModalities: ['text'],
        outputModalities: ['text'],
        contextWindow: 128_000,
        maxInputTokens: 120_000,
        maxOutputTokens: 16_384,
        pricing: {
          input: { perMillionTokens: 5 },
          output: { perMillionTokens: 15 }
        }
      },
      registryOverride: {
        inputModalities: ['text', 'image'],
        outputModalities: ['image'],
        endpointTypes: ['openai-responses'],
        limits: { contextWindow: 256_000, maxOutputTokens: 32_768 },
        parameterSupport: {
          temperature: { supported: false, range: { min: 0, max: 1 } },
          topP: { supported: false, range: { min: 0, max: 1 } }
        }
      },
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const [model] = modelService.list({ providerId: 'openai' })
    const storedAfterRegistryUpdate = dbh.db.select().from(userModelTable).get()

    expect(model).toMatchObject({
      presetModelId: null,
      name: 'Future Model',
      description: 'Registry description',
      capabilities: [],
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      contextWindow: 256_000,
      maxInputTokens: 120_000,
      maxOutputTokens: 4096,
      parameterSupport: expect.objectContaining({
        temperature: expect.objectContaining({ supported: false }),
        topP: expect.objectContaining({ supported: false })
      }),
      pricing: {
        input: { perMillionTokens: 5 },
        output: { perMillionTokens: 15 }
      }
    })
    expect(model.endpointTypes).toBeUndefined()
    expect(storedAfterRegistryUpdate).toEqual(storedBeforeRegistryUpdate)
  })

  it('preserves explicit custom description and modalities during registry enrichment', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    modelService.create([
      {
        dto: {
          providerId: 'openai',
          modelId: 'future-model',
          name: 'Future Model',
          description: 'Custom description',
          inputModalities: ['audio'],
          outputModalities: ['video'],
          parameterSupport: {
            temperature: { supported: true, range: { min: 0, max: 2 } },
            maxTokens: true,
            stopSequences: true,
            systemMessage: true
          }
        }
      }
    ])
    const storedBeforeRegistryUpdate = dbh.db.select().from(userModelTable).get()
    expect(storedBeforeRegistryUpdate).toMatchObject({ inputModalitiesExplicit: true })

    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'future-model',
        name: 'Future Model (registry)',
        description: 'Registry description',
        inputModalities: ['text'],
        outputModalities: ['text']
      },
      registryOverride: {
        inputModalities: ['text', 'image'],
        outputModalities: ['image'],
        parameterSupport: {
          temperature: { supported: false, range: { min: 0, max: 1 } }
        }
      },
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const [model] = modelService.list({ providerId: 'openai' })
    const storedAfterRegistryUpdate = dbh.db.select().from(userModelTable).get()

    expect(model).toMatchObject({
      presetModelId: null,
      name: 'Future Model',
      description: 'Custom description',
      inputModalities: ['audio'],
      outputModalities: ['video'],
      parameterSupport: expect.objectContaining({
        temperature: { supported: true, range: { min: 0, max: 2 } }
      })
    })
    expect(storedAfterRegistryUpdate).toEqual(storedBeforeRegistryUpdate)
  })

  it.each([MODEL_CAPABILITY.IMAGE_RECOGNITION, MODEL_CAPABILITY.AUDIO_RECOGNITION, MODEL_CAPABILITY.VIDEO_RECOGNITION])(
    'retains a migrated custom %s choice during registry enrichment without exposing provenance',
    async (capability) => {
      await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
      await dbh.db.insert(userModelTable).values(
        modelRow('openai', 'legacy-recognition', {
          capabilities: [capability],
          inputModalities: null,
          inputModalitiesExplicit: false
        })
      )
      resolveModelMock.mockReturnValue({
        presetModel: {
          id: 'legacy-recognition',
          name: 'Legacy Recognition',
          inputModalities: ['text', 'image', 'audio', 'video']
        },
        registryOverride: null,
        reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
      })
      const storedBefore = dbh.db.select().from(userModelTable).get()
      const model = modelService.getByKey('openai', 'legacy-recognition')
      expect(model?.capabilities).toContain(capability)
      expect(model?.inputModalities).toBeUndefined()
      expect(model).not.toHaveProperty('inputModalitiesExplicit')
      expect(dbh.db.select().from(userModelTable).get()).toEqual(storedBefore)

      modelService.update('openai', 'legacy-recognition', { capabilities: [capability, MODEL_CAPABILITY.REASONING] })
      const updated = modelService.getByKey('openai', 'legacy-recognition')
      expect(updated?.capabilities).toContain(capability)
      expect(updated?.inputModalities).toBeUndefined()
      expect(updated).not.toHaveProperty('inputModalitiesExplicit')
      expect(dbh.db.select().from(userModelTable).get()).toMatchObject({
        inputModalities: null,
        inputModalitiesExplicit: false
      })
    }
  )

  it('hydrates legacy implicit empty input modalities without mutating the stored row', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(
      modelRow('openai', 'legacy-model', {
        inputModalities: [],
        inputModalitiesExplicit: false
      })
    )
    const storedBeforeRegistryUpdate = dbh.db.select().from(userModelTable).get()

    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'legacy-model',
        name: 'Legacy Model',
        inputModalities: ['text', 'image']
      },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const [model] = modelService.list({ providerId: 'openai' })
    const storedAfterRegistryUpdate = dbh.db.select().from(userModelTable).get()

    expect(model.inputModalities).toEqual(['text', 'image'])
    expect(storedAfterRegistryUpdate).toEqual(storedBeforeRegistryUpdate)
  })

  it('preserves an explicitly empty custom input-modality list', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    modelService.create([
      {
        dto: {
          providerId: 'openai',
          modelId: 'explicit-empty-model',
          inputModalities: []
        }
      }
    ])
    const storedBeforeRegistryUpdate = dbh.db.select().from(userModelTable).get()
    expect(storedBeforeRegistryUpdate).toMatchObject({ inputModalities: [], inputModalitiesExplicit: true })

    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'explicit-empty-model',
        name: 'Explicit Empty Model',
        inputModalities: ['text', 'image']
      },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const [model] = modelService.list({ providerId: 'openai' })
    const storedAfterRegistryUpdate = dbh.db.select().from(userModelTable).get()

    expect(model.inputModalities).toEqual([])
    expect(storedAfterRegistryUpdate).toEqual(storedBeforeRegistryUpdate)
  })

  it('refreshes every registry-owned field while preserving row identity and status', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(
      modelRow('openai', 'gpt-4o', {
        presetModelId: 'gpt-4o',
        name: null,
        description: null,
        capabilities: null,
        inputModalities: null,
        outputModalities: null,
        endpointTypes: null,
        contextWindow: null,
        maxInputTokens: null,
        maxOutputTokens: null,
        supportsStreaming: null,
        parameters: null,
        pricing: null,
        isEnabled: false,
        isHidden: true,
        isDeprecated: true,
        notes: 'keep me'
      })
    )

    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'gpt-4o',
        name: 'GPT-4o (current)',
        description: 'Current description',
        family: 'GPT-4o',
        ownedBy: 'openai',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.IMAGE_RECOGNITION],
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        contextWindow: 128_000,
        maxInputTokens: 120_000,
        maxOutputTokens: 16_384,
        parameterSupport: {
          temperature: { supported: false },
          topP: { supported: true },
          topK: { supported: false },
          frequencyPenalty: true,
          presencePenalty: true,
          maxTokens: true,
          stopSequences: true,
          systemMessage: true
        },
        pricing: {
          input: { perMillionTokens: 5 },
          output: { perMillionTokens: 15 }
        },
        imageGeneration: imageGenerationMeta
      },
      registryOverride: {
        endpointTypes: ['openai-responses'],
        limits: { maxOutputTokens: 32_768 }
      },
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const [model] = modelService.list({ providerId: 'openai' })

    expect(model).not.toHaveProperty('inputModalitiesExplicit')
    expect(model).toMatchObject({
      id: 'openai::gpt-4o',
      providerId: 'openai',
      apiModelId: 'gpt-4o',
      presetModelId: 'gpt-4o',
      name: 'GPT-4o (current)',
      description: 'Current description',
      family: 'GPT-4o',
      ownedBy: 'openai',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.IMAGE_RECOGNITION],
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      endpointTypes: ['openai-responses'],
      contextWindow: 128_000,
      maxInputTokens: 120_000,
      maxOutputTokens: 32_768,
      supportsStreaming: true,
      parameterSupport: expect.objectContaining({ maxTokens: true }),
      pricing: {
        input: { perMillionTokens: 5, currency: undefined },
        output: { perMillionTokens: 15, currency: undefined },
        cacheRead: undefined,
        cacheWrite: undefined
      },
      imageGeneration: imageGenerationMeta,
      isEnabled: false,
      isHidden: true,
      isDeprecated: true,
      notes: 'keep me'
    })
  })

  it('applies exact stored values only for explicitly overridden fields', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(
      modelRow('openai', 'gpt-4o', {
        presetModelId: 'gpt-4o',
        name: '',
        group: '',
        capabilities: [],
        supportsStreaming: false
      })
    )
    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'gpt-4o',
        name: 'GPT-4o',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
      },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const [model] = modelService.list({ providerId: 'openai' })

    expect(model.name).toBe('')
    expect(model.group).toBe('')
    expect(model.capabilities).toEqual([])
    expect(model.supportsStreaming).toBe(false)
  })

  it('adds image-generation (and imageGeneration metadata) when the preset declares it but the user row lacks it', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('cherryin', 'CherryIn'))
    await dbh.db.insert(userModelTable).values(
      modelRow('cherryin', 'qwen-image-edit-2509', {
        presetModelId: 'qwen-image-edit-2509',
        name: 'Qwen Image Edit',
        // Provider's /models endpoint shipped it untagged.
        capabilities: null
      })
    )

    resolveModelMock.mockImplementation((providerContext, modelId) => {
      if (providerContext.id === 'cherryin' && modelId === 'qwen-image-edit-2509') {
        return {
          presetModel: {
            id: 'qwen-image-edit-2509',
            capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
            imageGeneration: imageGenerationMeta
          },
          registryOverride: null,
          reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
        }
      }
      return { presetModel: null, registryOverride: null, reasoningProfile: OPENAI_CHAT_REASONING_PROFILE }
    })

    const [model] = modelService.list({ providerId: 'cherryin' })

    expect(model.capabilities).toContain(MODEL_CAPABILITY.IMAGE_GENERATION)
    expect(model.imageGeneration).toEqual(imageGenerationMeta)
  })

  it('does not re-add image-generation when the user overrode capabilities', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('cherryin', 'CherryIn'))
    await dbh.db.insert(userModelTable).values(
      modelRow('cherryin', 'qwen-image-edit-2509', {
        presetModelId: 'qwen-image-edit-2509',
        name: 'Qwen Image Edit',
        capabilities: []
      })
    )

    resolveModelMock.mockImplementation((providerContext, modelId) => {
      if (providerContext.id === 'cherryin' && modelId === 'qwen-image-edit-2509') {
        return {
          presetModel: {
            id: 'qwen-image-edit-2509',
            capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
            imageGeneration: imageGenerationMeta
          },
          registryOverride: null,
          reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
        }
      }
      return { presetModel: null, registryOverride: null, reasoningProfile: OPENAI_CHAT_REASONING_PROFILE }
    })

    const [model] = modelService.list({ providerId: 'cherryin' })
    const imageModels = modelService.list({
      providerId: 'cherryin',
      capability: MODEL_CAPABILITY.IMAGE_GENERATION
    })

    expect(model.capabilities).toEqual([])
    expect(model.imageGeneration).toEqual(imageGenerationMeta)
    expect(imageModels).toEqual([])
  })

  it('does NOT re-add a non-image-generation preset capability the user removed', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('anthropic', 'Anthropic'))
    await dbh.db.insert(userModelTable).values(
      modelRow('anthropic', 'claude-3', {
        presetModelId: 'claude-3',
        name: 'Claude 3',
        // User explicitly dropped `reasoning`; only function-call remains.
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
      })
    )

    resolveModelMock.mockImplementation((providerContext, modelId) => {
      if (providerContext.id === 'anthropic' && modelId === 'claude-3') {
        return {
          presetModel: {
            id: 'claude-3',
            // Preset still ships reasoning + function-call; reasoning must NOT
            // be resurrected at read time.
            capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING]
          },
          registryOverride: null,
          reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
        }
      }
      return { presetModel: null, registryOverride: null, reasoningProfile: OPENAI_CHAT_REASONING_PROFILE }
    })

    const [model] = modelService.list({ providerId: 'anthropic' })

    expect(model.capabilities).toEqual([MODEL_CAPABILITY.FUNCTION_CALL])
    expect(model.capabilities).not.toContain(MODEL_CAPABILITY.REASONING)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Reasoning descriptor enrichment (#16598) — stored descriptors are frozen at
// creation; list() recomputes preset-backed rows from the current registry and
// infers descriptors for non-catalog rows, so both populations turn
// descriptor-driven without a DB migration.
// ─────────────────────────────────────────────────────────────────────────────

describe('ModelService — reasoning descriptor enrichment', () => {
  const dbh = setupTestDatabase()

  async function seedStalePresetReasoningModel(modelId: string) {
    await dbh.db.insert(userProviderTable).values(providerRow('aihubmix', 'AiHubMix'))
    await dbh.db.insert(userModelTable).values(
      modelRow('aihubmix', modelId, {
        presetModelId: modelId,
        name: modelId,
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: {
          type: 'openai-chat',
          controls: [{ kind: 'effort', values: ['low', 'medium', 'high', 'max'] }],
          supportedEfforts: ['low', 'medium', 'high', 'max']
        } as never
      })
    )

    resolveModelMock.mockReturnValue({
      presetModel: {
        id: modelId,
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: {
          controls: [{ kind: 'effort', values: ['low', 'medium', 'high', 'max', 'auto'] }],
          supportedEfforts: ['low', 'medium', 'high', 'max', 'auto']
        }
      } as any,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })
  }

  beforeEach(() => {
    resolveModelMock.mockReset()
    resolveModelMock.mockReturnValue({
      presetModel: null,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })
  })

  it('recomputes a stale preset-backed descriptor from the current registry', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('anthropic', 'Anthropic'))
    await dbh.db.insert(userModelTable).values(
      modelRow('anthropic', 'claude-opus-4-6', {
        presetModelId: 'claude-opus-4-6',
        name: 'Claude Opus 4.6',
        capabilities: [MODEL_CAPABILITY.REASONING],
        // Row created before the catalog carried a reasoning block.
        reasoning: null
      })
    )

    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'claude-opus-4-6',
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: {
          controls: [{ kind: 'effort', values: ['low', 'medium', 'high', 'max'] }],
          supportedEfforts: ['low', 'medium', 'high', 'max']
        }
      } as any,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const [model] = modelService.list({ providerId: 'anthropic' })

    expect(model.reasoning?.selectableEfforts).toEqual(['low', 'medium', 'high', 'max'])
    expect(model.reasoning?.controls).toEqual([{ kind: 'effort', values: ['low', 'medium', 'high', 'max'] }])
    expect(model.reasoning).not.toHaveProperty('type')
  })

  it('getByKey serves the same re-enriched descriptor as list (composer single-model path)', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('aihubmix', 'AiHubMix'))
    await dbh.db.insert(userModelTable).values(
      modelRow('aihubmix', 'claude-sonnet-5', {
        presetModelId: 'claude-sonnet-5',
        name: 'Claude Sonnet 5',
        capabilities: [MODEL_CAPABILITY.REASONING],
        // Stale stored descriptor: predates the vocabulary gaining 'auto'.
        reasoning: {
          type: 'openai-chat',
          controls: [{ kind: 'effort', values: ['low', 'medium', 'high', 'max'] }],
          supportedEfforts: ['low', 'medium', 'high', 'max']
        } as never
      })
    )

    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'claude-sonnet-5',
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: {
          controls: [{ kind: 'effort', values: ['low', 'medium', 'high', 'max', 'auto'] }],
          supportedEfforts: ['low', 'medium', 'high', 'max', 'auto']
        }
      } as any,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const model = modelService.getByKey('aihubmix', 'claude-sonnet-5')

    expect(model.reasoning?.selectableEfforts).toContain('auto')
  })

  it('update returns the current registry reasoning descriptor instead of the stale stored value', async () => {
    await seedStalePresetReasoningModel('claude-sonnet-5-update')

    const model = modelService.update('aihubmix', 'claude-sonnet-5-update', { group: 'Updated' })

    expect(model.reasoning?.selectableEfforts).toEqual(['low', 'medium', 'high', 'max', 'auto'])
  })

  it('bulkUpdate returns current registry reasoning descriptors after committing the transaction', async () => {
    await seedStalePresetReasoningModel('claude-sonnet-5-bulk-update')

    const [model] = modelService.bulkUpdate([
      { providerId: 'aihubmix', modelId: 'claude-sonnet-5-bulk-update', patch: { group: 'Updated' } }
    ])

    expect(model.reasoning?.selectableEfforts).toEqual(['low', 'medium', 'high', 'max', 'auto'])
  })

  it('ignores a legacy user reasoning override and reprojects registry data', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('anthropic', 'Anthropic'))
    const userReasoning = { type: 'openai-chat' as const, supportedEfforts: ['low' as const] }
    await dbh.db.insert(userModelTable).values(
      modelRow('anthropic', 'claude-opus-4-6', {
        presetModelId: 'claude-opus-4-6',
        name: 'Claude Opus 4.6',
        capabilities: [MODEL_CAPABILITY.REASONING],
        // Preset reasoning is registry-owned, so a stale stored value is ignored.
        reasoning: userReasoning as any
      })
    )

    resolveModelMock.mockReturnValue({
      presetModel: {
        id: 'claude-opus-4-6',
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: { supportedEfforts: ['low', 'medium', 'high', 'max'] }
      } as any,
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    const [model] = modelService.list({ providerId: 'anthropic' })

    expect(model.reasoning?.selectableEfforts).toEqual(['low', 'medium', 'high', 'max'])
    expect(model.reasoning).not.toHaveProperty('type')
  })

  it('infers a descriptor for a non-catalog row with the reasoning capability', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('my-compat', 'My Compat'))
    await dbh.db.insert(userModelTable).values(
      modelRow('my-compat', 'qwen3-32b', {
        name: 'Qwen3 32B',
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: null
      })
    )

    const [model] = modelService.list({ providerId: 'my-compat' })

    // qwen3-32b: toggle + budget from the registry heuristics.
    expect(model.reasoning?.selectableEfforts).toEqual(['none', 'low', 'medium', 'high'])
    expect(model.reasoning?.thinkingTokenLimits).toEqual({ min: 1024, max: 38_912 })
    expect(model.reasoning).not.toHaveProperty('type')
  })

  it('infers a descriptor for a non-catalog row recognized by id alone', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('my-compat', 'My Compat'))
    await dbh.db.insert(userModelTable).values(
      modelRow('my-compat', 'deepseek-v3.1', {
        name: 'DeepSeek V3.1',
        capabilities: [],
        reasoning: null
      })
    )

    const [model] = modelService.list({ providerId: 'my-compat' })

    expect(model.reasoning?.controls).toEqual([{ kind: 'toggle' }])
    expect(model.reasoning?.selectableEfforts).toEqual(['none', 'auto'])
  })

  it('leaves non-reasoning custom rows untouched', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('my-compat', 'My Compat'))
    await dbh.db.insert(userModelTable).values(
      modelRow('my-compat', 'acme-embedder', {
        name: 'Acme Embedder',
        capabilities: [],
        reasoning: null
      })
    )

    const [model] = modelService.list({ providerId: 'my-compat' })

    expect(model.reasoning).toBeUndefined()
  })

  it('infers a descriptor at create time for a custom model', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('my-compat', 'My Compat'))

    const [created] = modelService.create([
      { dto: { providerId: 'my-compat', modelId: 'glm-4.6', capabilities: [MODEL_CAPABILITY.REASONING] } }
    ])

    expect(created.reasoning?.controls).toEqual([{ kind: 'toggle' }])

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'my-compat'), eq(userModelTable.modelId, 'glm-4.6')))
    expect((row.reasoning as { controls?: unknown })?.controls).toEqual([{ kind: 'toggle' }])
  })

  it('uses Ollama toggle and effort controls for an unknown model that declares the thinking capability', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('ollama', 'Ollama'))
    const registryData = {
      presetModel: null,
      registryOverride: null,
      reasoningProfile: OLLAMA_REASONING_PROFILE
    }
    resolveModelMock.mockReturnValue(registryData)

    const [created] = modelService.create([
      {
        dto: {
          providerId: 'ollama',
          modelId: 'acme-thinker:latest',
          capabilities: [MODEL_CAPABILITY.REASONING]
        },
        registryData
      }
    ])

    expect(created.reasoning).toMatchObject({
      controls: [{ kind: 'toggle' }, { kind: 'effort', values: ['low', 'medium', 'high'] }],
      selectableEfforts: ['low', 'medium', 'high', 'none']
    })

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'ollama'), eq(userModelTable.modelId, 'acme-thinker:latest')))
    expect(row.reasoning).toMatchObject({
      controls: [{ kind: 'toggle' }, { kind: 'effort', values: ['low', 'medium', 'high'] }]
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ModelService.getByKey — single model lookup
// ─────────────────────────────────────────────────────────────────────────────

describe('ModelService.getByKey', () => {
  const dbh = setupTestDatabase()

  it('returns model for valid composite key', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o', { name: 'GPT-4o' }))

    const model = modelService.getByKey('openai', 'gpt-4o')

    expect(model.providerId).toBe('openai')
    expect(model.apiModelId).toBe('gpt-4o')
    expect(model.name).toBe('GPT-4o')
  })

  it('throws NOT_FOUND for non-existent model', async () => {
    let err: unknown
    try {
      modelService.getByKey('openai', 'nonexistent')
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: ErrorCode.NOT_FOUND,
      status: 404
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ModelService.findByIdTx — tx-aware nullable model lookup
// ─────────────────────────────────────────────────────────────────────────────

describe('ModelService.findByIdTx', () => {
  const dbh = setupTestDatabase()

  it('returns the model when the unique model id exists', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    const uid = createUniqueModelId('openai', 'gpt-4o')
    await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o', { id: uid, name: 'GPT-4o' }))

    expect(modelService.findByIdTx(dbh.db, uid)).toMatchObject({
      id: uid,
      name: 'GPT-4o'
    })
  })

  it('returns null when the unique model id is missing', async () => {
    expect(modelService.findByIdTx(dbh.db, 'openai::nope')).toBeNull()
  })

  it('observes a freshly-inserted row inside the same transaction', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    const uid = createUniqueModelId('openai', 'gpt-4o')

    dbh.db.transaction((tx) => {
      tx.insert(userModelTable)
        .values(modelRow('openai', 'gpt-4o', { id: uid, name: 'GPT-4o' }))
        .run()
      expect(modelService.findByIdTx(tx, uid)).toMatchObject({ id: uid })
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ModelService.getNamesByUniqueIdsTx — tx-aware batch name resolution for embeds
// ─────────────────────────────────────────────────────────────────────────────

describe('ModelService.getNamesByUniqueIdsTx', () => {
  const dbh = setupTestDatabase()

  it('returns a map of names keyed by UniqueModelId', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    const uid1 = createUniqueModelId('openai', 'gpt-4o')
    const uid2 = createUniqueModelId('openai', 'gpt-4o-mini')
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('openai', 'gpt-4o', { id: uid1, name: 'GPT-4o' }),
        modelRow('openai', 'gpt-4o-mini', { id: uid2, name: 'GPT-4o mini' })
      ])

    const result = modelService.getNamesByUniqueIdsTx(dbh.db, [uid1, uid2, 'openai::missing'])

    expect(result.get(uid1)).toBe('GPT-4o')
    expect(result.get(uid2)).toBe('GPT-4o mini')
    expect(result.has('openai::missing')).toBe(false)
  })

  it('filters null / undefined / empty inputs and dedupes', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    const uid = createUniqueModelId('openai', 'gpt-4o')
    await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o', { id: uid, name: 'GPT-4o' }))

    const result = modelService.getNamesByUniqueIdsTx(dbh.db, [uid, uid, null, undefined, ''])

    expect(result.size).toBe(1)
    expect(result.get(uid)).toBe('GPT-4o')
  })

  it('omits rows with empty name (no synthetic blank label)', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    const uidEmpty = createUniqueModelId('openai', 'gpt-empty')
    await dbh.db.insert(userModelTable).values([modelRow('openai', 'gpt-empty', { id: uidEmpty, name: '' })])

    const result = modelService.getNamesByUniqueIdsTx(dbh.db, [uidEmpty])

    expect(result.has(uidEmpty)).toBe(false)
  })

  it('returns an empty map for empty input without querying', async () => {
    const result = modelService.getNamesByUniqueIdsTx(dbh.db, [])
    expect(result.size).toBe(0)
  })
})

/**
 * Seeders run inside `DbService.onInit()`, where `getDb()` still throws. A `*Tx`
 * read that reaches for the service singleton instead of its own transaction
 * therefore aborts startup (v2.0.11 shipped exactly that: the Cherry Support
 * seeder could not create the built-in Agent). Edition availability must be
 * decided from columns the caller's own query already returned.
 */
describe('ModelService — transaction-scoped reads never re-enter DbService', () => {
  const dbh = setupTestDatabase()

  beforeEach(async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o', { name: 'GPT-4o' }))
    MockMainDbServiceUtils.setDb({
      select: () => {
        throw new Error('Database is not initialized, please call init() first!')
      }
    })
  })

  afterEach(() => MockMainDbServiceUtils.setDb(dbh.db))

  const uid = createUniqueModelId('openai', 'gpt-4o')

  it('resolves model names', () => {
    expect(modelService.getNamesByUniqueIdsTx(dbh.db, [uid]).get(uid)).toBe('GPT-4o')
  })

  it('finds a model by id', () => {
    expect(modelService.findByIdTx(dbh.db, uid)?.id).toBe(uid)
  })

  it('checks model existence', () => {
    expect(modelService.existsByIdTx(dbh.db, uid)).toBe(true)
    expect(modelService.existsByIdTx(dbh.db, 'openai::missing')).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ModelService.delete — removal behavior
// ─────────────────────────────────────────────────────────────────────────────

describe('ModelService.delete', () => {
  const dbh = setupTestDatabase()

  it('removes the model row from the database', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o', { name: 'GPT-4o' }))

    modelService.delete('openai', 'gpt-4o')

    const rows = await dbh.db
      .select()
      .from(userModelTable)
      .where(and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.modelId, 'gpt-4o')))

    expect(rows).toHaveLength(0)
  })

  it('purges pins that target the deleted model id', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    const targetModelId = createUniqueModelId('openai', 'gpt-4o')
    const siblingModelId = createUniqueModelId('openai', 'gpt-4o-mini')
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('openai', 'gpt-4o', { id: targetModelId, name: 'GPT-4o' }),
        modelRow('openai', 'gpt-4o-mini', { id: siblingModelId, name: 'GPT-4o mini' })
      ])
    const targetPin = pinService.pin({ entityType: 'model', entityId: targetModelId })
    const siblingPin = pinService.pin({ entityType: 'model', entityId: siblingModelId })
    notifyDataApiDataChangeMock.mockClear()

    modelService.delete('openai', 'gpt-4o')

    const pins = await dbh.db.select().from(pinTable)
    expect(pins.find((pin) => pin.id === targetPin.id)).toBeUndefined()
    expect(pins.find((pin) => pin.id === siblingPin.id)).toBeDefined()
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([{ endpoint: '/pins', kind: 'membership' }])
  })

  it('publishes model membership and affected session effects when a session override model is deleted', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    const targetModelId = createUniqueModelId('openai', 'gpt-4o')
    const siblingModelId = createUniqueModelId('openai', 'gpt-4o-mini')
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('openai', 'gpt-4o', { id: targetModelId, name: 'GPT-4o' }),
        modelRow('openai', 'gpt-4o-mini', { id: siblingModelId, name: 'GPT-4o mini' })
      ])
    await dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-model-delete', name: 'W', path: '/tmp/ws-model-delete', orderKey: 'a0' })
    await dbh.db.insert(agentSessionTable).values([
      { id: 'session-target', name: '', workspaceId: 'ws-model-delete', model: targetModelId, orderKey: 'a0' },
      { id: 'session-sibling', name: '', workspaceId: 'ws-model-delete', model: siblingModelId, orderKey: 'a1' }
    ])
    notifyDataApiDataChangeMock.mockClear()

    modelService.delete('openai', 'gpt-4o')

    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
      { endpoint: '/models', kind: 'membership', entityIds: [targetModelId] },
      { endpoint: '/agent-sessions/:sessionId', entityIds: ['session-target'] }
    ])
    const [session] = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'session-target'))
    expect(session.model).toBeNull()
  })

  it('throws NOT_FOUND for non-existent model', async () => {
    let err: unknown
    try {
      modelService.delete('openai', 'nonexistent')
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: ErrorCode.NOT_FOUND,
      status: 404
    })
  })

  it('rejects deletion of the managed CherryAI default model and preserves pins', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow(CHERRYAI_PROVIDER_ID, 'CherryAI'))
    await dbh.db.insert(userModelTable).values(
      modelRow(CHERRYAI_PROVIDER_ID, CHERRYAI_DEFAULT_MODEL_ID, {
        id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
        name: CHERRYAI_DEFAULT_MODEL_ID
      })
    )
    const pin = pinService.pin({ entityType: 'model', entityId: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID })

    let err: unknown
    try {
      modelService.delete(CHERRYAI_PROVIDER_ID, CHERRYAI_DEFAULT_MODEL_ID)
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: ErrorCode.INVALID_OPERATION,
      status: 400
    })

    const rows = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, CHERRYAI_DEFAULT_UNIQUE_MODEL_ID))
    const pins = await dbh.db.select().from(pinTable).where(eq(pinTable.id, pin.id))
    expect(rows).toHaveLength(1)
    expect(pins).toHaveLength(1)
  })

  it('translates knowledge base embedding references into invalid operation', async () => {
    const targetModelId = createUniqueModelId('openai', 'text-embedding-3-large')

    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(
      modelRow('openai', 'text-embedding-3-large', {
        id: targetModelId,
        name: 'text-embedding-3-large'
      })
    )
    await dbh.db.insert(knowledgeBaseTable).values({
      orderKey: 'a0',
      name: 'Docs',
      dimensions: 1536,
      embeddingModelId: targetModelId,
      status: 'completed',
      error: null,
      chunkSize: 1024,
      chunkOverlap: 200
    })

    let err: unknown
    try {
      modelService.delete('openai', 'text-embedding-3-large')
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: ErrorCode.INVALID_OPERATION,
      status: 400,
      message: expect.stringContaining('knowledge base')
    })

    const rows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, targetModelId))
    expect(rows).toHaveLength(1)
  })

  it('rejects deletion of a model currently set as the user default', async () => {
    const targetModelId = createUniqueModelId('openai', 'gpt-4o')
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o', { id: targetModelId, name: 'GPT-4o' }))

    const prefGet = vi.mocked(application.get('PreferenceService').get)
    const originalGet = prefGet.getMockImplementation()!
    prefGet.mockImplementation((key: string) => {
      if (key === 'chat.default_model_id') return targetModelId
      return null
    })

    try {
      let err: unknown
      try {
        modelService.delete('openai', 'gpt-4o')
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.INVALID_OPERATION,
        status: 400
      })

      const rows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, targetModelId))
      expect(rows).toHaveLength(1)
    } finally {
      prefGet.mockImplementation(originalGet)
    }
  })
})

describe('ModelService — deleting a model an agent runs on', () => {
  const dbh = setupTestDatabase()
  const modelId = createUniqueModelId('openai', 'gpt-4o')

  it.each([
    ['delete', () => modelService.delete('openai', 'gpt-4o')],
    ['bulkDelete', () => modelService.bulkDelete([{ providerId: 'openai', modelId: 'gpt-4o' }])],
    ['reconcileForProvider', () => modelService.reconcileForProvider('openai', { toAdd: [], toRemove: [modelId] })]
  ])('%s clears Local Agent defaults and session overrides for the removed model', async (_, deleteModel) => {
    const otherModelId = createUniqueModelId('openai', 'gpt-5')
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('openai', 'gpt-4o', { id: modelId, presetModelId: 'gpt-4o', name: 'GPT-4o' }),
        modelRow('openai', 'gpt-5', { id: otherModelId, name: 'GPT-5' })
      ])
    await dbh.db
      .insert(agentTable)
      .values({ id: 'agent-local', type: 'local', name: 'Local', instructions: '', model: null, orderKey: 'a0' })
    const runtime = agentProviderService.createRuntimeTx(dbh.db, {
      name: 'Codex',
      settings: {
        presetId: 'codex',
        enabled: true,
        sourceModelViaGateway: true,
        sourceModelId: modelId
      }
    })
    agentProviderService.setAgentBindingTx(dbh.db, 'agent-local', {
      runtimeId: runtime.id,
      enabled: true,
      sourceModelViaGateway: true,
      sourceModelId: modelId
    })
    await dbh.db.insert(agentWorkspaceTable).values({ id: 'ws-local', name: 'WS', path: '/ws-local', orderKey: 'a0' })
    await dbh.db.insert(agentSessionTable).values([
      {
        id: 'session-cherry-target',
        name: 'Target Cherry',
        agentId: 'agent-local',
        workspaceId: 'ws-local',
        orderKey: 'a0',
        lastActivityAt: 1,
        localModel: { kind: 'cherry', modelId }
      },
      {
        id: 'session-cherry-other',
        name: 'Other Cherry',
        agentId: 'agent-local',
        workspaceId: 'ws-local',
        orderKey: 'a1',
        lastActivityAt: 1,
        localModel: { kind: 'cherry', modelId: otherModelId }
      },
      {
        id: 'session-native',
        name: 'Native',
        agentId: 'agent-local',
        workspaceId: 'ws-local',
        orderKey: 'a2',
        lastActivityAt: 1,
        localModel: { kind: 'native', modelId: 'gpt-4o' }
      }
    ])
    notifyDataApiDataChangeMock.mockClear()

    deleteModel()

    expect(agentProviderService.getProjection('agent-local')).toMatchObject({
      enabled: true,
      sourceModelViaGateway: undefined,
      sourceModelId: undefined
    })
    const sessions = await dbh.db.select().from(agentSessionTable)
    const byId = new Map(sessions.map((row) => [row.id, row.localModel]))
    expect(byId.get('session-cherry-target')).toBeNull()
    expect(byId.get('session-cherry-other')).toEqual({ kind: 'cherry', modelId: otherModelId })
    expect(byId.get('session-native')).toEqual({ kind: 'native', modelId: 'gpt-4o' })
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith(
      expect.arrayContaining([{ endpoint: '/agent-sessions/:sessionId', entityIds: ['session-cherry-target'] }])
    )
  })

  it.each([
    ['delete', () => modelService.delete('openai', 'gpt-4o')],
    ['bulkDelete', () => modelService.bulkDelete([{ providerId: 'openai', modelId: 'gpt-4o' }])],
    ['reconcileForProvider', () => modelService.reconcileForProvider('openai', { toAdd: [], toRemove: [modelId] })]
  ])('%s notifies live agent reads', async (_, deleteModel) => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    // Preset-backed, so reconcile removes it instead of keeping it as a custom model.
    await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o', { id: modelId, presetModelId: 'gpt-4o' }))
    await dbh.db
      .insert(agentTable)
      .values({ id: 'agent-1', type: 'claude-code', name: 'Agent', instructions: '', model: modelId, orderKey: 'a0' })
    notifyDataApiDataChangeMock.mockClear()

    deleteModel()

    const [agent] = await dbh.db.select().from(agentTable)
    expect(agent.model).toBeNull()
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
      { endpoint: '/agents', kind: 'projection' },
      { endpoint: '/agents/:agentId' }
    ])
  })
})

describe('ModelService — deleting the saved compression model', () => {
  const dbh = setupTestDatabase()
  const modelId = createUniqueModelId('openai', 'gpt-4o')
  const compressModelPrefKey = 'chat.context_settings.compress.model_id'

  it.each([
    ['delete', () => modelService.delete('openai', 'gpt-4o')],
    ['bulkDelete', () => modelService.bulkDelete([{ providerId: 'openai', modelId: 'gpt-4o' }])],
    ['reconcileForProvider', () => modelService.reconcileForProvider('openai', { toAdd: [], toRemove: [modelId] })]
  ])(
    '%s clears chat.context_settings.compress.model_id and matching assistant compression overrides',
    async (_, deleteModel) => {
      await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
      await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o', { id: modelId, presetModelId: 'gpt-4o' }))
      await dbh.db.insert(preferenceTable).values({ scope: 'default', key: compressModelPrefKey, value: modelId })
      const assistant = assistantDataService.create({
        name: 'Editor',
        settings: {
          ...DEFAULT_ASSISTANT_SETTINGS,
          contextSettings: { compress: { enabled: true, modelId, thresholdPercent: 65 } }
        }
      })

      deleteModel()

      expect(assistantDataService.getById(assistant.id).settings.contextSettings?.compress).toEqual({
        enabled: true,
        modelId: null,
        thresholdPercent: 65
      })
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/assistants', kind: 'projection', entityIds: [assistant.id] },
        { endpoint: '/assistants/:id', entityIds: [assistant.id] }
      ])
      const row = dbh.db
        .select({ value: preferenceTable.value })
        .from(preferenceTable)
        .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, compressModelPrefKey)))
        .get()
      expect(row?.value).toBeNull()
    }
  )

  it('leaves chat.context_settings.compress.model_id untouched when deleting a different model', async () => {
    const otherModelId = createUniqueModelId('openai', 'gpt-5')
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('openai', 'gpt-4o', { id: modelId, presetModelId: 'gpt-4o' }),
        modelRow('openai', 'gpt-5', { id: otherModelId, name: 'GPT-5' })
      ])
    await dbh.db.insert(preferenceTable).values({ scope: 'default', key: compressModelPrefKey, value: otherModelId })

    modelService.delete('openai', 'gpt-4o')

    const row = dbh.db
      .select({ value: preferenceTable.value })
      .from(preferenceTable)
      .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, compressModelPrefKey)))
      .get()
    expect(row?.value).toBe(otherModelId)
  })

  it('preserves trailing whitespace identity when comparing compression model ids', async () => {
    const paddedModelId = createUniqueModelId('openai', 'gpt-4o ')
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('openai', 'gpt-4o', { id: modelId, presetModelId: 'gpt-4o' }),
        modelRow('openai', 'gpt-4o ', { id: paddedModelId, name: 'GPT-4o padded' })
      ])
    await dbh.db.insert(preferenceTable).values({ scope: 'default', key: compressModelPrefKey, value: paddedModelId })

    modelService.delete('openai', 'gpt-4o')

    const afterUnpaddedDelete = dbh.db
      .select({ value: preferenceTable.value })
      .from(preferenceTable)
      .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, compressModelPrefKey)))
      .get()
    expect(afterUnpaddedDelete?.value).toBe(paddedModelId)

    modelService.delete('openai', 'gpt-4o ')

    const afterPaddedDelete = dbh.db
      .select({ value: preferenceTable.value })
      .from(preferenceTable)
      .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, compressModelPrefKey)))
      .get()
    expect(afterPaddedDelete?.value).toBeNull()
  })
})

describe('ModelService — deleting the default painting model', () => {
  const dbh = setupTestDatabase()
  const paintingModelId = createUniqueModelId('dashscope', 'qwen-image-3.0-pro')
  const paintingModelPrefKey = 'feature.paintings.default_model_id'
  const compressModelPrefKey = 'chat.context_settings.compress.model_id'

  it.each([
    ['delete', () => modelService.delete('dashscope', 'qwen-image-3.0-pro')],
    ['bulkDelete', () => modelService.bulkDelete([{ providerId: 'dashscope', modelId: 'qwen-image-3.0-pro' }])],
    [
      'reconcileForProvider',
      () => modelService.reconcileForProvider('dashscope', { toAdd: [], toRemove: [paintingModelId] })
    ]
  ])('%s clears feature.paintings.default_model_id and syncs PreferenceService', async (_, deleteModel) => {
    await dbh.db.insert(userProviderTable).values(providerRow('dashscope', 'DashScope'))
    await dbh.db
      .insert(userModelTable)
      .values(modelRow('dashscope', 'qwen-image-3.0-pro', { id: paintingModelId, presetModelId: 'qwen-image-3.0-pro' }))
    await dbh.db.insert(preferenceTable).values({ scope: 'default', key: paintingModelPrefKey, value: paintingModelId })
    const syncCommittedValue = vi
      .spyOn(application.get('PreferenceService'), 'syncCommittedValue')
      .mockResolvedValue(undefined)

    deleteModel()

    const row = dbh.db
      .select({ value: preferenceTable.value })
      .from(preferenceTable)
      .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, paintingModelPrefKey)))
      .get()
    expect(row?.value).toBeNull()
    expect(syncCommittedValue).toHaveBeenCalledTimes(1)
    expect(syncCommittedValue).toHaveBeenCalledWith(paintingModelPrefKey, null)
  })

  it('leaves feature.paintings.default_model_id untouched when deleting a different model', async () => {
    const otherModelId = createUniqueModelId('dashscope', 'wanx-v1')
    await dbh.db.insert(userProviderTable).values(providerRow('dashscope', 'DashScope'))
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('dashscope', 'qwen-image-3.0-pro', { id: paintingModelId, presetModelId: 'qwen-image-3.0-pro' }),
        modelRow('dashscope', 'wanx-v1', { id: otherModelId, name: 'Wanx v1' })
      ])
    await dbh.db.insert(preferenceTable).values({ scope: 'default', key: paintingModelPrefKey, value: otherModelId })
    const syncCommittedValue = vi
      .spyOn(application.get('PreferenceService'), 'syncCommittedValue')
      .mockResolvedValue(undefined)

    modelService.delete('dashscope', 'qwen-image-3.0-pro')

    const row = dbh.db
      .select({ value: preferenceTable.value })
      .from(preferenceTable)
      .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, paintingModelPrefKey)))
      .get()
    expect(row?.value).toBe(otherModelId)
    expect(syncCommittedValue).not.toHaveBeenCalled()
  })

  it('preserves trailing whitespace identity when comparing painting model ids', async () => {
    const paddedModelId = createUniqueModelId('dashscope', 'qwen-image-3.0-pro ')
    await dbh.db.insert(userProviderTable).values(providerRow('dashscope', 'DashScope'))
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('dashscope', 'qwen-image-3.0-pro', { id: paintingModelId, presetModelId: 'qwen-image-3.0-pro' }),
        modelRow('dashscope', 'qwen-image-3.0-pro ', { id: paddedModelId, name: 'Qwen Image padded' })
      ])
    await dbh.db.insert(preferenceTable).values({ scope: 'default', key: paintingModelPrefKey, value: paddedModelId })

    modelService.delete('dashscope', 'qwen-image-3.0-pro')

    const afterUnpaddedDelete = dbh.db
      .select({ value: preferenceTable.value })
      .from(preferenceTable)
      .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, paintingModelPrefKey)))
      .get()
    expect(afterUnpaddedDelete?.value).toBe(paddedModelId)

    modelService.delete('dashscope', 'qwen-image-3.0-pro ')

    const afterPaddedDelete = dbh.db
      .select({ value: preferenceTable.value })
      .from(preferenceTable)
      .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, paintingModelPrefKey)))
      .get()
    expect(afterPaddedDelete?.value).toBeNull()
  })

  it('clears both compression and painting preferences in one bulkDelete', async () => {
    const compressModelId = createUniqueModelId('dashscope', 'qwen-max')
    await dbh.db.insert(userProviderTable).values(providerRow('dashscope', 'DashScope'))
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('dashscope', 'qwen-image-3.0-pro', { id: paintingModelId, presetModelId: 'qwen-image-3.0-pro' }),
        modelRow('dashscope', 'qwen-max', { id: compressModelId, presetModelId: 'qwen-max' })
      ])
    await dbh.db.insert(preferenceTable).values([
      { scope: 'default', key: paintingModelPrefKey, value: paintingModelId },
      { scope: 'default', key: compressModelPrefKey, value: compressModelId }
    ])
    const syncCommittedValue = vi
      .spyOn(application.get('PreferenceService'), 'syncCommittedValue')
      .mockResolvedValue(undefined)

    modelService.bulkDelete([
      { providerId: 'dashscope', modelId: 'qwen-image-3.0-pro' },
      { providerId: 'dashscope', modelId: 'qwen-max' }
    ])

    const rows = dbh.db
      .select({ key: preferenceTable.key, value: preferenceTable.value })
      .from(preferenceTable)
      .where(
        and(
          eq(preferenceTable.scope, 'default'),
          inArray(preferenceTable.key, [paintingModelPrefKey, compressModelPrefKey])
        )
      )
      .all()
    expect(Object.fromEntries(rows.map((r) => [r.key, r.value]))).toEqual({
      [paintingModelPrefKey]: null,
      [compressModelPrefKey]: null
    })
    expect(syncCommittedValue).toHaveBeenCalledTimes(2)
    expect(syncCommittedValue).toHaveBeenCalledWith(paintingModelPrefKey, null)
    expect(syncCommittedValue).toHaveBeenCalledWith(compressModelPrefKey, null)
  })

  it('rolls back feature.paintings.default_model_id when a later bulkDelete chunk fails after preference cleanup', async () => {
    const embeddingModelId = createUniqueModelId('dashscope', 'text-embedding-v3')
    await dbh.db.insert(userProviderTable).values(providerRow('dashscope', 'DashScope'))
    const fillerModels = Array.from({ length: 499 }, (_, index) => `filler-model-${index}`)
    const allRows = [
      modelRow('dashscope', 'qwen-image-3.0-pro', { id: paintingModelId, presetModelId: 'qwen-image-3.0-pro' }),
      ...fillerModels.map((modelId) =>
        modelRow('dashscope', modelId, { id: createUniqueModelId('dashscope', modelId), name: modelId })
      ),
      modelRow('dashscope', 'text-embedding-v3', { id: embeddingModelId, name: 'Text Embedding v3' })
    ]
    for (let i = 0; i < allRows.length; i += 25) {
      await dbh.db.insert(userModelTable).values(allRows.slice(i, i + 25))
    }
    await dbh.db.insert(knowledgeBaseTable).values({
      orderKey: 'a0',
      name: 'Docs',
      dimensions: 1536,
      embeddingModelId,
      status: 'completed',
      error: null,
      chunkSize: 1024,
      chunkOverlap: 200
    })
    await dbh.db.insert(preferenceTable).values({ scope: 'default', key: paintingModelPrefKey, value: paintingModelId })
    const clearMatchingDefaultValuesTx = vi.spyOn(application.get('PreferenceService'), 'clearMatchingDefaultValuesTx')
    const syncCommittedValue = vi
      .spyOn(application.get('PreferenceService'), 'syncCommittedValue')
      .mockResolvedValue(undefined)

    // Chunk 1 (500 models) deletes the painting model and executes preference cleanup;
    // chunk 2 hits the knowledge-base foreign-key constraint and rolls back the whole tx.
    expect(() =>
      modelService.bulkDelete([
        { providerId: 'dashscope', modelId: 'qwen-image-3.0-pro' },
        ...fillerModels.map((modelId) => ({ providerId: 'dashscope', modelId })),
        { providerId: 'dashscope', modelId: 'text-embedding-v3' }
      ])
    ).toThrow()

    expect(clearMatchingDefaultValuesTx).toHaveBeenCalledTimes(1)
    expect(clearMatchingDefaultValuesTx).toHaveReturnedWith([paintingModelPrefKey])

    const row = dbh.db
      .select({ value: preferenceTable.value })
      .from(preferenceTable)
      .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, paintingModelPrefKey)))
      .get()
    expect(row?.value).toBe(paintingModelId)
    expect(dbh.db.select().from(userModelTable).where(eq(userModelTable.id, paintingModelId)).get()).toBeDefined()
    expect(syncCommittedValue).not.toHaveBeenCalled()
  })
})

describe('ModelService.bulkDelete', () => {
  const dbh = setupTestDatabase()

  it('removes all requested model rows and purges their pins', async () => {
    const targetModelId = createUniqueModelId('openai', 'gpt-4o')
    const secondTargetModelId = createUniqueModelId('openai', 'gpt-4o-mini')
    const siblingModelId = createUniqueModelId('openai', 'o3')

    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('openai', 'gpt-4o', { id: targetModelId, name: 'GPT-4o' }),
        modelRow('openai', 'gpt-4o-mini', { id: secondTargetModelId, name: 'GPT-4o mini' }),
        modelRow('openai', 'o3', { id: siblingModelId, name: 'o3' })
      ])
    const targetPin = pinService.pin({ entityType: 'model', entityId: targetModelId })
    const secondTargetPin = pinService.pin({ entityType: 'model', entityId: secondTargetModelId })
    const siblingPin = pinService.pin({ entityType: 'model', entityId: siblingModelId })

    modelService.bulkDelete([
      { providerId: 'openai', modelId: 'gpt-4o' },
      { providerId: 'openai', modelId: 'gpt-4o-mini' }
    ])

    const rows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.providerId, 'openai'))
    const pins = await dbh.db.select().from(pinTable)

    expect(rows.map((row) => row.id).sort()).toEqual([siblingModelId].sort())
    expect(pins.find((pin) => pin.id === targetPin.id)).toBeUndefined()
    expect(pins.find((pin) => pin.id === secondTargetPin.id)).toBeUndefined()
    expect(pins.find((pin) => pin.id === siblingPin.id)).toBeDefined()
  })

  it('dedupes duplicate model ids before deleting', async () => {
    const targetModelId = createUniqueModelId('openai', 'gpt-4o')

    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o', { id: targetModelId, name: 'GPT-4o' }))

    modelService.bulkDelete([
      { providerId: 'openai', modelId: 'gpt-4o' },
      { providerId: 'openai', modelId: 'gpt-4o' }
    ])

    const rows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, targetModelId))

    expect(rows).toHaveLength(0)
  })

  it('deletes the maximum allowed batch without exceeding SQLite parameter caps', async () => {
    const modelIds = Array.from({ length: MODELS_DELETE_MAX_IDS }, (_, index) => `model-${index}`)
    const rows = modelIds.map((modelId) =>
      modelRow('openai', modelId, { id: createUniqueModelId('openai', modelId), name: modelId })
    )

    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    for (let i = 0; i < rows.length; i += 25) {
      await dbh.db.insert(userModelTable).values(rows.slice(i, i + 25))
    }

    const firstPin = pinService.pin({ entityType: 'model', entityId: rows[0].id })
    const lastPin = pinService.pin({ entityType: 'model', entityId: rows[rows.length - 1].id })

    modelService.bulkDelete(modelIds.map((modelId) => ({ providerId: 'openai', modelId })))

    const remainingRows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.providerId, 'openai'))
    const pins = await dbh.db.select().from(pinTable)

    expect(remainingRows).toHaveLength(0)
    expect(pins.find((pin) => pin.id === firstPin.id)).toBeUndefined()
    expect(pins.find((pin) => pin.id === lastPin.id)).toBeUndefined()
  })

  it('rolls back all deletes when any requested model is missing', async () => {
    const targetModelId = createUniqueModelId('openai', 'gpt-4o')
    const siblingModelId = createUniqueModelId('openai', 'gpt-4o-mini')

    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('openai', 'gpt-4o', { id: targetModelId, name: 'GPT-4o' }),
        modelRow('openai', 'gpt-4o-mini', { id: siblingModelId, name: 'GPT-4o mini' })
      ])
    const targetPin = pinService.pin({ entityType: 'model', entityId: targetModelId })

    let err: unknown
    try {
      modelService.bulkDelete([
        { providerId: 'openai', modelId: 'gpt-4o' },
        { providerId: 'openai', modelId: 'missing' }
      ])
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: ErrorCode.NOT_FOUND,
      status: 404
    })

    const rows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.providerId, 'openai'))
    const pins = await dbh.db.select().from(pinTable).where(eq(pinTable.id, targetPin.id))

    expect(rows.map((row) => row.id).sort()).toEqual([siblingModelId, targetModelId].sort())
    expect(pins).toHaveLength(1)
  })

  it('translates knowledge base embedding references and rolls back bulk delete', async () => {
    const targetModelId = createUniqueModelId('openai', 'text-embedding-3-large')
    const siblingModelId = createUniqueModelId('openai', 'gpt-4o')

    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values([
      modelRow('openai', 'text-embedding-3-large', {
        id: targetModelId,
        name: 'text-embedding-3-large'
      }),
      modelRow('openai', 'gpt-4o', {
        id: siblingModelId,
        name: 'GPT-4o'
      })
    ])
    await dbh.db.insert(knowledgeBaseTable).values({
      orderKey: 'a0',
      name: 'Docs',
      dimensions: 1536,
      embeddingModelId: targetModelId,
      status: 'completed',
      error: null,
      chunkSize: 1024,
      chunkOverlap: 200
    })

    let err: unknown
    try {
      modelService.bulkDelete([
        { providerId: 'openai', modelId: 'text-embedding-3-large' },
        { providerId: 'openai', modelId: 'gpt-4o' }
      ])
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: ErrorCode.INVALID_OPERATION,
      status: 400,
      message: expect.stringContaining('knowledge base')
    })

    const rows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.providerId, 'openai'))
    expect(rows.map((row) => row.id).sort()).toEqual([siblingModelId, targetModelId].sort())
  })

  it('rejects managed CherryAI default model deletes before writing other rows', async () => {
    await dbh.db
      .insert(userProviderTable)
      .values([providerRow(CHERRYAI_PROVIDER_ID, 'CherryAI'), providerRow('openai', 'OpenAI')])
    await dbh.db.insert(userModelTable).values([
      modelRow(CHERRYAI_PROVIDER_ID, CHERRYAI_DEFAULT_MODEL_ID, {
        id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
        name: CHERRYAI_DEFAULT_MODEL_ID
      }),
      modelRow('openai', 'gpt-4o', { name: 'GPT-4o' })
    ])

    let err: unknown
    try {
      modelService.bulkDelete([
        { providerId: 'openai', modelId: 'gpt-4o' },
        { providerId: CHERRYAI_PROVIDER_ID, modelId: CHERRYAI_DEFAULT_MODEL_ID }
      ])
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: ErrorCode.INVALID_OPERATION,
      status: 400
    })

    const openAiRows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.providerId, 'openai'))
    const cherryAiRows = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, CHERRYAI_DEFAULT_UNIQUE_MODEL_ID))

    expect(openAiRows).toHaveLength(1)
    expect(cherryAiRows).toHaveLength(1)
  })

  it('rejects bulk delete containing a model set as the user default and rolls back other rows', async () => {
    const defaultId = createUniqueModelId('openai', 'gpt-4o')
    const customId = createUniqueModelId('openai', 'gpt-4o-mini')

    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('openai', 'gpt-4o', { id: defaultId, name: 'GPT-4o' }),
        modelRow('openai', 'gpt-4o-mini', { id: customId, name: 'GPT-4o mini' })
      ])

    const prefGet = vi.mocked(application.get('PreferenceService').get)
    const originalGet = prefGet.getMockImplementation()!
    prefGet.mockImplementation((key: string) => {
      if (key === 'chat.default_model_id') return defaultId
      return null
    })

    try {
      let err: unknown
      try {
        modelService.bulkDelete([
          { providerId: 'openai', modelId: 'gpt-4o' },
          { providerId: 'openai', modelId: 'gpt-4o-mini' }
        ])
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.INVALID_OPERATION,
        status: 400
      })

      const rows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.providerId, 'openai'))
      expect(rows.map((row) => row.id).sort()).toEqual([customId, defaultId].sort())
    } finally {
      prefGet.mockImplementation(originalGet)
    }
  })
})

describe('ModelService.bulkUpdate', () => {
  const dbh = setupTestDatabase()

  it('stores model group edits in the sparse group column', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o'))

    modelService.bulkUpdate([{ providerId: 'openai', modelId: 'gpt-4o', patch: { group: 'My Models' } }])

    const [row] = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, createUniqueModelId('openai', 'gpt-4o')))
    expect(row.group).toBe('My Models')
  })

  it('clears a sparse field when the PATCH equals the registry baseline', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(
      modelRow('openai', 'gpt-4o', {
        presetModelId: 'gpt-4o',
        name: 'My GPT-4o'
      })
    )
    resolveModelMock.mockReturnValue({
      presetModel: { id: 'gpt-4o', name: 'GPT-4o' },
      registryOverride: null,
      reasoningProfile: OPENAI_CHAT_REASONING_PROFILE
    })

    modelService.bulkUpdate([{ providerId: 'openai', modelId: 'gpt-4o', patch: { name: 'GPT-4o' } }])

    const [row] = await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, 'openai::gpt-4o'))
    expect(row.name).toBeNull()
  })

  it('rejects managed CherryAI default model PATCHes before writing other rows', async () => {
    const [cherryAiOrderKey, openAiOrderKey] = generateOrderKeySequence(2)
    await dbh.db
      .insert(userProviderTable)
      .values([
        providerRow(CHERRYAI_PROVIDER_ID, 'CherryAI', cherryAiOrderKey),
        providerRow('openai', 'OpenAI', openAiOrderKey)
      ])
    await dbh.db.insert(userModelTable).values([
      modelRow(CHERRYAI_PROVIDER_ID, CHERRYAI_DEFAULT_MODEL_ID, {
        id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
        name: CHERRYAI_DEFAULT_MODEL_ID,
        isEnabled: true
      }),
      modelRow('openai', 'gpt-4o', { name: 'GPT-4o-original' })
    ])

    let err: unknown
    try {
      modelService.bulkUpdate([
        { providerId: 'openai', modelId: 'gpt-4o', patch: { name: 'GPT-4o-new' } },
        { providerId: CHERRYAI_PROVIDER_ID, modelId: CHERRYAI_DEFAULT_MODEL_ID, patch: { isEnabled: false } }
      ])
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: ErrorCode.INVALID_OPERATION,
      status: 400
    })

    const [openAiRow] = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, createUniqueModelId('openai', 'gpt-4o')))
    const [cherryAiRow] = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, CHERRYAI_DEFAULT_UNIQUE_MODEL_ID))
    expect(openAiRow.name).toBe('GPT-4o-original')
    expect(cherryAiRow.isEnabled).toBe(true)
  })

  it('rolls back the whole batch when one item is missing (atomic update)', async () => {
    // T3: pin the cross-row atomicity of bulkUpdate. A NOT_FOUND on item 2
    // must NOT leave item 1's update committed.
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values([modelRow('openai', 'gpt-4o', { name: 'GPT-4o-original' })])

    const originalGpt4o = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, createUniqueModelId('openai', 'gpt-4o')))
      .then((rows) => rows[0])

    let err: unknown
    try {
      modelService.bulkUpdate([
        { providerId: 'openai', modelId: 'gpt-4o', patch: { name: 'GPT-4o-new' } },
        { providerId: 'openai', modelId: 'missing', patch: { name: 'should-rollback' } }
      ])
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })

    const afterRollback = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, createUniqueModelId('openai', 'gpt-4o')))
      .then((rows) => rows[0])
    expect(afterRollback?.name).toBe(originalGpt4o.name)
    expect(afterRollback?.name).toBe('GPT-4o-original')
  })
})

describe('ModelService.reconcileForProvider', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    resolveModelMock.mockClear()
  })

  it('persists newly discovered Ollama vision alongside current settings and respects saved modality choices', () => {
    dbh.db
      .insert(userProviderTable)
      .values([providerRow('ollama', 'Ollama'), providerRow('other', 'Other')])
      .run()
    const saved = modelRow('ollama', 'local:latest', {
      name: 'My model',
      contextWindow: 8192,
      notes: 'My settings',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    })
    const optedOut = modelRow('ollama', 'text:latest')
    const preset = modelRow('ollama', 'preset:latest', { presetModelId: 'preset' })
    const other = modelRow('other', 'local:latest')
    const missing = modelRow('ollama', 'missing:latest')
    dbh.db.insert(userModelTable).values([saved, optedOut, preset, other, missing]).run()
    modelService.update('ollama', optedOut.modelId, { inputModalities: [] })
    expect(isVisionModel(modelService.getByKey('ollama', saved.modelId))).toBe(false)
    const sync = () =>
      modelService.reconcileForProvider('ollama', {
        toAdd: [],
        toRemove: [],
        ollamaVisionIds: [saved.id, optedOut.id, preset.id, 'ollama::new:latest']
      })
    const expected = [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.IMAGE_RECOGNITION]
    expect(sync().find((model) => model.id === saved.id)?.capabilities).toEqual(expected)
    sync()
    const restored = modelService.getByKey('ollama', saved.modelId)
    expect(isVisionModel(restored)).toBe(true)
    expect(restored).toMatchObject({
      name: 'My model',
      contextWindow: 8192,
      notes: 'My settings',
      capabilities: expected
    })
    const rows = dbh.db.select().from(userModelTable).all()
    expect(rows).toHaveLength(5)
    for (const row of rows.filter((row) => row.id !== saved.id)) expect(row.capabilities, row.id).toEqual([])
  })

  it('ignores vision hints for non-Ollama providers', () => {
    dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI')).run()
    const model = modelRow('openai', 'local:latest')
    dbh.db.insert(userModelTable).values(model).run()
    modelService.reconcileForProvider('openai', { toAdd: [], toRemove: [], ollamaVisionIds: [model.id] })
    expect(modelService.getByKey('openai', model.modelId).capabilities).toEqual([])
  })

  it('only removes the requested non-default OpenRouter Decisions row', () => {
    const providerId = 'renamed'
    dbh.db
      .insert(userProviderTable)
      .values([
        { ...providerRow(providerId, providerId), presetProviderId: 'openrouter' },
        providerRow('compatible', 'Compatible')
      ])
      .run()
    const legacy = modelRow(providerId, 'TypeSafe/JEV-1.13', { presetModelId: null })
    const pinned = modelRow(providerId, '~typesafe/jev-latest')
    const compatible = modelRow('compatible', legacy.modelId)
    const router = modelRow(providerId, 'typesafe/jev-router')
    const custom = modelRow(providerId, 'custom', { isEnabled: false })
    dbh.db.insert(userModelTable).values([legacy, pinned, compatible, router, custom]).run()
    vi.mocked(application.get('PreferenceService').get).mockImplementation((key) =>
      key === 'chat.default_model_id' ? pinned.id : null
    )
    const stored = () => dbh.db.select().from(userModelTable).orderBy(userModelTable.id).all()
    const before = stored()
    expect(modelService.getByKey('compatible', legacy.modelId).isEnabled).toBe(true)
    const remaining = modelService.reconcileForProvider(providerId, {
      toAdd: [],
      toRemove: [legacy.id, pinned.id, router.id, custom.id]
    })
    modelService.reconcileForProvider('compatible', { toAdd: [], toRemove: [compatible.id] })
    expect(stored()).toEqual(before.filter((row) => row.id !== legacy.id))
    expect(remaining.map((m) => m.id).sort()).toEqual([pinned.id, router.id, custom.id].sort())
  })

  it.each(['comfyui', 'ollama', 'openai'])(
    'preserves custom %s models during reconcile but allows explicit deletion',
    (providerId) => {
      dbh.db.insert(userProviderTable).values(providerRow(providerId, providerId)).run()
      const id = createUniqueModelId(providerId, 'saved-model')
      dbh.db
        .insert(userModelTable)
        .values(modelRow(providerId, 'saved-model', { id }))
        .run()
      const remaining = modelService.reconcileForProvider(providerId, { toAdd: [], toRemove: [id] })
      expect(remaining.map((model) => model.id)).toEqual([id])
      modelService.delete(providerId, 'saved-model')
      expect(dbh.db.select().from(userModelTable).all()).toEqual([])
    }
  )

  it('publishes model membership and affected session effects when reconcile deletes a session override model', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    const targetModelId = createUniqueModelId('openai', 'gpt-4o')
    const siblingModelId = createUniqueModelId('openai', 'gpt-4o-mini')
    // The override target must be preset-backed: reconcile removals only delete
    // managed-list rows, not fully custom ones.
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('openai', 'gpt-4o', { id: targetModelId, name: 'GPT-4o', presetModelId: 'gpt-4o' }),
        modelRow('openai', 'gpt-4o-mini', { id: siblingModelId, name: 'GPT-4o mini' })
      ])
    await dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-reconcile-fx', name: 'W', path: '/tmp/ws-reconcile-fx', orderKey: 'a0' })
    await dbh.db.insert(agentSessionTable).values([
      {
        id: 'session-reconcile-target',
        name: '',
        workspaceId: 'ws-reconcile-fx',
        model: targetModelId,
        orderKey: 'a0'
      },
      {
        id: 'session-reconcile-sibling',
        name: '',
        workspaceId: 'ws-reconcile-fx',
        model: siblingModelId,
        orderKey: 'a1'
      }
    ])
    notifyDataApiDataChangeMock.mockClear()

    modelService.reconcileForProvider('openai', { toAdd: [], toRemove: [targetModelId] })

    // Call 1 is the pin purge; call 2 carries the model removal and the
    // FK-cleared session overrides so every window refetches.
    expect(notifyDataApiDataChangeMock).toHaveBeenNthCalledWith(1, [{ endpoint: '/pins', kind: 'membership' }])
    expect(notifyDataApiDataChangeMock).toHaveBeenNthCalledWith(2, [
      { endpoint: '/models', kind: 'membership', entityIds: [targetModelId] },
      { endpoint: '/agent-sessions/:sessionId', entityIds: ['session-reconcile-target'] }
    ])
    const [session] = await dbh.db
      .select()
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, 'session-reconcile-target'))
    expect(session.model).toBeNull()
  })

  it('removes only the target provider rows, purges their pins, and chunks large inserts', async () => {
    // T2: service-level coverage for the atomic reconcile path. The renderer
    // test (T6 in usePullReconcileSubmit.test.ts) covers the aggregation
    // contract; this test pins the DB-side guarantees: cross-provider
    // isolation, pin cascade on remove, and per-INSERT chunking inside the
    // single transaction.
    await dbh.db
      .insert(userProviderTable)
      .values([providerRow('openai', 'OpenAI'), providerRow('anthropic', 'Anthropic')])

    const openaiGpt4o = createUniqueModelId('openai', 'gpt-4o')
    const openaiGpt4oMini = createUniqueModelId('openai', 'gpt-4o-mini')
    const anthropicClaude = createUniqueModelId('anthropic', 'claude-3-5-sonnet')
    await dbh.db
      .insert(userModelTable)
      .values([
        modelRow('openai', 'gpt-4o', { id: openaiGpt4o, presetModelId: 'gpt-4o' }),
        modelRow('openai', 'gpt-4o-mini', { id: openaiGpt4oMini }),
        modelRow('anthropic', 'claude-3-5-sonnet', { id: anthropicClaude })
      ])

    pinService.pin({ entityType: 'model', entityId: openaiGpt4o })
    pinService.pin({ entityType: 'model', entityId: anthropicClaude })

    // Cross MODELS_RECONCILE per-INSERT chunk size of 500 (use 600).
    const toAdd = Array.from({ length: 600 }, (_, index) => ({
      dto: {
        providerId: 'openai',
        modelId: `bulk-model-${index}`,
        name: `Bulk Model ${index}`
      } as const,
      registryData: undefined
    }))

    const result = modelService.reconcileForProvider('openai', {
      toAdd,
      toRemove: [openaiGpt4o]
    })

    // openai: old gpt-4o-mini + 600 new = 601 rows; gpt-4o is gone.
    expect(result.length).toBe(601)
    expect(result.find((m) => m.id === openaiGpt4o)).toBeUndefined()
    expect(result.find((m) => m.id === openaiGpt4oMini)).toBeDefined()
    expect(result.filter((m) => m.id.startsWith('openai::bulk-model-')).length).toBe(600)

    // anthropic untouched by the openai reconcile.
    const anthropicRows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.providerId, 'anthropic'))
    expect(anthropicRows.map((r) => r.id)).toEqual([anthropicClaude])

    // Pin for the removed openai model is gone; pin for anthropic survives.
    const remainingPins = await dbh.db.select().from(pinTable).where(eq(pinTable.entityType, 'model'))
    expect(remainingPins.map((p) => p.entityId).sort()).toEqual([anthropicClaude].sort())

    // Inserted rows have strictly-increasing order keys across chunk boundaries.
    const bulkRows = result.filter((m) => m.id.startsWith('openai::bulk-model-'))
    const bulkOrderKeys = await dbh.db
      .select()
      .from(userModelTable)
      .where(or(...bulkRows.map((m) => and(eq(userModelTable.providerId, 'openai'), eq(userModelTable.id, m.id))!)))
    const sortedKeys = bulkOrderKeys.map((r) => r.orderKey).sort()
    expect(new Set(sortedKeys).size).toBe(sortedKeys.length)
  })

  it('chunks large removal filters and deletes', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))

    const rows = Array.from({ length: 600 }, (_, index) =>
      modelRow('openai', `managed-model-${index}`, {
        id: createUniqueModelId('openai', `managed-model-${index}`),
        presetModelId: `managed-model-${index}`
      })
    )
    for (let i = 0; i < rows.length; i += 25) {
      await dbh.db.insert(userModelTable).values(rows.slice(i, i + 25))
    }

    const firstPin = pinService.pin({ entityType: 'model', entityId: rows[0].id })
    const lastPin = pinService.pin({ entityType: 'model', entityId: rows[rows.length - 1].id })

    const result = modelService.reconcileForProvider('openai', {
      toAdd: [],
      toRemove: rows.map((row) => row.id)
    })

    const remainingRows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.providerId, 'openai'))
    const pins = await dbh.db.select().from(pinTable)

    expect(result).toHaveLength(0)
    expect(remainingRows).toHaveLength(0)
    expect(pins.find((pin) => pin.id === firstPin.id)).toBeUndefined()
    expect(pins.find((pin) => pin.id === lastPin.id)).toBeUndefined()
  })

  it('removes preset-backed models during reconcile', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    const gpt4o = createUniqueModelId('openai', 'gpt-4o')
    await dbh.db.insert(userModelTable).values(
      modelRow('openai', 'gpt-4o', {
        id: gpt4o,
        presetModelId: 'gpt-4o',
        name: 'GPT-4o',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
        isDeprecated: false
      })
    )

    const result = modelService.reconcileForProvider('openai', {
      toAdd: [],
      toRemove: [gpt4o]
    })

    expect(result.map((model) => model.id)).toEqual([])
    const rows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, gpt4o))
    expect(rows).toHaveLength(0)
  })

  it('does not remove custom models during reconcile', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    const customModelId = createUniqueModelId('openai', 'custom-model')
    await dbh.db.insert(userModelTable).values(
      modelRow('openai', 'custom-model', {
        id: customModelId,
        presetModelId: null,
        name: 'Custom Model'
      })
    )

    const result = modelService.reconcileForProvider('openai', {
      toAdd: [],
      toRemove: [customModelId]
    })

    expect(result.map((model) => model.id)).toEqual([customModelId])
    const rows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, customModelId))
    expect(rows).toHaveLength(1)
  })

  it('does not remove the managed CherryAI default model during reconcile', async () => {
    await dbh.db.insert(userProviderTable).values(providerRow(CHERRYAI_PROVIDER_ID, 'CherryAI'))
    await dbh.db.insert(userModelTable).values(
      modelRow(CHERRYAI_PROVIDER_ID, CHERRYAI_DEFAULT_MODEL_ID, {
        id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
        name: CHERRYAI_DEFAULT_MODEL_ID
      })
    )
    const pin = pinService.pin({ entityType: 'model', entityId: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID })

    const result = modelService.reconcileForProvider(CHERRYAI_PROVIDER_ID, {
      toAdd: [],
      toRemove: [CHERRYAI_DEFAULT_UNIQUE_MODEL_ID]
    })

    expect(result.map((model) => model.id)).toEqual([CHERRYAI_DEFAULT_UNIQUE_MODEL_ID])
    const rows = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, CHERRYAI_DEFAULT_UNIQUE_MODEL_ID))
    const pins = await dbh.db.select().from(pinTable).where(eq(pinTable.id, pin.id))
    expect(rows).toHaveLength(1)
    expect(pins).toHaveLength(1)
  })

  it('does not remove models set as user defaults (chat / quick-assistant / translate)', async () => {
    const modelId = 'openai::gpt-4o'
    await dbh.db.insert(userProviderTable).values(providerRow('openai', 'OpenAI'))
    await dbh.db.insert(userModelTable).values(modelRow('openai', 'gpt-4o', { id: modelId, name: 'gpt-4o' }))

    const preferenceService = application.get('PreferenceService')
    vi.mocked(preferenceService.get).mockImplementation((key: string) => {
      if (key === 'chat.default_model_id') return modelId
      return null
    })

    const result = modelService.reconcileForProvider('openai', {
      toAdd: [],
      toRemove: [modelId]
    })

    expect(result.map((m) => m.id)).toEqual([modelId])
    const rows = await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, modelId))
    expect(rows).toHaveLength(1)
  })
})

describe('local chat model registration', () => {
  const dbh = setupTestDatabase()
  const providerId = LOCAL_LLM_PROVIDER_ID
  const first = {
    bundleId: 'lfm2.5-1.2b-q4_k_m',
    name: 'Installed',
    group: 'Original',
    contextWindow: 4096,
    inputModalities: ['text'] as const
  }
  afterEach(() => {
    modelService.syncLocalChatModels([])
  })

  it.each([first.bundleId, 'dynamic-chat'])(
    'preserves preferences across removal, reinstallation and upgrade of %s',
    (bundleId) => {
      const seeder = new LocalModelSeeder()
      seeder.run(dbh.db)
      const model = { ...first, bundleId }
      const id = localLlmUniqueModelId(bundleId)
      const row = () => dbh.db.select().from(userModelTable).where(eq(userModelTable.id, id)).get()!
      modelService.syncLocalChatModels([model])
      expect(modelService.list({ providerId, enabled: true })).toMatchObject([{ id, contextWindow: 4096 }])
      const orderKey = row().orderKey
      modelService.update(providerId, bundleId, { name: 'Mine', group: 'My group', isEnabled: false })
      modelService.syncLocalChatModels([])
      expect(modelService.list({ providerId })).toEqual([])
      expect(modelService.findByIdTx(dbh.db, id)).toBeNull()
      expect(() => modelService.getByKey(providerId, bundleId)).toThrow()
      expect(row()).toMatchObject({ isEnabled: false, name: 'Mine' })
      const next = {
        ...model,
        contextWindow: 8192,
        inputModalities: ['text', 'image'] as const,
        thinkingToggle: true,
        functionCall: true
      }
      modelService.syncLocalChatModels([next])
      seeder.run(dbh.db)
      expect(modelService.list({ providerId, enabled: true })).toEqual([])
      expect(modelService.list({ providerId })).toMatchObject([
        {
          id,
          isEnabled: false,
          name: 'Mine',
          group: 'My group',
          contextWindow: 8192,
          inputModalities: ['text', 'image']
        }
      ])
      expect(row()).toMatchObject({ orderKey, reasoning: { controls: [{ kind: 'toggle', default: false }] } })
      expect(row().capabilities).toContain(MODEL_CAPABILITY.FUNCTION_CALL)
      expect(row().capabilities).toContain(MODEL_CAPABILITY.IMAGE_RECOGNITION)
      expect(modelService.syncLocalChatModels([next])).toBe(false)
      modelService.update(providerId, bundleId, { isEnabled: true })
      modelService.syncLocalChatModels([])
      expect(row().isEnabled).toBe(true)
      modelService.syncLocalChatModels([model])
      expect(modelService.getByKey(providerId, bundleId)).toMatchObject({ isEnabled: true, contextWindow: 4096 })
      expect(row().reasoning).toBeNull()
      expect(row().capabilities).not.toContain(MODEL_CAPABILITY.FUNCTION_CALL)
      expect(row().capabilities).not.toContain(MODEL_CAPABILITY.IMAGE_RECOGNITION)
    }
  )

  it('projects runtime selectableEfforts for thinking-toggle local models without querying the cloud registry', () => {
    const seeder = new LocalModelSeeder()
    seeder.run(dbh.db)

    const thinkingModelId = 'qwen3.6-35b-a3b-iq4_xs'
    const plainModelId = 'lfm2.5-1.2b-q4_k_m'
    modelService.syncLocalChatModels([
      {
        bundleId: thinkingModelId,
        name: 'Qwen3.6 35B A3B',
        group: 'Qwen',
        contextWindow: 262_144,
        inputModalities: ['text', 'image', 'video'],
        thinkingToggle: true
      },
      {
        bundleId: plainModelId,
        name: 'LFM2.5-1.2B-Instruct',
        group: 'LiquidAI',
        contextWindow: 32_768,
        inputModalities: ['text']
      }
    ])

    resolveModelMock.mockClear()

    const listed = modelService.list({ providerId })
    const thinkingFromList = listed.find((model) => model.apiModelId === thinkingModelId)!
    const plainFromList = listed.find((model) => model.apiModelId === plainModelId)!
    const thinkingFromGetByKey = modelService.getByKey(providerId, thinkingModelId)
    const thinkingFromFindById = modelService.findByIdTx(dbh.db, localLlmUniqueModelId(thinkingModelId))!

    for (const model of [thinkingFromList, thinkingFromGetByKey, thinkingFromFindById]) {
      expect(model.reasoning).toMatchObject({
        controls: [{ kind: 'toggle', default: false }],
        selectableEfforts: ['none', 'auto']
      })
      expect(deriveThinkingOptions(model)).toEqual(['default', 'none', 'auto'])
    }

    const wire = REASONING_FORMAT_PROFILES['openai-chat'].wire
    expect(
      resolveReasoningInvocation({ selection: 'auto', model: thinkingFromList, profile: wire }).emissions
    ).toContainEqual({ target: 'reasoningEffort', value: 'medium' })
    expect(
      resolveReasoningInvocation({ selection: 'none', model: thinkingFromList, profile: wire }).emissions
    ).toContainEqual({ target: 'reasoningEffort', value: 'none' })
    expect(
      resolveReasoningInvocation({ selection: 'default', model: thinkingFromList, profile: wire }).emissions
    ).toEqual([])

    expect(plainFromList.reasoning).toBeUndefined()
    expect(deriveThinkingOptions(plainFromList)).toBeUndefined()
    expect(resolveModelMock).not.toHaveBeenCalled()

    // Persisted user defaultEffort survives runtime projection.
    dbh.db
      .update(userModelTable)
      .set({ reasoning: { controls: [{ kind: 'toggle', default: false }], defaultEffort: 'auto' } })
      .where(eq(userModelTable.id, localLlmUniqueModelId(thinkingModelId)))
      .run()
    expect(modelService.getByKey(providerId, thinkingModelId).reasoning).toMatchObject({
      controls: [{ kind: 'toggle', default: false }],
      selectableEfforts: ['none', 'auto'],
      defaultEffort: 'auto'
    })
  })
})

describe('ModelService multi-endpoint reasoning summary projection', () => {
  const dbh = setupTestDatabase()

  it('passes model row.endpointTypes to resolveModel so summaryOptions matches the active endpoint', () => {
    const providerId = 'custom-multi-summary'
    const customModelId = 'my-responses-reasoner'
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: null,
        name: 'Custom Multi',
        orderKey: generateOrderKeyBetween(null, null),
        defaultChatEndpoint: 'openai-chat-completions',
        endpointConfigs: {
          'openai-chat-completions': { baseUrl: 'https://relay.example.com/v1' },
          'openai-responses': {
            baseUrl: 'https://relay.example.com/v1',
            dialect: { reasoningSummary: true }
          }
        }
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values(
        modelRow(providerId, customModelId, {
          endpointTypes: ['openai-responses'],
          capabilities: [MODEL_CAPABILITY.REASONING],
          reasoning: {
            controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }]
          }
        })
      )
      .run()

    resolveModelMock.mockImplementation((providerContext, modelId, modelEndpointTypes) =>
      actualProviderRegistryServiceRef.current!.resolveModel(providerContext, modelId, modelEndpointTypes)
    )

    const listed = modelService.list({ providerId })
    const fetched = modelService.getByKey(providerId, customModelId)

    expect(listed[0]?.reasoning?.summaryOptions).toEqual(['auto', 'concise', 'detailed'])
    expect(fetched.reasoning?.summaryOptions).toEqual(['auto', 'concise', 'detailed'])
    expect(resolveModelMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: providerId, defaultChatEndpoint: 'openai-chat-completions' }),
      customModelId,
      ['openai-responses']
    )
  })

  it('passes preset-backed row.endpointTypes to resolveModel so summaryOptions matches the active endpoint', () => {
    const providerId = 'custom-multi-preset-summary'
    const presetModelId = 'o3'
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: null,
        name: 'Custom Multi Preset',
        orderKey: generateOrderKeyBetween(null, null),
        defaultChatEndpoint: 'openai-chat-completions',
        endpointConfigs: {
          'openai-chat-completions': { baseUrl: 'https://relay.example.com/v1' },
          'openai-responses': {
            baseUrl: 'https://relay.example.com/v1',
            dialect: { reasoningSummary: true }
          }
        }
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values(
        modelRow(providerId, presetModelId, {
          presetModelId,
          endpointTypes: ['openai-responses']
        })
      )
      .run()

    resolveModelMock.mockImplementation((providerContext, modelId, modelEndpointTypes) => {
      const actual = actualProviderRegistryServiceRef.current!.resolveModel(
        providerContext,
        modelId,
        modelEndpointTypes
      )
      return {
        ...actual,
        presetModel: actual.presetModel ?? {
          id: presetModelId,
          name: presetModelId,
          capabilities: [MODEL_CAPABILITY.REASONING],
          reasoning: { controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }] }
        }
      }
    })

    const listed = modelService.list({ providerId })
    const fetched = modelService.getByKey(providerId, presetModelId)

    expect(listed[0]?.reasoning?.summaryOptions).toEqual(['auto', 'concise', 'detailed'])
    expect(fetched.reasoning?.summaryOptions).toEqual(['auto', 'concise', 'detailed'])
    expect(resolveModelMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: providerId, defaultChatEndpoint: 'openai-chat-completions' }),
      presetModelId,
      ['openai-responses']
    )
  })
})
