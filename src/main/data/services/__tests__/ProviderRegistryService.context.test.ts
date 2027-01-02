import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { mergePresetModel, providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { isAudioModel, isVideoModel, isVisionModel } from '@shared/utils/model'
import { createAiUsagePricingSnapshot } from '@shared/utils/usagePricing'

describe('ProviderRegistryService explicit provider context', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    const getPath = vi.mocked(application.getPath).getMockImplementation()
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) =>
      key === 'feature.provider_registry.data' && filename
        ? resolve(process.cwd(), 'packages/provider-registry/data', filename)
        : key === 'app.root'
          ? resolve(process.cwd(), filename ?? '')
          : (getPath?.(key, filename) ?? `/mock/${key}`)
    )
    providerRegistryService.clearCache()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    providerRegistryService.clearCache()
  })

  it('uses the supplied provider identity even when persisted identity differs and global DB is unavailable', () => {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'relay',
        presetProviderId: 'openai',
        name: 'Relay',
        orderKey: 'a0'
      })
      .run()
    vi.spyOn(application.get('DbService'), 'getDb').mockImplementation(() => {
      throw new Error('Database is not initialized')
    })

    const result = providerRegistryService.resolveModel(
      { id: 'relay', presetProviderId: 'groq', defaultChatEndpoint: 'openai-chat-completions' },
      'gpt-oss-120b'
    )

    expect(result.reasoningProfile.support?.controls).toEqual([{ kind: 'effort', values: ['low', 'medium', 'high'] }])
    expect(result.serviceTierControl).toMatchObject({
      default: 'standard',
      options: ['standard', 'auto', 'fast', 'flex']
    })
  })

  it('keeps an explicitly custom provider free of preset overrides without querying the database', () => {
    vi.spyOn(application.get('DbService'), 'getDb').mockImplementation(() => {
      throw new Error('Database is not initialized')
    })

    const result = providerRegistryService.resolveModel(
      { id: 'groq', presetProviderId: null, defaultChatEndpoint: 'openai-chat-completions' },
      'gpt-oss-120b'
    )

    expect(result.presetModel).not.toBeNull()
    expect(result.registryOverride).toBeNull()
    expect(result.serviceTierControl).toBeUndefined()
  })

  it('resolves caller-owned provider changes inside a transaction without falling back to global DB', () => {
    vi.spyOn(application.get('DbService'), 'getDb').mockImplementation(() => {
      throw new Error('Database is not initialized')
    })

    const result = dbh.db.transaction((tx) => {
      tx.insert(userProviderTable)
        .values({
          providerId: 'startup-groq',
          presetProviderId: 'groq',
          name: 'Startup Groq',
          orderKey: 'a0'
        })
        .run()
      const contexts = providerService.getReasoningContextsByProviderIdsTx(tx, ['startup-groq', 'missing'])
      expect(contexts.has('missing')).toBe(false)
      const context = contexts.get('startup-groq')
      if (!context) throw new Error('Provider context was not loaded from the transaction')
      return providerRegistryService.resolveModel(context, 'gpt-oss-120b')
    })

    expect(result.serviceTierControl).toMatchObject({
      default: 'standard',
      options: ['standard', 'auto', 'fast', 'flex']
    })
  })

  it('resolves AMD GPU Cloud models with the limits and inputs AMD serves', () => {
    const context = {
      id: 'radeon-cloud',
      presetProviderId: 'radeon-cloud',
      defaultChatEndpoint: 'openai-chat-completions'
    } as const
    const resolveServed = (apiModelId: string) => {
      const { presetModel, registryOverride, reasoningProfile } = providerRegistryService.resolveModel(
        context,
        apiModelId
      )
      if (!presetModel) throw new Error(`${apiModelId} did not match the registry`)
      return mergePresetModel(
        presetModel,
        registryOverride,
        context.id,
        reasoningProfile.wire,
        reasoningProfile.support
      )
    }

    // The creators' hosted APIs take about 1M tokens; AMD's deployments of these models take fewer.
    expect(resolveServed('Qwen3.8-27B').contextWindow).toBe(262144)
    expect(resolveServed('GLM-5.3-Flash').contextWindow).toBe(262144)
    expect(resolveServed('Inkling-2-Mini')).toMatchObject({ contextWindow: 131072, maxOutputTokens: 32768 })

    const flashNext = resolveServed('Qwen3.8-Flash-Next')
    expect(flashNext.contextWindow).toBe(262144)
    expect(isVisionModel(flashNext)).toBe(false)
    expect(isAudioModel(resolveServed('MiMo-V2.6-Flash'))).toBe(false)

    const miniCpm = resolveServed('MiniCPM-V-4.7-1B')
    expect(miniCpm).toMatchObject({ name: 'MiniCPM-V 4.7 1B', contextWindow: 200000, maxOutputTokens: 32768 })
    expect(miniCpm.capabilities).toContain('function-call')
    expect(isVisionModel(miniCpm)).toBe(true)
  })

  it('resolves AMD Token Lab models with the inputs Token Lab accepts and no monetary price', () => {
    const context = {
      id: 'amd-tokenlab',
      presetProviderId: 'amd-tokenlab',
      defaultChatEndpoint: 'openai-chat-completions'
    } as const
    const resolveServed = (apiModelId: string) => {
      const { presetModel, registryOverride, reasoningProfile } = providerRegistryService.resolveModel(
        context,
        apiModelId
      )
      if (!presetModel) throw new Error(`${apiModelId} did not match the registry`)
      return mergePresetModel(
        presetModel,
        registryOverride,
        context.id,
        reasoningProfile.wire,
        reasoningProfile.support
      )
    }

    for (const apiModelId of ['Qwen3.8-27B', 'Gemma-4-31B-IT', 'Qwen4-35B-A3B']) {
      const model = resolveServed(apiModelId)
      expect(isVideoModel(model)).toBe(false)
      expect(isVisionModel(model)).toBe(true)
      expect(model.inputModalities).toEqual(['text', 'image'])
    }

    for (const apiModelId of ['MiniCPM-V-4.7-35B-A3B', 'MiniCPM-V-4.7-1B', 'MiniCPM5-2B', 'Qwen4-35B-A3B']) {
      expect(resolveServed(apiModelId).capabilities).toContain('structured-output')
    }

    const qwen4 = resolveServed('Qwen4-35B-A3B')
    expect(qwen4).toMatchObject({ contextWindow: 1048576, maxOutputTokens: 262144 })
    expect(qwen4.capabilities).toEqual(expect.arrayContaining(['function-call', 'reasoning']))
    expect(qwen4.reasoning?.selectableEfforts).toEqual(['none', 'low', 'high', 'xhigh'])

    const free = { perMillionTokens: 0, currency: 'USD' }
    for (const apiModelId of [
      'DeepSeek-V4.1-Flash',
      'DeepSeek-V4-Flash',
      'Qwen3.8-27B',
      'Qwen4-35B-A3B',
      'Gemma-4-31B-IT',
      'MiniCPM-V-4.7-35B-A3B',
      'MiniCPM-V-4.7-1B',
      'MiniCPM5-2B'
    ]) {
      expect(resolveServed(apiModelId).pricing).toEqual({
        input: free,
        output: free,
        cacheRead: free,
        cacheWrite: free
      })
    }
  })

  it('uses model-level endpointTypes when projecting summaryOptions for multi-endpoint providers', () => {
    const context = {
      id: 'custom-multi',
      presetProviderId: null,
      defaultChatEndpoint: 'openai-chat-completions',
      endpointConfigs: {
        'openai-chat-completions': { adapterFamily: 'openai-compatible' },
        'openai-responses': { adapterFamily: 'openai', dialect: { reasoningSummary: true } }
      }
    } as const

    const withResponses = providerRegistryService.resolveModel(context, 'o3', ['openai-responses'])
    expect(withResponses.presetModel).not.toBeNull()
    expect(
      mergePresetModel(
        withResponses.presetModel!,
        withResponses.registryOverride,
        context.id,
        withResponses.reasoningProfile.wire,
        withResponses.reasoningProfile.support
      ).reasoning?.summaryOptions
    ).toEqual(['auto', 'concise', 'detailed'])

    const withoutModelEndpoints = providerRegistryService.resolveModel(context, 'o3')
    expect(
      mergePresetModel(
        withoutModelEndpoints.presetModel!,
        withoutModelEndpoints.registryOverride,
        context.id,
        withoutModelEndpoints.reasoningProfile.wire,
        withoutModelEndpoints.reasoningProfile.support
      ).reasoning?.summaryOptions
    ).toBeUndefined()

    const disabledContext = {
      ...context,
      endpointConfigs: {
        ...context.endpointConfigs,
        'openai-responses': { adapterFamily: 'openai', dialect: { reasoningSummary: false } }
      }
    }
    const disabled = providerRegistryService.resolveModel(disabledContext, 'o3', ['openai-responses'])
    expect(
      mergePresetModel(
        disabled.presetModel!,
        disabled.registryOverride,
        disabledContext.id,
        disabled.reasoningProfile.wire,
        disabled.reasoningProfile.support
      ).reasoning?.summaryOptions
    ).toBeUndefined()
  })

  it('falls back to registryOverride.endpointTypes when modelEndpointTypes is empty', () => {
    const context = {
      id: 'opencode',
      presetProviderId: 'opencode',
      defaultChatEndpoint: 'openai-chat-completions'
    } as const

    const withoutEndpoints = providerRegistryService.resolveModel(context, 'gpt-5.6-luna')
    const withEmptyEndpoints = providerRegistryService.resolveModel(context, 'gpt-5.6-luna', [])

    expect(withoutEndpoints.registryOverride?.endpointTypes).toEqual(['openai-responses'])
    expect(withEmptyEndpoints.reasoningProfile.format).toBe('openai-responses')
    expect(withEmptyEndpoints.reasoningProfile).toEqual(withoutEndpoints.reasoningProfile)
  })

  it('resolves UncensoredLabs offers with host-authoritative pricing, capabilities, and effort vocabularies across endpoints', () => {
    const resolveServed = (
      apiModelId: string,
      defaultChatEndpoint:
        | 'openai-chat-completions'
        | 'openai-responses'
        | 'anthropic-messages' = 'openai-chat-completions'
    ) => {
      const context = {
        id: 'uncensoredlabs',
        presetProviderId: 'uncensoredlabs',
        defaultChatEndpoint
      } as const
      const { presetModel, registryOverride, reasoningProfile } = providerRegistryService.resolveModel(
        context,
        apiModelId
      )
      if (!presetModel) throw new Error(`${apiModelId} did not match the registry`)
      return mergePresetModel(
        presetModel,
        registryOverride,
        context.id,
        reasoningProfile.wire,
        reasoningProfile.support
      )
    }

    const deepseek = resolveServed('deepseek-v4.1-flash-1214')
    expect(deepseek).toMatchObject({ contextWindow: 1048576, maxOutputTokens: 131072 })
    expect(createAiUsagePricingSnapshot(deepseek.pricing, '2026-12-22T00:00:00.000Z')).toEqual({
      currency: 'USD',
      inputPerMillionTokens: 0.04,
      outputPerMillionTokens: 0.12,
      cacheReadPerMillionTokens: 0.003,
      capturedAt: '2026-12-22T00:00:00.000Z'
    })
    expect(deepseek.reasoning?.selectableEfforts).toEqual(['none', 'low', 'high', 'max'])

    // MiniMax M3.1 Flash narrows canonical efforts (drops medium/xhigh) and drops video across all 3 endpoints.
    for (const endpoint of ['openai-chat-completions', 'openai-responses', 'anthropic-messages'] as const) {
      const minimax = resolveServed('minimax-m3.1-flash', endpoint)
      expect(minimax).toMatchObject({ contextWindow: 1048576, maxOutputTokens: 512000 })
      expect(minimax.reasoning?.selectableEfforts).toEqual(['low', 'high', 'max'])
      expect(isVisionModel(minimax)).toBe(true)
      expect(isVideoModel(minimax)).toBe(false)
      expect(createAiUsagePricingSnapshot(minimax.pricing, '2026-12-22T00:00:00.000Z')).toEqual({
        currency: 'USD',
        inputPerMillionTokens: 0.02,
        outputPerMillionTokens: 0.08,
        cacheReadPerMillionTokens: 0.002,
        capturedAt: '2026-12-22T00:00:00.000Z'
      })
    }

    // Kimi K3.1 Pro must not inherit Moonshot's $2/M cacheWrite rate into usage snapshots.
    const kimi = resolveServed('kimi-k3.1-pro')
    expect(kimi).toMatchObject({ contextWindow: 1048576, maxOutputTokens: 131072 })
    expect(isVisionModel(kimi)).toBe(true)
    expect(isVideoModel(kimi)).toBe(false)
    const kimiSnapshot = createAiUsagePricingSnapshot(kimi.pricing, '2026-12-22T00:00:00.000Z')
    expect(kimiSnapshot).toEqual({
      currency: 'USD',
      inputPerMillionTokens: 0.25,
      outputPerMillionTokens: 2.5,
      cacheReadPerMillionTokens: 0.15,
      capturedAt: '2026-12-22T00:00:00.000Z'
    })
    expect(kimiSnapshot).not.toHaveProperty('cacheWritePerMillionTokens')

    // Vision-enabled -abliterated offers expose image recognition while text-only GLM-5.3 Abliterated does not.
    for (const apiModelId of [
      'deepseek-v4.1-flash-1214-abliterated',
      'mistral-5-nano-abliterated',
      'kimi-k3.1-pro-abliterated',
      'qwen4-35b-a3b-abliterated',
      'glm-5.3-flash-abliterated'
    ]) {
      const model = resolveServed(apiModelId)
      expect(isVisionModel(model), apiModelId).toBe(true)
      expect(model.inputModalities, apiModelId).toEqual(['text', 'image'])
      expect(model.capabilities, apiModelId).toEqual(
        expect.arrayContaining(['function-call', 'image-recognition', 'reasoning'])
      )
    }

    const glmTextOnly = resolveServed('glm-5.3-abliterated')
    expect(isVisionModel(glmTextOnly)).toBe(false)
    expect(glmTextOnly.inputModalities).toEqual(['text'])
    expect(glmTextOnly.capabilities).toEqual(['function-call', 'reasoning'])
    expect(glmTextOnly.reasoning?.selectableEfforts).toEqual(['low', 'high', 'max'])
    expect(createAiUsagePricingSnapshot(glmTextOnly.pricing, '2026-12-22T00:00:00.000Z')).toEqual({
      currency: 'USD',
      inputPerMillionTokens: 1,
      outputPerMillionTokens: 2,
      cacheReadPerMillionTokens: 0.15,
      capturedAt: '2026-12-22T00:00:00.000Z'
    })
  })
})
