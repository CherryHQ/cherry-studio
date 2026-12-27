/**
 * Tests for ProviderRegistryService.
 * Uses setupTestDatabase() per CLAUDE.md testing guidelines.
 */

import { readFileSync } from 'node:fs'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { REASONING_FORMAT_PROFILES } from '@cherrystudio/provider-registry'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { providerService } from '@data/services/ProviderService'
import { generateOrderKeyBetween } from '@data/services/utils/orderKey'
import { encodeReasoningInvocation, resolveReasoningInvocation } from '@main/ai/utils/reasoningSerializers'
import { createUniqueModelId } from '@shared/data/types/model'
import { isGenerateImageModel } from '@shared/utils/model'
import { computeLanguageCost, createAiUsagePricingSnapshot } from '@shared/utils/usagePricing'

import { mockMainLoggerService } from '../../../../../tests/__mocks__/MainLoggerService'

// ─────────────────────────────────────────────────────────────────────────────
// Mocks
// ─────────────────────────────────────────────────────────────────────────────

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

// Mock provider-registry/node — include RegistryLoader that delegates to mocked readers
vi.mock('@cherrystudio/provider-registry/node', async () => {
  const { normalizeModelId } = await vi.importActual<Record<string, unknown>>('@cherrystudio/provider-registry')
  const normalize = normalizeModelId as (id: string) => string

  const readModelRegistry = vi.fn()
  const readProviderModelRegistry = vi.fn()
  const readProviderRegistry = vi.fn()

  class RegistryLoader {
    private paths: { models: string; providers: string; providerModels: string }
    private cachedModels: any[] | null = null
    private cachedProviders: any[] | null = null
    private cachedProviderModels: any[] | null = null
    private ver: string | null = null
    private modelById: Map<string, any> | null = null
    private modelByNormId: Map<string, any> | null = null
    private overrideByKey: Map<string, any> | null = null
    private overrideByNormKey: Map<string, any> | null = null
    private overrideByApiKey: Map<string, any> | null = null
    private overrideByNormApiKey: Map<string, any> | null = null

    constructor(paths: { models: string; providers: string; providerModels: string }) {
      this.paths = paths
    }
    loadModels() {
      if (this.cachedModels) return this.cachedModels
      const d = readModelRegistry(this.paths.models)
      this.cachedModels = d.models ?? []
      this.ver = d.version
      this.modelById = new Map()
      this.modelByNormId = new Map()
      for (const m of this.cachedModels!) {
        this.modelById.set(m.id, m)
        const nid = normalize(m.id)
        if (!this.modelByNormId.has(nid)) this.modelByNormId.set(nid, m)
      }
      return this.cachedModels
    }
    loadProviders() {
      if (this.cachedProviders) return this.cachedProviders
      const d = readProviderRegistry(this.paths.providers)
      this.cachedProviders = d.providers ?? []
      return this.cachedProviders
    }
    loadProviderModels() {
      if (this.cachedProviderModels) return this.cachedProviderModels
      const d = readProviderModelRegistry(this.paths.providerModels)
      this.cachedProviderModels = d.overrides ?? []
      this.overrideByKey = new Map()
      this.overrideByNormKey = new Map()
      this.overrideByApiKey = new Map()
      this.overrideByNormApiKey = new Map()
      for (const pm of this.cachedProviderModels!) {
        this.overrideByKey.set(`${pm.providerId}::${pm.modelId}`, pm)
        const nk = `${pm.providerId}::${normalize(pm.modelId)}`
        if (!this.overrideByNormKey.has(nk)) this.overrideByNormKey.set(nk, pm)
        if (pm.apiModelId) {
          this.overrideByApiKey.set(`${pm.providerId}::${pm.apiModelId}`, pm)
          const ank = `${pm.providerId}::${normalize(pm.apiModelId)}`
          if (!this.overrideByNormApiKey.has(ank)) this.overrideByNormApiKey.set(ank, pm)
        }
      }
      return this.cachedProviderModels
    }
    findModel(modelId: string) {
      this.loadModels()
      return this.modelById!.get(modelId) ?? this.modelByNormId!.get(normalize(modelId)) ?? null
    }
    findOverride(providerId: string, modelId: string) {
      this.loadProviderModels()
      return (
        this.overrideByKey!.get(`${providerId}::${modelId}`) ??
        this.overrideByNormKey!.get(`${providerId}::${normalize(modelId)}`) ??
        this.overrideByApiKey!.get(`${providerId}::${modelId}`) ??
        this.overrideByNormApiKey!.get(`${providerId}::${normalize(modelId)}`) ??
        null
      )
    }
    getOverridesForProvider(providerId: string) {
      this.loadProviderModels()
      return this.cachedProviderModels!.filter((pm: any) => pm.providerId === providerId)
    }
    getModelsVersion() {
      this.loadModels()
      return this.ver!
    }
    getProviderModelsVersion() {
      this.loadProviderModels()
      return '1.0'
    }
    invalidate() {
      this.cachedModels = null
      this.cachedProviders = null
      this.cachedProviderModels = null
    }
  }

  return { readModelRegistry, readProviderModelRegistry, readProviderRegistry, RegistryLoader }
})

vi.mock('../ModelService', () => ({
  modelService: { batchUpsert: vi.fn() }
}))

import {
  readModelRegistry,
  readProviderModelRegistry,
  readProviderRegistry
} from '@cherrystudio/provider-registry/node'

// Must import after mocks are set up
const {
  createCustomModel,
  mergePresetModel,
  projectRuntimeReasoning,
  providerRegistryService,
  resolveReasoningProfileFromRegistry
} = await import('../ProviderRegistryService')

const mockReadModels = vi.mocked(readModelRegistry)
const mockReadProviderModels = vi.mocked(readProviderModelRegistry)
const mockReadProviders = vi.mocked(readProviderRegistry)

function setupRegistryData() {
  mockReadModels.mockReturnValue({
    version: '1.0',
    models: [
      {
        id: 'gpt-4o',
        name: 'GPT-4o',
        capabilities: ['image-recognition', 'function-call'],
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        contextWindow: 128_000,
        maxOutputTokens: 4096
      }
    ]
  })

  mockReadProviderModels.mockReturnValue({
    version: '1.0',
    overrides: [
      {
        providerId: 'openai',
        modelId: 'gpt-4o'
      }
    ]
  })

  mockReadProviders.mockReturnValue({
    version: '1.0',
    providers: [
      {
        id: 'openai',
        name: 'OpenAI',
        endpointConfigs: {
          'openai-chat-completions': {
            baseUrl: 'https://api.openai.com/v1'
          }
        },
        defaultChatEndpoint: 'openai-chat-completions',
        metadata: { website: { official: 'https://openai.com' } }
      }
    ]
  } as ReturnType<typeof readProviderRegistry>)
}

function setupMoonshotRegistryData() {
  mockReadModels.mockReturnValue({
    version: '1.0',
    models: [{ id: 'kimi-k2-7-code', name: 'Kimi K2.7 Code', capabilities: ['reasoning'] }]
  })

  mockReadProviderModels.mockReturnValue({
    version: '1.0',
    overrides: [
      {
        providerId: 'moonshot',
        modelId: 'kimi-k2-7-code',
        apiModelId: 'kimi-k2.7-code',
        parameterSupport: {
          temperature: { supported: false },
          topP: { supported: false }
        }
      }
    ]
  })

  mockReadProviders.mockReturnValue({
    version: '1.0',
    providers: [
      {
        id: 'moonshot',
        name: 'Moonshot AI',
        endpointConfigs: {
          'openai-chat-completions': { baseUrl: 'https://api.moonshot.cn/v1' }
        },
        defaultChatEndpoint: 'openai-chat-completions'
      }
    ]
  } as ReturnType<typeof readProviderRegistry>)
}

function clearServiceCache() {
  providerRegistryService.clearCache()
}

it('keeps cached tokens free for the generated Gateway Flash offer', () => {
  const models = JSON.parse(
    readFileSync(new URL('../../../../../packages/provider-registry/data/models.json', import.meta.url), 'utf8')
  ) as ReturnType<typeof readModelRegistry>
  const offers = JSON.parse(
    readFileSync(
      new URL('../../../../../packages/provider-registry/data/provider-models.json', import.meta.url),
      'utf8'
    )
  ) as ReturnType<typeof readProviderModelRegistry>
  const preset = models.models.find((model) => model.id === 'minimax-m3-1-flash')
  const offer = offers.overrides.find(
    (row) => row.providerId === 'gateway' && row.apiModelId === 'minimax/minimax-m3.1-flash'
  )
  if (!preset || !offer) throw new Error('Missing generated Gateway Flash offer')
  const model = mergePresetModel(preset, offer, 'gateway')
  const pricing = createAiUsagePricingSnapshot(model.pricing)
  if (!pricing) throw new Error('Missing Gateway Flash pricing')
  expect(
    computeLanguageCost(
      { inputTokens: 100_000, outputTokens: 0, inputTokenDetails: { cacheReadTokens: 100_000 } },
      pricing
    )?.cost
  ).toBe(0)
})

describe('ProviderRegistryService', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    vi.clearAllMocks()
    clearServiceCache()
    MockMainDbServiceUtils.setDb(dbh.db)
  })

  it('uses the row default on the Gemini wire while catalog controls remain authoritative', () => {
    const readGeneratedRegistry = <T>(filename: string): T =>
      JSON.parse(
        readFileSync(new URL(`../../../../../packages/provider-registry/data/${filename}`, import.meta.url), 'utf8')
      ) as T
    mockReadModels.mockReturnValue(readGeneratedRegistry<ReturnType<typeof readModelRegistry>>('models.json'))
    mockReadProviderModels.mockReturnValue(
      readGeneratedRegistry<ReturnType<typeof readProviderModelRegistry>>('provider-models.json')
    )
    mockReadProviders.mockReturnValue(readGeneratedRegistry<ReturnType<typeof readProviderRegistry>>('providers.json'))
    const model = providerRegistryService
      .listProviderRegistryModels({ providerId: 'vertexai' })
      .find((model) => model.presetModelId === 'gemini-4-carbon')!
    expect(model).toBeDefined()
    const saved = {
      ...model,
      userDefaultReasoningEffort: 'high' as const,
      reasoning: { ...model.reasoning!, controls: [{ kind: 'toggle' as const }], defaultEffort: 'high' as const }
    }
    const profile = providerRegistryService.resolveReasoningProfile(
      { id: 'vertexai', defaultChatEndpoint: 'google-generate-content' },
      saved
    )
    expect(profile.support?.controls).toEqual(model.reasoning?.controls)
    expect(profile.support?.defaultEffort).toBe('high')
    const invocationModel = { ...saved, reasoning: projectRuntimeReasoning(profile.support!, profile.wire) }
    expect(
      encodeReasoningInvocation(
        resolveReasoningInvocation({ model: invocationModel, selection: 'default', profile: profile.wire })
      )
    ).toEqual({ thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' } })
    const original = providerRegistryService.resolveReasoningProfile(
      { id: 'vertexai', defaultChatEndpoint: 'google-generate-content' },
      model
    )
    expect(
      encodeReasoningInvocation(resolveReasoningInvocation({ model, selection: 'default', profile: original.wire }))
    ).toEqual({})
  })

  it('lists MiMo presets using dotted wire identities and canonical preset links', () => {
    const readGeneratedRegistry = <T>(filename: string): T =>
      JSON.parse(
        readFileSync(new URL(`../../../../../packages/provider-registry/data/${filename}`, import.meta.url), 'utf8')
      ) as T
    mockReadModels.mockReturnValue(readGeneratedRegistry<ReturnType<typeof readModelRegistry>>('models.json'))
    mockReadProviderModels.mockReturnValue(
      readGeneratedRegistry<ReturnType<typeof readProviderModelRegistry>>('provider-models.json')
    )
    mockReadProviders.mockReturnValue(readGeneratedRegistry<ReturnType<typeof readProviderRegistry>>('providers.json'))

    const models = providerRegistryService.listProviderRegistryModels({ providerId: 'mimo' })

    for (const [presetModelId, apiModelId] of [
      ['mimo-v2-5', 'mimo-v2.5'],
      ['mimo-v2-5-pro', 'mimo-v2.5-pro'],
      ['mimo-v2-5-pro-ultraspeed', 'mimo-v2.5-pro-ultraspeed'],
      ['mimo-v2-6-flash', 'mimo-v2.6-flash'],
      ['mimo-v2-6-pro', 'mimo-v2.6-pro'],
      ['mimo-v2-6-pro-ultraspeed', 'mimo-v2.6-pro-ultraspeed']
    ]) {
      expect(models.find((model) => model.presetModelId === presetModelId)).toMatchObject({
        id: `mimo::${apiModelId}`,
        apiModelId,
        presetModelId
      })
    }
  })

  function listGeneratedOffers(providerId: string) {
    const dataPath = new URL('../../../../../packages/provider-registry/data/', import.meta.url)
    const readCatalog = (filename: string) => JSON.parse(readFileSync(new URL(filename, dataPath), 'utf8'))
    mockReadModels.mockReturnValue(readCatalog('models.json'))
    mockReadProviderModels.mockReturnValue(readCatalog('provider-models.json'))
    mockReadProviders.mockReturnValue(readCatalog('providers.json'))

    return providerRegistryService.listProviderRegistryModels({ providerId })
  }

  it('keeps cached input free on a free OpenRouter offer with a paid base model', () => {
    const model = listGeneratedOffers('openrouter').find(
      ({ apiModelId }) => apiModelId === 'particle-ai/particle-1:free'
    )
    const pricing = createAiUsagePricingSnapshot(model?.pricing)
    if (!pricing) throw new Error('Missing free Particle pricing')
    expect(
      computeLanguageCost({ inputTokens: 100, outputTokens: 10, inputTokenDetails: { cacheReadTokens: 80 } }, pricing)
        ?.cost
    ).toBe(0)
  })

  it('keeps PPIO GLM-4.6V estimates in CNY when the base has USD cache rates', () => {
    const model = listGeneratedOffers('ppio').find(({ apiModelId }) => apiModelId === 'zai-org/glm-4.6v')
    const pricing = createAiUsagePricingSnapshot(model?.pricing)
    if (!pricing) throw new Error('Missing PPIO GLM-4.6V pricing')
    expect(pricing.currency).toBe('CNY')
    expect(computeLanguageCost({ inputTokens: 1000, outputTokens: 1000 }, pricing)?.cost).toBeCloseTo(0.008, 12)
  })

  it('bounds the inherited Fireworks prompt limit by the served context window', () => {
    const model = listGeneratedOffers('fireworks').find(
      ({ apiModelId }) => apiModelId === 'accounts/fireworks/models/qwen3p8-max'
    )
    if (!model?.contextWindow) throw new Error('Missing Fireworks Qwen3.8 Max context window')
    expect(model.maxInputTokens).toBeLessThanOrEqual(model.contextWindow)
  })

  it('distinguishes the three CherryIN DeepSeek V3.2 routes in model pickers', () => {
    const models = listGeneratedOffers('cherryin')
    const names = ['deepseek/deepseek-v3.2', 'deepseek/deepseek-v3.2(free)', 'agent/deepseek-v3.2(free)'].map(
      (id) => models.find(({ apiModelId }) => apiModelId === id)?.name
    )
    expect(names).toEqual(['DeepSeek V3.2', 'DeepSeek V3.2 (Free)', 'DeepSeek V3.2 (Free, Agent)'])
  })

  it('projects CherryIN exact prices and endpoints into the selectable models', () => {
    const models = listGeneratedOffers('cherryin')
    const flashImage = models.find(({ apiModelId }) => apiModelId === 'google/gemini-2.5-flash-image')!
    expect(flashImage).toMatchObject({ contextWindow: 32_768, maxOutputTokens: 32_768 })
    expect(flashImage.capabilities).toContain('image-generation')
    expect(flashImage.capabilities).not.toContain('reasoning')
    expect(flashImage.reasoning).toBeUndefined()
    const qwen4Max = models.find(({ apiModelId }) => apiModelId === 'qwen/qwen4-max')!
    expect(qwen4Max).toMatchObject({
      contextWindow: 1_000_000,
      endpointTypes: ['openai-chat-completions', 'anthropic-messages']
    })
    for (const [endpoint, off, high] of [
      ['openai-chat-completions', { enable_thinking: false }, { enable_thinking: true, reasoningEffort: 'high' }],
      ['anthropic-messages', { thinking: { type: 'disabled' } }, { effort: 'high' }]
    ] as const) {
      const profile = providerRegistryService.resolveReasoningProfile(
        { id: 'cherryin', presetProviderId: 'cherryin', defaultChatEndpoint: endpoint },
        qwen4Max,
        endpoint
      )
      const model = { ...qwen4Max, reasoning: projectRuntimeReasoning(profile.support!, profile.wire) }
      expect(
        encodeReasoningInvocation(resolveReasoningInvocation({ model, selection: 'none', profile: profile.wire }))
      ).toEqual(off)
      expect(
        encodeReasoningInvocation(resolveReasoningInvocation({ model, selection: 'high', profile: profile.wire }))
      ).toEqual(high)
    }
    expect(models.find(({ apiModelId }) => apiModelId === 'deepseek/deepseek-v3.2(free)')?.pricing?.input).toEqual({
      currency: 'USD',
      perMillionTokens: 0
    })
    for (const id of ['deepseek/deepseek-v3.2', 'qwen/qwen3.5-9b']) {
      expect(models.find(({ apiModelId }) => apiModelId === id)?.pricing).toMatchObject({
        input: { perMillionTokens: null },
        output: { perMillionTokens: null },
        cacheRead: { perMillionTokens: null }
      })
    }
    expect(models.find(({ apiModelId }) => apiModelId === 'qwen/z-image-turbo')?.pricing?.perImage).toMatchObject({
      price: 0.013698630137,
      unit: 'image'
    })
    for (const [version, contextWindow] of [
      ['4', 200_000],
      ['4.5', 200_000],
      ['4.6', 1_000_000]
    ] as const) {
      expect(models.find(({ apiModelId }) => apiModelId === `anthropic/claude-sonnet-${version}`)?.contextWindow).toBe(
        contextWindow
      )
    }
    expect(models.find(({ apiModelId }) => apiModelId === 'x-ai/grok-4.5')?.contextWindow).toBe(1_000_000)
    expect(models.find(({ apiModelId }) => apiModelId === 'x-ai/grok-4.7')?.contextWindow).toBe(524_288)
    for (const id of ['qwen/qwen3.8-max', 'agent/qwen3.8-max']) {
      expect(models.find(({ apiModelId }) => apiModelId === id)).toMatchObject({
        inputModalities: ['text', 'image', 'video'],
        capabilities: expect.arrayContaining(['image-recognition', 'video-recognition'])
      })
    }
    const imageTokenPricing = models.find(({ apiModelId }) => apiModelId === 'openai/gpt-image-2')?.pricing
    expect(imageTokenPricing?.input.perMillionTokens).toBeNull()
    expect(imageTokenPricing?.output.perMillionTokens).toBeNull()
    expect(imageTokenPricing?.cacheRead?.perMillionTokens).toBeNull()
    expect(imageTokenPricing?.perImage).toBeUndefined()
  })

  describe('createCustomModel', () => {
    it('exposes Qwen 3.8 Flash Next effort tiers for a compatible custom provider', () => {
      const model = createCustomModel('strata', 'qwen3.8-flash-next')

      expect(model.reasoning?.selectableEfforts).toEqual(['low', 'medium', 'xhigh'])
    })

    it('does not infer image capability from an unknown model id', () => {
      const model = createCustomModel('openrouter', 'openai/gpt-99-image-foo')

      expect(model.capabilities).toEqual([])
      expect(model.inputModalities).toBeUndefined()
      expect(model.outputModalities).toBeUndefined()
    })
  })

  describe('getProviderPreset', () => {
    it('returns only the requested registry fields', () => {
      setupRegistryData()
      const preset = providerRegistryService.getProviderPreset('openai', ['endpointConfigs'])

      expect(preset.endpointConfigs?.['openai-chat-completions']?.baseUrl).toBe('https://api.openai.com/v1')
      expect(preset).not.toHaveProperty('models')
    })

    it('resolves a custom provider through presetProviderId and preserves its model identities', () => {
      setupRegistryData()
      const preset = providerRegistryService.getProviderPreset(
        'my-openai-clone',
        ['endpointConfigs', 'models'],
        'openai'
      )

      expect(preset.endpointConfigs?.['openai-chat-completions']?.baseUrl).toBe('https://api.openai.com/v1')
      expect(preset.models?.map((model) => model.id)).toEqual(['my-openai-clone::gpt-4o'])
      expect(preset.models?.[0].providerId).toBe('my-openai-clone')
    })

    it('uses explicit empty semantics when the requested preset data is unavailable', () => {
      setupRegistryData()

      expect(
        providerRegistryService.getProviderPreset('does-not-exist', ['endpointConfigs', 'models'], 'also-missing')
      ).toEqual({ endpointConfigs: null, models: [] })
    })

    it('treats an explicit null preset id as authoritative custom provenance', () => {
      setupRegistryData()

      expect(providerRegistryService.getProviderPreset('openai', ['endpointConfigs', 'models'], null)).toEqual({
        endpointConfigs: null,
        models: []
      })
    })
  })

  describe('provider-model ownership', () => {
    it('applies Moonshot sampling constraints only through a persisted Moonshot preset identity', async () => {
      setupMoonshotRegistryData()
      await dbh.db.insert(userProviderTable).values([
        {
          providerId: 'moonshot-clone',
          presetProviderId: 'moonshot',
          name: 'Moonshot Clone',
          orderKey: 'a0'
        },
        {
          providerId: 'generic-relay',
          presetProviderId: null,
          name: 'Generic Relay',
          orderKey: 'a1'
        }
      ])

      const linked = providerRegistryService.lookupModel('moonshot-clone', 'kimi-k2.7-code')
      const unrelated = providerRegistryService.lookupModel('generic-relay', 'kimi-k2.7-code')

      expect(linked.registryOverride?.parameterSupport).toMatchObject({
        temperature: { supported: false },
        topP: { supported: false }
      })
      expect(unrelated.registryOverride).toBeNull()
    })
  })

  describe('resolveModels', () => {
    beforeEach(async () => {
      await dbh.db.insert(userProviderTable).values([
        { providerId: 'openai', presetProviderId: 'openai', name: 'OpenAI', orderKey: 'a0' },
        { providerId: 'tokenhub', presetProviderId: 'tokenhub', name: 'TokenHub', orderKey: 'a1' },
        { providerId: 'dashscope', presetProviderId: 'dashscope', name: 'DashScope', orderKey: 'a2' },
        { providerId: 'aws-bedrock', presetProviderId: 'aws-bedrock', name: 'AWS Bedrock', orderKey: 'a3' },
        { providerId: 'ovms', presetProviderId: 'ovms', name: 'OVMS', orderKey: 'a4' }
      ])
    })

    it('should merge raw models with registry data including capabilities and limits', async () => {
      setupRegistryData()

      const models = providerRegistryService.resolveModels('openai', ['gpt-4o'])

      expect(models).toHaveLength(1)
      expect(models[0].name).toBe('GPT-4o')
      expect(models[0].capabilities).toContain('image-recognition')
      expect(models[0].capabilities).toContain('function-call')
      expect(models[0].contextWindow).toBe(128_000)
      expect(models[0].maxOutputTokens).toBe(4096)
    })

    it('merges parameter support and provider pricing overrides into the runtime baseline', () => {
      const model = mergePresetModel(
        {
          id: 'gpt-4o',
          name: 'GPT-4o',
          parameterSupport: {
            temperature: { supported: true },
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
            output: { perMillionTokens: 15 },
            inputTokenTiers: [
              {
                minInputTokens: 272001,
                input: { perMillionTokens: 10 },
                output: { perMillionTokens: 30 }
              }
            ]
          }
        },
        {
          providerId: 'openai',
          modelId: 'gpt-4o',
          parameterSupport: { temperature: { supported: false } },
          pricing: { output: { perMillionTokens: 12 } }
        },
        'openai'
      )

      expect(model.parameterSupport).toMatchObject({
        temperature: { supported: false },
        topP: { supported: true },
        maxTokens: true
      })
      expect(model.pricing).toMatchObject({
        input: { perMillionTokens: 5 },
        output: { perMillionTokens: 12 },
        inputTokenTiers: [
          {
            minInputTokens: 272001,
            input: { perMillionTokens: 10 },
            output: { perMillionTokens: 30 }
          }
        ]
      })
    })

    it('resolves provider-specific input limits within the provider context window', () => {
      const model = mergePresetModel(
        {
          id: 'gpt-6-astra',
          name: 'GPT-6 Astra',
          contextWindow: 1_050_000,
          maxInputTokens: 922_000,
          maxOutputTokens: 128_000
        },
        {
          providerId: 'openai-codex',
          modelId: 'gpt-6-astra',
          limits: { contextWindow: 272_000, maxInputTokens: 144_000 }
        },
        'openai-codex'
      )

      expect(model).toMatchObject({
        contextWindow: 272_000,
        maxInputTokens: 144_000,
        maxOutputTokens: 128_000
      })
    })

    it('projects service tier choices to renderer models without exposing native wire configuration', () => {
      const model = mergePresetModel({ id: 'gpt-oss-120b', name: 'GPT OSS 120B' }, null, 'groq', undefined, undefined, {
        default: 'standard',
        options: ['standard', 'auto', 'fast', 'flex'],
        wire: {
          delivery: { type: 'provider-option', key: 'serviceTier' },
          values: { standard: 'on_demand', auto: 'auto', fast: 'performance', flex: 'flex' }
        }
      } as any)

      expect(model.requestControls?.serviceTier).toEqual({
        default: 'standard',
        options: ['standard', 'auto', 'fast', 'flex'],
        values: { standard: 'on_demand', auto: 'auto', fast: 'performance', flex: 'flex' }
      })
      expect(model.requestControls?.serviceTier).not.toHaveProperty('wire')
    })

    it('uses a persisted presetProviderId for lookup and catalog models while keeping runtime identities', async () => {
      setupRegistryData()
      await dbh.db.insert(userProviderTable).values({
        providerId: 'custom-openai-models',
        presetProviderId: 'openai',
        name: 'Custom OpenAI',
        orderKey: generateOrderKeyBetween(null, null)
      })

      const resolved = providerRegistryService.resolveModels('custom-openai-models', ['gpt-4o'])
      const catalog = providerRegistryService.listProviderRegistryModels({ providerId: 'custom-openai-models' })

      expect(resolved[0]).toMatchObject({
        id: 'custom-openai-models::gpt-4o',
        providerId: 'custom-openai-models',
        presetModelId: 'gpt-4o'
      })
      expect(catalog[0]).toMatchObject({
        id: 'custom-openai-models::gpt-4o',
        providerId: 'custom-openai-models',
        presetModelId: 'gpt-4o'
      })
    })

    it('does not apply provider-specific registry data when a custom row collides with a registry id', async () => {
      setupRegistryData()
      await dbh.db.delete(userProviderTable).where(eq(userProviderTable.providerId, 'openai'))
      await dbh.db.insert(userProviderTable).values({
        providerId: 'openai',
        presetProviderId: null,
        name: 'User OpenAI Relay',
        orderKey: generateOrderKeyBetween(null, null)
      })

      const lookup = providerRegistryService.lookupModel('openai', 'gpt-4o')
      const catalog = providerRegistryService.listProviderRegistryModels({
        providerId: 'openai',
        presetProviderId: null
      })

      expect(lookup.presetModel?.id).toBe('gpt-4o')
      expect(lookup.registryOverride).toBeNull()
      expect(catalog).toEqual([])
    })

    it('should handle models not in registry', async () => {
      setupRegistryData()

      const models = providerRegistryService.resolveModels('openai', ['custom-model', 'qwen1.5-1.8b-chat'])

      expect(models).toHaveLength(2)
      // An unmatched id is prettified for display (split on `-`, title-cased) instead of shown raw.
      expect(models[0].name).toBe('Custom Model')
      // …but the raw id is preserved as the wire apiModelId.
      expect(models[0].apiModelId).toBe('custom-model')
      expect(models[1].name).toBe('Qwen1.5 1.8b Chat')
      expect(models[1].apiModelId).toBe('qwen1.5-1.8b-chat')
    })

    it('treats Object.prototype-named id tokens as literal model name parts', () => {
      setupRegistryData()

      const [constructorModel, protoModel] = providerRegistryService.resolveModels('openai', [
        'constructor-model',
        '__proto__-v1'
      ])

      expect(constructorModel.name).toBe('Constructor Model')
      expect(protoModel.name).toBe('__proto__ V1')
    })

    it('does not infer controls when a preset model fails the reasoning membership gate', () => {
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [
          {
            id: 'qwen3-coder',
            name: 'Qwen3 Coder',
            capabilities: ['function-call']
          }
        ]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [{ providerId: 'openai', modelId: 'qwen3-coder' }]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'openai',
            name: 'OpenAI',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: {
              'openai-chat-completions': {
                adapterFamily: 'openai-compatible',
                reasoningFormat: { type: 'openai-chat' }
              }
            },
            metadata: {}
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)

      const [model] = providerRegistryService.resolveModels('openai', ['qwen3-coder'])

      expect(model.reasoning).toBeUndefined()
      expect(model.capabilities).not.toContain('reasoning')
    })

    it('should deduplicate by modelId', async () => {
      setupRegistryData()

      const models = providerRegistryService.resolveModels('openai', ['gpt-4o', 'gpt-4o'])

      expect(models).toHaveLength(1)
    })

    it('should fall back to registry defaults when provider is not found in the DB', async () => {
      setupRegistryData()
      await dbh.db.delete(userProviderTable).where(eq(userProviderTable.providerId, 'openai'))

      const result = providerRegistryService.lookupModel('openai', 'gpt-4o')

      expect(result.reasoningProfile.format).toBe('openai-chat')
      expect(result.presetModel?.id).toBe('gpt-4o')
    })

    it('should rethrow provider lookup errors instead of silently using registry defaults', async () => {
      setupRegistryData()
      const error = new Error('database offline')
      const loggerSpy = vi.spyOn(mockMainLoggerService, 'error').mockImplementation(() => {})
      const providerSpy = vi.spyOn(providerService, 'getByProviderId').mockImplementationOnce(() => {
        throw error
      })

      expect(() => providerRegistryService.resolveModels('openai', ['gpt-4o'])).toThrow('database offline')

      expect(loggerSpy).toHaveBeenCalledWith('Failed to fetch provider for reasoning profile', error)
      providerSpy.mockRestore()
    })

    it('should reject when a single registry model merge fails instead of returning an incomplete array', async () => {
      setupRegistryData()
      mockReadModels.mockReturnValueOnce({
        version: '1.0',
        models: [
          {
            id: 'broken-model',
            name: 'Broken',
            capabilities: ['function-call'],
            reasoning: {}
          }
        ]
      })
      mockReadProviderModels.mockReturnValueOnce({
        version: '1.0',
        overrides: [
          {
            providerId: 'openai',
            modelId: 'broken-model',
            replaceWith: Symbol('invalid-replacement') as unknown as string
          }
        ]
      })
      mockReadProviders.mockReturnValueOnce({
        version: '1.0',
        providers: [
          {
            id: 'openai',
            name: 'OpenAI',
            metadata: {},
            endpointConfigs: {
              'openai-chat-completions': { reasoningFormat: { type: 'openai-chat' } }
            },
            defaultChatEndpoint: 'openai-chat-completions'
          }
        ]
      } as unknown as ReturnType<typeof readProviderRegistry>)

      expect(() => providerRegistryService.resolveModels('openai', ['broken-model'])).toThrow()
    })

    // ── Regression: normalize fallback ────────────────────────────────────────
    // These two cases previously returned a bare custom model (name === modelId)
    // because lookupRegistryModel only did an exact-match lookup. The normalize
    // fallback was added to handle aggregator prefixes and colon-variant suffixes.

    it('should resolve model with variant suffix via normalize fallback (gpt-4o:free → gpt-4o)', async () => {
      setupRegistryData()

      // 'gpt-4o:free' is not in the registry verbatim, but normalizeModelId strips
      // the ':free' colon-variant suffix, leaving 'gpt-4o' which IS in the registry.
      const models = providerRegistryService.resolveModels('openai', ['gpt-4o:free'])

      expect(models).toHaveLength(1)
      // Carries the registry display name, with the `:free` variant appended so it stays distinguishable
      // from the bare `gpt-4o` row; the raw id is preserved as the wire apiModelId.
      expect(models[0].name).toBe('GPT-4o (free)')
      expect(models[0].apiModelId).toBe('gpt-4o:free')
    })

    it('should resolve model with aggregator prefix via normalize fallback (aihubmix-gpt-4o → gpt-4o)', async () => {
      setupRegistryData()

      // 'aihubmix-gpt-4o' has the 'aihubmix-' aggregator prefix. normalizeModelId
      // strips it, leaving 'gpt-4o' which matches the registry entry.
      const models = providerRegistryService.resolveModels('openai', ['aihubmix-gpt-4o'])

      expect(models).toHaveLength(1)
      expect(models[0].name).toBe('GPT-4o')
    })

    it('preserves provider display names and exact apiModelId identities for same-canonical variants', async () => {
      // A provider serving one canonical model under several apiModelIds (tokenhub's dated 原厂直供 variants).
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', capabilities: ['function-call'] }]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [
          { providerId: 'tokenhub', modelId: 'deepseek-v4-flash', apiModelId: 'deepseek-v4-flash' },
          {
            providerId: 'tokenhub',
            modelId: 'deepseek-v4-flash',
            apiModelId: 'deepseek-v4-flash-202605',
            name: 'DeepSeek-V4-Flash 原厂直供'
          }
        ]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'tokenhub',
            name: 'TokenHub',
            endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://tokenhub.tencentmaas.com/v1' } },
            defaultChatEndpoint: 'openai-chat-completions',
            metadata: { website: { official: 'https://cloud.tencent.com/product/tokenhub' } }
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)

      const [dated] = providerRegistryService.resolveModels('tokenhub', ['deepseek-v4-flash-202605'])
      const catalog = providerRegistryService.listProviderRegistryModels({ providerId: 'tokenhub' })

      expect(
        catalog.map((model) => ({
          apiModelId: model.apiModelId,
          name: model.name
        }))
      ).toEqual([
        { apiModelId: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
        { apiModelId: 'deepseek-v4-flash-202605', name: 'DeepSeek-V4-Flash 原厂直供' }
      ])
      // unique id rebuilt from the apiModelId (NOT collapsed to the canonical tokenhub::deepseek-v4-flash)
      expect(dated.id).toBe(createUniqueModelId('tokenhub', 'deepseek-v4-flash-202605'))
      expect(dated.apiModelId).toBe('deepseek-v4-flash-202605')
      expect(dated.name).toBe('DeepSeek-V4-Flash 原厂直供')
      expect(dated.presetModelId).toBe('deepseek-v4-flash') // canonical preset preserved for metadata
    })

    it('distinguishes fuzzy-matched siblings by name while keeping each raw id as the wire apiModelId', () => {
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [
          { id: 'minimax-m2-1', name: 'MiniMax M2.1', capabilities: ['function-call'] },
          { id: 'qwen-plus', name: 'Qwen-Plus', capabilities: ['function-call'] }
        ]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [
          { providerId: 'dashscope', modelId: 'minimax-m2-1', apiModelId: 'MiniMax-M2.1' },
          { providerId: 'dashscope', modelId: 'qwen-plus' }
        ]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'dashscope',
            name: 'Bailian',
            endpointConfigs: {
              'openai-chat-completions': { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/' }
            },
            defaultChatEndpoint: 'openai-chat-completions',
            metadata: { website: { official: 'https://www.aliyun.com/product/bailian' } }
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)

      const [self, vendor, dotted, dated] = providerRegistryService.resolveModels('dashscope', [
        'MiniMax-M2.1',
        'MiniMax/MiniMax-M2.1',
        'MiniMax.MiniMax-M2.1',
        'qwen-plus-2025-12-01'
      ])

      // exact apiModelId match → curated name verbatim
      expect(self.name).toBe('MiniMax M2.1')
      expect(self.apiModelId).toBe('MiniMax-M2.1')
      // fuzzy match via slash vendor prefix → distinguished, raw id preserved for routing
      expect(vendor.name).toBe('MiniMax: MiniMax M2.1')
      expect(vendor.apiModelId).toBe('MiniMax/MiniMax-M2.1')
      expect(vendor.id).toBe(createUniqueModelId('dashscope', 'MiniMax/MiniMax-M2.1'))
      // a dotted vendor prefix normalizes away just like the slash form, so it must decorate too —
      // otherwise this collapses onto the bare sibling's name despite being a distinct SKU
      expect(dotted.name).toBe('MiniMax: MiniMax M2.1')
      expect(dotted.apiModelId).toBe('MiniMax.MiniMax-M2.1')
      expect(dotted.id).toBe(createUniqueModelId('dashscope', 'MiniMax.MiniMax-M2.1'))
      // fuzzy match via dated snapshot → date appended, raw id preserved
      expect(dated.name).toBe('Qwen-Plus (2025-12-01)')
      expect(dated.apiModelId).toBe('qwen-plus-2025-12-01')
    })

    it('decorates a multi-segment Bedrock ARN prefix and its revision', () => {
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', capabilities: ['function-call'] }]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [{ providerId: 'aws-bedrock', modelId: 'claude-sonnet-4-5' }]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'aws-bedrock',
            name: 'AWS Bedrock',
            endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://bedrock.example/v1/' } },
            defaultChatEndpoint: 'openai-chat-completions',
            metadata: { website: { official: 'https://aws.amazon.com/bedrock/' } }
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)

      const [regional] = providerRegistryService.resolveModels('aws-bedrock', ['us.anthropic.claude-sonnet-4-5-v1:0'])

      expect(regional.name).toBe('us.anthropic: Claude Sonnet 4.5 (v1:0)')
      expect(regional.apiModelId).toBe('us.anthropic.claude-sonnet-4-5-v1:0')
    })

    it('getImageGenerationSupport returns the model block when present', async () => {
      const block = {
        modes: {
          generate: { supports: { size: { type: 'enum' as const, options: ['1024x1024'], render: 'chips' as const } } }
        }
      }
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [{ id: 'sd-1-5', name: 'SD 1.5', imageGeneration: block }]
      })
      mockReadProviderModels.mockReturnValue({ version: '1.0', overrides: [] })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'ovms',
            name: 'OVMS',
            defaultChatEndpoint: null,
            metadata: { website: { official: 'https://openvino.ai' } }
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)
      const result = providerRegistryService.getImageGenerationSupport('ovms', 'sd-1-5')
      expect(result).toEqual(block)
    })

    it('getImageGenerationSupport resolves a custom provider through its persisted presetProviderId', async () => {
      const block = { modes: { generate: { supports: {} } } }
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [{ id: 'image-model', name: 'Image Model', imageGeneration: block }]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [{ providerId: 'openai', modelId: 'image-model' }]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [{ id: 'openai', name: 'OpenAI', defaultChatEndpoint: null, metadata: {} }]
      } as ReturnType<typeof readProviderRegistry>)
      await dbh.db.insert(userProviderTable).values({
        providerId: 'custom-openai-image',
        presetProviderId: 'openai',
        name: 'Custom OpenAI Image',
        orderKey: generateOrderKeyBetween(null, null)
      })

      expect(providerRegistryService.getImageGenerationSupport('custom-openai-image', 'image-model')).toEqual(block)
    })

    it('getImageGenerationSupport borrows the vendor transport from a registry override for a custom provider', async () => {
      const borrowed = {
        modes: {
          generate: {
            supports: { size: { type: 'enum' as const, options: ['1024x1024'], render: 'chips' as const } },
            vendorTransport: { endpoint: '/api/v1/services/aigc/multimodal-generation/generation', isSync: true }
          }
        }
      }
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [
          {
            id: 'qwen-image-test',
            name: 'Qwen Image Test',
            imageGeneration: { modes: { generate: { supports: {} } } }
          }
        ]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [{ providerId: 'dashscope', modelId: 'qwen-image-test', imageGeneration: borrowed }]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'dashscope',
            name: 'DashScope',
            defaultChatEndpoint: null,
            endpointConfigs: {
              'openai-chat-completions': { baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1/' }
            },
            metadata: {}
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)
      await dbh.db.insert(userProviderTable).values({
        providerId: 'custom-dashscope-image',
        presetProviderId: null,
        name: 'Custom DashScope Image',
        endpointConfigs: {
          'openai-chat-completions': { baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1/' }
        },
        orderKey: generateOrderKeyBetween(null, null)
      })

      expect(providerRegistryService.getImageGenerationSupport('custom-dashscope-image', 'qwen-image-test')).toEqual(
        borrowed
      )
    })

    it('borrows from the DashScope-family override whose host matches the custom provider', async () => {
      const dashscopeBlock = {
        modes: {
          generate: {
            supports: {},
            vendorTransport: { endpoint: '/api/v1/services/aigc/image-generation/generation' }
          }
        }
      }
      const tokenPlanBlock = {
        modes: {
          generate: {
            supports: {},
            vendorTransport: { endpoint: '/api/v1/services/aigc/multimodal-generation/generation', isSync: true }
          }
        }
      }
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [{ id: 'wan-image-test', name: 'Wan Image Test', capabilities: ['image-generation'] }]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [
          { providerId: 'dashscope', modelId: 'wan-image-test', imageGeneration: dashscopeBlock },
          { providerId: 'qwen-token-plan', modelId: 'wan-image-test', imageGeneration: tokenPlanBlock }
        ]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'dashscope',
            name: 'DashScope',
            defaultChatEndpoint: null,
            endpointConfigs: {
              'openai-chat-completions': { baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1/' }
            },
            metadata: {}
          },
          {
            id: 'qwen-token-plan',
            name: 'Qwen Token Plan',
            defaultChatEndpoint: null,
            endpointConfigs: {
              'openai-chat-completions': {
                baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/'
              }
            },
            metadata: {}
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)
      await dbh.db.insert(userProviderTable).values({
        providerId: 'custom-token-plan',
        presetProviderId: null,
        name: 'Custom Token Plan',
        endpointConfigs: {
          'openai-chat-completions': {
            baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/'
          }
        },
        orderKey: generateOrderKeyBetween(null, null)
      })

      expect(providerRegistryService.getImageGenerationSupport('custom-token-plan', 'wan-image-test')).toEqual(
        tokenPlanBlock
      )
    })

    it('borrows the DashScope-family override for a DashScope-family subdomain host', async () => {
      const dashscopeBlock = {
        modes: {
          generate: {
            supports: {},
            vendorTransport: { endpoint: '/api/v1/services/aigc/image-generation/generation' }
          }
        }
      }
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [{ id: 'qwen-image-3.0-pro', name: 'Qwen Image 3.0 Pro', capabilities: ['image-generation'] }]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [{ providerId: 'dashscope', modelId: 'qwen-image-3.0-pro', imageGeneration: dashscopeBlock }]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'dashscope',
            name: 'DashScope',
            defaultChatEndpoint: null,
            endpointConfigs: {
              'openai-chat-completions': { baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1/' }
            },
            metadata: {}
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)
      await dbh.db.insert(userProviderTable).values({
        providerId: 'custom-token-plan-host',
        presetProviderId: null,
        name: 'Custom Token Plan Host',
        endpointConfigs: {
          'openai-chat-completions': { baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1/' }
        },
        orderKey: generateOrderKeyBetween(null, null)
      })

      expect(providerRegistryService.getImageGenerationSupport('custom-token-plan-host', 'qwen-image-3.0-pro')).toEqual(
        dashscopeBlock
      )
    })

    it('selects the Token Plan descriptor for a Token Plan subdomain host instead of the asynchronous DashScope one', async () => {
      const dashscopeBlock = {
        modes: {
          generate: {
            supports: {},
            vendorTransport: { endpoint: '/api/v1/services/aigc/image-generation/generation' }
          }
        }
      }
      const tokenPlanBlock = {
        modes: {
          generate: {
            supports: {},
            vendorTransport: { endpoint: '/api/v1/services/aigc/multimodal-generation/generation', isSync: true }
          }
        }
      }
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [{ id: 'wan2-7-image', name: 'Wan 2.7 Image', capabilities: ['image-generation'] }]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [
          { providerId: 'dashscope', modelId: 'wan2-7-image', imageGeneration: dashscopeBlock },
          { providerId: 'qwen-token-plan', modelId: 'wan2-7-image', imageGeneration: tokenPlanBlock }
        ]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'dashscope',
            name: 'DashScope',
            defaultChatEndpoint: null,
            endpointConfigs: {
              'openai-chat-completions': { baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1/' }
            },
            metadata: {}
          },
          {
            id: 'qwen-token-plan',
            name: 'Qwen Token Plan',
            defaultChatEndpoint: null,
            endpointConfigs: {
              'openai-chat-completions': {
                baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/'
              }
            },
            metadata: {}
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)
      await dbh.db.insert(userProviderTable).values({
        providerId: 'custom-token-plan-subdomain',
        presetProviderId: null,
        name: 'Custom Token Plan Subdomain',
        endpointConfigs: {
          'openai-chat-completions': { baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1/' }
        },
        orderKey: generateOrderKeyBetween(null, null)
      })

      expect(providerRegistryService.getImageGenerationSupport('custom-token-plan-subdomain', 'wan2-7-image')).toEqual(
        tokenPlanBlock
      )
    })

    it('picks the override for the chat-completions host rather than the Anthropic default endpoint', async () => {
      const dashscopeBlock = {
        modes: {
          generate: {
            supports: {},
            vendorTransport: { endpoint: '/api/v1/services/aigc/image-generation/generation' }
          }
        }
      }
      const tokenPlanBlock = {
        modes: {
          generate: {
            supports: {},
            vendorTransport: { endpoint: '/api/v1/services/aigc/multimodal-generation/generation', isSync: true }
          }
        }
      }
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [{ id: 'wan-image-test', name: 'Wan Image Test', capabilities: ['image-generation'] }]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [
          { providerId: 'dashscope', modelId: 'wan-image-test', imageGeneration: dashscopeBlock },
          { providerId: 'qwen-token-plan', modelId: 'wan-image-test', imageGeneration: tokenPlanBlock }
        ]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'dashscope',
            name: 'DashScope',
            defaultChatEndpoint: null,
            endpointConfigs: {
              'openai-chat-completions': { baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1/' }
            },
            metadata: {}
          },
          {
            id: 'qwen-token-plan',
            name: 'Qwen Token Plan',
            defaultChatEndpoint: null,
            endpointConfigs: {
              'openai-chat-completions': {
                baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/'
              }
            },
            metadata: {}
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)
      await dbh.db.insert(userProviderTable).values({
        providerId: 'custom-mixed-endpoints',
        presetProviderId: null,
        name: 'Custom Mixed Endpoints',
        defaultChatEndpoint: 'anthropic-messages',
        endpointConfigs: {
          'anthropic-messages': { baseUrl: 'https://maas.qianwenaiapi.com/api/v1' },
          'openai-chat-completions': {
            baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/'
          }
        },
        orderKey: generateOrderKeyBetween(null, null)
      })

      expect(providerRegistryService.getImageGenerationSupport('custom-mixed-endpoints', 'wan-image-test')).toEqual(
        tokenPlanBlock
      )
    })

    it('does not let a generation-only override replace the model creator block for a custom provider', async () => {
      const creatorBlock = {
        modes: {
          generate: { supports: { aspectRatio: { type: 'text' as const } } },
          remix: { supports: {} },
          upscale: { supports: {} }
        }
      }
      const providerOverride = {
        modes: {
          generate: {
            supports: {},
            vendorTransport: { endpoint: '/v1/models/ideogram/V3/predictions' }
          }
        }
      }
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [
          {
            id: 'ideogram-test',
            name: 'Ideogram Test',
            capabilities: ['image-generation'],
            imageGeneration: creatorBlock
          }
        ]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [{ providerId: 'aihubmix', modelId: 'ideogram-test', imageGeneration: providerOverride }]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [{ id: 'aihubmix', name: 'AiHubMix', defaultChatEndpoint: null, metadata: {} }]
      } as ReturnType<typeof readProviderRegistry>)
      await dbh.db.insert(userProviderTable).values({
        providerId: 'custom-ideogram',
        presetProviderId: null,
        name: 'Custom Ideogram',
        orderKey: generateOrderKeyBetween(null, null)
      })

      expect(providerRegistryService.getImageGenerationSupport('custom-ideogram', 'ideogram-test')).toEqual(
        creatorBlock
      )
    })

    it('does not borrow a DashScope transport when no registry host matches the custom provider', async () => {
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [
          {
            id: 'qwen-image-test',
            name: 'Qwen Image Test',
            capabilities: ['image-generation'],
            imageGeneration: { modes: { generate: { supports: {} } } }
          }
        ]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [
          {
            providerId: 'dashscope',
            modelId: 'qwen-image-test',
            imageGeneration: {
              modes: {
                generate: {
                  supports: {},
                  vendorTransport: { endpoint: '/api/v1/services/aigc/multimodal-generation/generation', isSync: true }
                }
              }
            }
          }
        ]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'dashscope',
            name: 'DashScope',
            defaultChatEndpoint: null,
            endpointConfigs: {
              'openai-chat-completions': { baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1/' }
            },
            metadata: {}
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)
      await dbh.db.insert(userProviderTable).values({
        providerId: 'custom-gateway',
        presetProviderId: null,
        name: 'Custom Gateway',
        endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://gateway.example/v1' } },
        orderKey: generateOrderKeyBetween(null, null)
      })

      const support = providerRegistryService.getImageGenerationSupport('custom-gateway', 'qwen-image-test')
      expect(support?.modes.generate?.vendorTransport).toBeUndefined()
    })

    it('projects official animation capabilities through the Desktop endpoint adapter', () => {
      vi.stubEnv('CHERRY_EDITION', 'global')
      mockReadModels.mockReturnValue(
        JSON.parse(
          readFileSync(new URL('../../../../../packages/provider-registry/data/models.json', import.meta.url), 'utf8')
        )
      )
      mockReadProviderModels.mockReturnValue(
        JSON.parse(
          readFileSync(
            new URL('../../../../../packages/provider-registry/data/provider-models.json', import.meta.url),
            'utf8'
          )
        )
      )
      mockReadProviders.mockReturnValue(
        JSON.parse(
          readFileSync(
            new URL('../../../../../packages/provider-registry/data/providers.json', import.meta.url),
            'utf8'
          )
        )
      )
      const support = providerRegistryService.getImageGenerationSupport('openai', 'gpt-image-2.6-flare')
      expect(support?.modes.generate?.supports?.frameDurationMs).toMatchObject({ max: 2000 })
      expect(support?.modes.edit?.supports?.outputFormat).toMatchObject({ options: ['png', 'jpeg', 'webp'] })
      expect(support?.modes.edit?.supports?.frameCount).toBeUndefined()
      expect(
        mockReadModels('models.json').models.find((model) => model.id === 'gpt-image-2-6-flare')?.imageGeneration?.modes
          .edit?.supports?.outputFormat
      ).toMatchObject({ options: ['png', 'jpeg', 'webp', 'gif'] })
    })

    it('does not expose native Grok ratio controls for a provider without a preset', () => {
      mockReadModels.mockReturnValue(
        JSON.parse(
          readFileSync(new URL('../../../../../packages/provider-registry/data/models.json', import.meta.url), 'utf8')
        )
      )
      mockReadProviderModels.mockReturnValue(
        JSON.parse(
          readFileSync(
            new URL('../../../../../packages/provider-registry/data/provider-models.json', import.meta.url),
            'utf8'
          )
        )
      )
      mockReadProviders.mockReturnValue(
        JSON.parse(
          readFileSync(
            new URL('../../../../../packages/provider-registry/data/providers.json', import.meta.url),
            'utf8'
          )
        )
      )
      const providerId = 'custom-grok-relay'
      const modelId = 'grok-imagine-image-2-0'
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId,
          presetProviderId: null,
          name: 'Custom Grok relay',
          orderKey: generateOrderKeyBetween(null, null),
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: {
            'openai-chat-completions': { baseUrl: 'https://relay.example/v1' },
            'openai-image-generation': { baseUrl: 'https://relay.example/v1' }
          }
        })
        .run()

      const lookup = providerRegistryService.lookupModel(providerId, modelId)
      expect(lookup.registryOverride).toBeNull()
      expect(lookup.presetModel?.id).toBe(modelId)
      expect(providerRegistryService.getImageGenerationSupport(providerId, modelId)).toBeNull()
    })

    it('getImageGenerationSupport returns null when the model is unknown', async () => {
      mockReadModels.mockReturnValue({ version: '1.0', models: [] })
      mockReadProviderModels.mockReturnValue({ version: '1.0', overrides: [] })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'ovms',
            name: 'OVMS',
            defaultChatEndpoint: null,
            metadata: { website: { official: 'https://openvino.ai' } }
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)
      const result = providerRegistryService.getImageGenerationSupport('ovms', 'user-custom-sd')
      expect(result).toBeNull()
    })

    it('getImageGenerationSupport returns null when neither model nor provider has the block', async () => {
      setupRegistryData()
      const result = providerRegistryService.getImageGenerationSupport('openai', 'gpt-4o')
      expect(result).toBeNull()
    })

    it('lists provider-declared registry models by disabled flag', async () => {
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [
          {
            id: 'qwen-image',
            name: 'Qwen Image',
            capabilities: ['image-generation'],
            imageGeneration: { modes: ['generate'] }
          },
          {
            id: 'text-model',
            name: 'Text Model',
            capabilities: ['function-call']
          }
        ]
      } as ReturnType<typeof readModelRegistry>)
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [
          {
            providerId: 'silicon',
            modelId: 'qwen-image',
            apiModelId: 'Qwen/Qwen-Image'
          },
          {
            providerId: 'silicon',
            modelId: 'text-model'
          },
          {
            providerId: 'cherryin',
            modelId: 'qwen-image',
            disabled: true
          }
        ]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'silicon',
            name: 'Silicon',
            defaultChatEndpoint: null,
            metadata: {}
          },
          {
            id: 'cherryin',
            name: 'CherryIN',
            defaultChatEndpoint: null,
            metadata: {}
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)

      const active = providerRegistryService.listProviderRegistryModels({ providerId: 'silicon' })
      const disabled = providerRegistryService.listProviderRegistryModels({ disabled: true })

      expect(active.map((item) => `${item.providerId}:${item.presetModelId}:${item.apiModelId}`)).toEqual([
        'silicon:qwen-image:Qwen/Qwen-Image',
        'silicon:text-model:text-model'
      ])
      expect(disabled.map((item) => `${item.providerId}:${item.presetModelId}:${item.apiModelId}`)).toEqual([
        'cherryin:qwen-image:qwen-image'
      ])
    })

    it('a standalone override (no models.json entry) only carries image-generation capability when it declares capabilities.force', async () => {
      // Regression: a vendor-exclusive override (e.g. Ollama's x/z-image-turbo) that sets
      // imageGeneration but omits `capabilities` synthesizes with capabilities: [] — invisible to
      // the Paintings model filter, which requires the image-generation capability.
      mockReadModels.mockReturnValue({ version: '1.0', models: [] })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [
          {
            providerId: 'ollama',
            modelId: 'x/z-image-turbo',
            apiModelId: 'x/z-image-turbo',
            name: 'Z-Image Turbo',
            capabilities: { force: ['image-generation'] },
            outputModalities: ['image'],
            imageGeneration: { modes: { generate: { supports: {} } } }
          },
          {
            providerId: 'ollama',
            modelId: 'x/no-capability',
            apiModelId: 'x/no-capability',
            name: 'No Capability',
            outputModalities: ['image'],
            imageGeneration: { modes: { generate: { supports: {} } } }
          }
        ]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [{ id: 'ollama', name: 'Ollama', defaultChatEndpoint: null, metadata: {} }]
      } as ReturnType<typeof readProviderRegistry>)

      const models = providerRegistryService.listProviderRegistryModels({ providerId: 'ollama' })

      expect(models.find((m) => m.apiModelId === 'x/z-image-turbo')?.capabilities).toEqual(['image-generation'])
      expect(models.find((m) => m.apiModelId === 'x/no-capability')?.capabilities).toEqual([])
    })

    it('lists provider-declared registry models without reading provider rows from DB', async () => {
      setupRegistryData()
      const providerSpy = vi.spyOn(providerService, 'getByProviderId').mockImplementationOnce(() => {
        throw new Error('DB unavailable')
      })

      const models = providerRegistryService.listProviderRegistryModels({ providerId: 'openai' })

      expect(models.map((model) => model.id)).toEqual(['openai::gpt-4o'])
      expect(providerSpy).not.toHaveBeenCalled()
      providerSpy.mockRestore()
    })

    it('looks up provider API model ids through provider-models overrides', async () => {
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [
          {
            id: 'qwen-image',
            name: 'Qwen Image',
            capabilities: ['image-generation']
          }
        ]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [
          {
            providerId: 'silicon',
            modelId: 'qwen-image',
            apiModelId: 'Qwen/Qwen-Image'
          }
        ]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'silicon',
            name: 'Silicon',
            defaultChatEndpoint: null,
            metadata: {}
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)

      const result = providerRegistryService.lookupModel('silicon', 'Qwen/Qwen-Image')

      expect(result.presetModel?.id).toBe('qwen-image')
      expect(result.registryOverride?.modelId).toBe('qwen-image')
      expect(result.registryOverride?.apiModelId).toBe('Qwen/Qwen-Image')
    })

    it('should ignore a legacy persisted reasoningFormatType field', async () => {
      setupRegistryData()
      await dbh.db.delete(userProviderTable).where(eq(userProviderTable.providerId, 'openai'))
      await dbh.db.insert(userProviderTable).values({
        providerId: 'openai',
        presetProviderId: 'openai',
        name: 'OpenAI',
        defaultChatEndpoint: 'openai-chat-completions',
        endpointConfigs: {
          'openai-chat-completions': {
            baseUrl: 'https://proxy.example/v1',
            reasoningFormatType: 'openai-responses'
          }
        } as never,
        orderKey: generateOrderKeyBetween(null, null)
      })

      const result = providerRegistryService.lookupModel('openai', 'gpt-4o')

      expect(result.reasoningProfile.format).toBe('openai-chat')
    })
  })

  describe('dashscope image-generation catalog resolution', () => {
    beforeEach(async () => {
      await dbh.db
        .insert(userProviderTable)
        .values([{ providerId: 'dashscope', presetProviderId: 'dashscope', name: 'DashScope', orderKey: 'a0' }])
    })

    const loadRealCatalog = () => {
      mockReadModels.mockReturnValue(
        JSON.parse(
          readFileSync(new URL('../../../../../packages/provider-registry/data/models.json', import.meta.url), 'utf8')
        )
      )
      mockReadProviderModels.mockReturnValue(
        JSON.parse(
          readFileSync(
            new URL('../../../../../packages/provider-registry/data/provider-models.json', import.meta.url),
            'utf8'
          )
        )
      )
      mockReadProviders.mockReturnValue(
        JSON.parse(
          readFileSync(
            new URL('../../../../../packages/provider-registry/data/providers.json', import.meta.url),
            'utf8'
          )
        ) as ReturnType<typeof readProviderRegistry>
      )
    }

    it('classifies all reported dashscope image-generation models and dated snapshots under image-generation', () => {
      loadRealCatalog()

      const reportedApiIds = [
        'qwen-image',
        'qwen-image-3.0',
        'qwen-image-3.0-pro',
        'qwen-image-edit',
        'qwen-image-max',
        'qwen-image-plus',
        'qwen-image-2.0',
        'qwen-image-2.0-pro',
        'qwen-image-2.1-pro',
        'qwen-image-2.1-turbo',
        'qwen-image-edit-max',
        'qwen-image-edit-plus',
        'z-image-turbo',
        'qwen-image-max-2025-12-30',
        'qwen-image-plus-2026-01-09',
        'qwen-image-2.0-pro-2026-03-03',
        'qwen-image-edit-max-2026-01-16',
        'qwen-image-edit-plus-2025-12-15'
      ]

      const resolved = providerRegistryService.resolveModels('dashscope', reportedApiIds)

      expect(resolved).toHaveLength(reportedApiIds.length)
      expect(resolved.filter(isGenerateImageModel)).toHaveLength(reportedApiIds.length)

      const byApiId = new Map(resolved.map((model) => [model.apiModelId, model]))
      expect(byApiId.get('qwen-image-max')?.presetModelId).toBe('qwen-image-max')
      expect(byApiId.get('qwen-image-max-2025-12-30')?.presetModelId).toBe('qwen-image-max')
      expect(byApiId.get('qwen-image-plus-2026-01-09')?.presetModelId).toBe('qwen-image-plus')
      expect(byApiId.get('qwen-image-2.0')?.presetModelId).toBe('qwen-image-2-0')
      expect(byApiId.get('qwen-image-2.0-pro-2026-03-03')?.presetModelId).toBe('qwen-image-2-0-pro')
      expect(byApiId.get('qwen-image-2.1-pro')?.presetModelId).toBe('qwen-image-2-1-pro')
      expect(byApiId.get('qwen-image-2.1-turbo')?.presetModelId).toBe('qwen-image-2-1-turbo')
      expect(byApiId.get('qwen-image-edit-max-2026-01-16')?.presetModelId).toBe('qwen-image-edit-max')
      expect(byApiId.get('qwen-image-edit-plus-2025-12-15')?.presetModelId).toBe('qwen-image-edit-plus')
      expect(byApiId.get('z-image-turbo')?.presetModelId).toBe('z-image-turbo')
    })

    it('resolves image-generation modes, transport, and documented control specs for undated and dated dashscope ids', () => {
      loadRealCatalog()

      const maxDated = providerRegistryService.getImageGenerationSupport('dashscope', 'qwen-image-max-2025-12-30')
      expect(maxDated?.modes.edit).toBeUndefined()
      expect(maxDated?.modes.generate?.vendorTransport).toEqual({
        endpoint: '/api/v1/services/aigc/multimodal-generation/generation',
        isSync: true
      })
      expect(maxDated?.modes.generate?.supports?.size).toEqual({ type: 'text' })
      expect(maxDated?.modes.generate?.supports?.numImages).toEqual({ type: 'range', min: 1, max: 1, default: 1 })
      expect(maxDated?.modes.generate?.supports?.seed).toEqual({ type: 'text' })

      const v2ProDated = providerRegistryService.getImageGenerationSupport('dashscope', 'qwen-image-2.0-pro-2026-03-03')
      expect(v2ProDated?.modes.edit?.maxInputImages).toBe(3)
      expect(v2ProDated?.modes.generate?.supports?.numImages).toEqual({ type: 'range', min: 1, max: 6, default: 1 })
      expect(v2ProDated?.modes.generate?.supports?.size).toMatchObject({ default: '2048x2048' })
      expect((v2ProDated?.modes.edit?.supports?.size as { default?: string } | undefined)?.default).toBeUndefined()
      expect(
        providerRegistryService.getImageGenerationSupport('dashscope', 'qwen-image-2.0')?.modes.edit?.maxInputImages
      ).toBe(3)

      const v21Pro = providerRegistryService.getImageGenerationSupport('dashscope', 'qwen-image-2.1-pro')
      expect(v21Pro?.modes.edit?.maxInputImages).toBe(10)
      expect(v21Pro?.modes.generate?.supports?.negativePrompt).toBeUndefined()
      expect(v21Pro?.modes.generate?.supports?.size).toMatchObject({ default: 'auto' })

      const editMaxDated = providerRegistryService.getImageGenerationSupport(
        'dashscope',
        'qwen-image-edit-max-2026-01-16'
      )
      expect(editMaxDated?.modes.generate).toBeUndefined()
      expect(editMaxDated?.modes.edit?.supports?.numImages).toEqual({ type: 'range', min: 1, max: 6, default: 1 })
      expect((editMaxDated?.modes.edit?.supports?.size as { default?: string } | undefined)?.default).toBeUndefined()

      const zImage = providerRegistryService.getImageGenerationSupport('dashscope', 'z-image-turbo')
      expect(zImage?.modes.edit).toBeUndefined()
      expect(zImage?.modes.generate?.supports?.size).toEqual({ type: 'text' })
      expect(zImage?.modes.generate?.supports?.numImages).toEqual({ type: 'range', min: 1, max: 1, default: 1 })
      expect(zImage?.modes.generate?.supports?.promptExtend).toEqual({ type: 'switch' })
      expect(zImage?.modes.generate?.supports?.seed).toEqual({ type: 'text' })
    })

    it('borrows the DashScope vendor transport when a manually added qwen-image-plus provider has no catalog override', async () => {
      loadRealCatalog()
      await dbh.db.insert(userProviderTable).values([
        {
          providerId: 'custom-dashscope',
          presetProviderId: null,
          name: 'Custom DashScope',
          endpointConfigs: {
            'openai-chat-completions': { baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1/' }
          },
          orderKey: 'a1'
        }
      ])

      const customSupport = providerRegistryService.getImageGenerationSupport('custom-dashscope', 'qwen-image-plus')

      expect(customSupport?.modes.generate?.vendorTransport).toEqual({
        endpoint: '/api/v1/services/aigc/multimodal-generation/generation',
        isSync: true
      })
      expect(customSupport?.modes.generate?.supports?.size).toEqual({ type: 'text' })
      expect(customSupport?.modes.generate?.supports?.numImages).toEqual({ type: 'range', min: 1, max: 1, default: 1 })
    })
  })

  describe('silicon reasoning budget contract', () => {
    const loadRealCatalog = () => {
      const readGeneratedRegistry = <T>(filename: string): T =>
        JSON.parse(
          readFileSync(new URL(`../../../../../packages/provider-registry/data/${filename}`, import.meta.url), 'utf8')
        ) as T
      mockReadModels.mockReturnValue(readGeneratedRegistry<ReturnType<typeof readModelRegistry>>('models.json'))
      mockReadProviderModels.mockReturnValue(
        readGeneratedRegistry<ReturnType<typeof readProviderModelRegistry>>('provider-models.json')
      )
      mockReadProviders.mockReturnValue(
        readGeneratedRegistry<ReturnType<typeof readProviderRegistry>>('providers.json')
      )
    }

    it('derives budget limits and preserves low/medium/high thinking_budget for SiliconFlow Qwen3-VL Thinking', async () => {
      loadRealCatalog()
      await dbh.db.insert(userProviderTable).values([
        {
          providerId: 'custom-silicon-loopback',
          presetProviderId: 'silicon',
          name: 'SiliconFlow Loopback',
          orderKey: 'a0'
        }
      ])

      const [resolved] = providerRegistryService.resolveModels('custom-silicon-loopback', [
        'Qwen/Qwen3-VL-235B-A22B-Thinking'
      ])
      const profile = providerRegistryService.resolveReasoningProfile(
        { id: 'custom-silicon-loopback', presetProviderId: 'silicon', defaultChatEndpoint: 'openai-chat-completions' },
        resolved,
        'openai-chat-completions'
      )
      const invocationModel = {
        ...resolved,
        reasoning: projectRuntimeReasoning(profile.support!, profile.wire)
      }
      const encodeFor = (selection: 'default' | 'low' | 'medium' | 'high') =>
        encodeReasoningInvocation(
          resolveReasoningInvocation({
            selection,
            model: invocationModel,
            profile: profile.wire
          })
        )

      expect(encodeFor('low')).toEqual({ enable_thinking: true, thinking_budget: 2918 })
      expect(encodeFor('medium')).toEqual({ enable_thinking: true, thinking_budget: 19_968 })
      expect(encodeFor('high')).toEqual({ enable_thinking: true, thinking_budget: 31_334 })
      expect(encodeFor('default')).toEqual({})
      expect(resolved?.reasoning?.selectableEfforts).toEqual(['low', 'medium', 'high'])
      expect(resolved?.reasoning?.thinkingTokenLimits).toEqual({ min: 1024, max: 38_912 })
      expect(profile.support?.thinkingTokenLimits).toEqual({ min: 1024, max: 38_912 })
      expect(invocationModel.reasoning?.thinkingTokenLimits).toEqual({ min: 1024, max: 38_912 })
    })

    it('prefers endpoint contract budget controls over preset limits when resolving reasoning profile', async () => {
      mockReadModels.mockReturnValue({
        version: '1.0',
        models: [
          {
            id: 'budget-override-model',
            name: 'Budget Override Model',
            capabilities: ['reasoning'],
            reasoning: {
              controls: [{ kind: 'budget', min: 0, max: 81_920 }],
              thinkingTokenLimits: { min: 0, max: 81_920 }
            }
          }
        ]
      })
      mockReadProviderModels.mockReturnValue({
        version: '1.0',
        overrides: [
          {
            providerId: 'silicon',
            modelId: 'budget-override-model',
            reasoningContracts: {
              'openai-chat-completions': {
                support: { controls: [{ kind: 'budget', min: 1024, max: 38_912 }] }
              }
            }
          }
        ]
      })
      mockReadProviders.mockReturnValue({
        version: '1.0',
        providers: [
          {
            id: 'silicon',
            name: 'Silicon',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { adapterFamily: 'openai-compatible' } },
            metadata: {}
          }
        ]
      } as ReturnType<typeof readProviderRegistry>)
      await dbh.db.insert(userProviderTable).values([
        {
          providerId: 'silicon',
          presetProviderId: 'silicon',
          name: 'Silicon',
          orderKey: 'a1'
        }
      ])

      const [resolved] = providerRegistryService.resolveModels('silicon', ['budget-override-model'])
      expect(resolved.reasoning?.thinkingTokenLimits).toEqual({ min: 1024, max: 38_912 })

      const profile = providerRegistryService.resolveReasoningProfile(
        { id: 'silicon', presetProviderId: 'silicon', defaultChatEndpoint: 'openai-chat-completions' },
        resolved,
        'openai-chat-completions'
      )
      expect(profile.support?.thinkingTokenLimits).toEqual({ min: 1024, max: 38_912 })
    })
  })

  describe('custom Anthropic adaptive model defaultEffort backfill', () => {
    const loadRealCatalog = () => {
      const readGeneratedRegistry = <T>(filename: string): T =>
        JSON.parse(
          readFileSync(new URL(`../../../../../packages/provider-registry/data/${filename}`, import.meta.url), 'utf8')
        ) as T
      mockReadModels.mockReturnValue(readGeneratedRegistry<ReturnType<typeof readModelRegistry>>('models.json'))
      mockReadProviderModels.mockReturnValue(
        readGeneratedRegistry<ReturnType<typeof readProviderModelRegistry>>('provider-models.json')
      )
      mockReadProviders.mockReturnValue(
        readGeneratedRegistry<ReturnType<typeof readProviderRegistry>>('providers.json')
      )
    }

    it('backfills catalog defaultEffort and wireDialect for a custom claude-fable-5-2 row without faking user preference', () => {
      loadRealCatalog()
      const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const
      const customModel = {
        ...createCustomModel('custom-anthropic', 'claude-fable-5-2', REASONING_FORMAT_PROFILES.anthropic.alwaysOnWire),
        capabilities: ['reasoning', 'function-call'] as ('reasoning' | 'function-call')[],
        endpointTypes: ['anthropic-messages'] as 'anthropic-messages'[],
        reasoning: {
          controls: [{ kind: 'effort' as const, values: [...efforts] }],
          selectableEfforts: [...efforts]
        }
      }
      expect(customModel.presetModelId).toBeUndefined()
      expect(customModel.userDefaultReasoningEffort).toBeUndefined()

      const profile = providerRegistryService.resolveReasoningProfile(
        { id: 'custom-anthropic', presetProviderId: null, defaultChatEndpoint: 'anthropic-messages' },
        customModel,
        'anthropic-messages'
      )

      expect(profile.wireDialect).toBe('adaptive-always')
      expect(profile.wire).toBe(REASONING_FORMAT_PROFILES.anthropic.alwaysOnWire)
      expect(profile.support?.defaultEffort).toBe('high')
      expect(customModel.userDefaultReasoningEffort).toBeUndefined()

      const invocationModel = {
        ...customModel,
        reasoning: projectRuntimeReasoning(profile.support!, profile.wire)
      }
      expect(
        encodeReasoningInvocation(
          resolveReasoningInvocation({
            selection: 'default',
            model: invocationModel,
            profile: profile.wire
          })
        )
      ).toEqual({
        thinking: { type: 'adaptive', display: 'summarized' },
        effort: 'high'
      })
    })

    it('omits the default mode for custom claude-fable-5-2-fast lacking catalog defaultEffort', () => {
      loadRealCatalog()
      const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const
      const fastModel = {
        ...createCustomModel(
          'custom-anthropic',
          'claude-fable-5-2-fast',
          REASONING_FORMAT_PROFILES.anthropic.alwaysOnWire
        ),
        capabilities: ['reasoning', 'function-call'] as ('reasoning' | 'function-call')[],
        endpointTypes: ['anthropic-messages'] as 'anthropic-messages'[],
        reasoning: {
          controls: [{ kind: 'effort' as const, values: [...efforts] }],
          selectableEfforts: [...efforts]
        }
      }

      const profile = providerRegistryService.resolveReasoningProfile(
        { id: 'custom-anthropic', presetProviderId: null, defaultChatEndpoint: 'anthropic-messages' },
        fastModel,
        'anthropic-messages'
      )

      expect(profile.wireDialect).toBe('adaptive-always')
      expect(profile.support?.defaultEffort).toBeUndefined()

      const invocationModel = {
        ...fastModel,
        reasoning: projectRuntimeReasoning(profile.support!, profile.wire)
      }
      const invocation = resolveReasoningInvocation({
        selection: 'default',
        model: invocationModel,
        profile: profile.wire
      })
      expect(invocation).toEqual({ kind: 'omit', selection: 'default', emissions: [] })
      expect(encodeReasoningInvocation(invocation)).toEqual({})
    })
  })
})

describe('projectRuntimeReasoning summary options', () => {
  const effortSupport = { controls: [{ kind: 'effort' as const, values: ['low' as const, 'high' as const] }] }

  // The renderer must not offer a knob the endpoint rejects — Ark 400s on `reasoning.summary`.
  it('offers summary verbosity only where the wire carries it', () => {
    const withSummary = projectRuntimeReasoning(effortSupport, {
      effort: {
        operations: [
          { target: 'reasoningEffort', value: { source: 'effort' } },
          { target: 'reasoningSummary', value: { source: 'assistant-summary' } }
        ]
      }
    })
    const withoutSummary = projectRuntimeReasoning(effortSupport, {
      effort: { operations: [{ target: 'reasoningEffort', value: { source: 'effort' } }] }
    })

    expect(withSummary.summaryOptions).toEqual(['auto', 'concise', 'detailed'])
    expect(withoutSummary.summaryOptions).toBeUndefined()
  })

  it('lets an endpoint override enable or disable the Responses summary wire', () => {
    const enabled = resolveReasoningProfileFromRegistry({
      endpointType: 'openai-responses',
      reasoningSummary: true
    })
    const disabled = resolveReasoningProfileFromRegistry({
      endpointType: 'openai-responses',
      format: { type: 'openai-responses', wire: enabled.wire },
      reasoningSummary: false
    })

    expect(projectRuntimeReasoning(effortSupport, enabled.wire).summaryOptions).toEqual(['auto', 'concise', 'detailed'])
    expect(projectRuntimeReasoning(effortSupport, disabled.wire).summaryOptions).toBeUndefined()
  })
})
