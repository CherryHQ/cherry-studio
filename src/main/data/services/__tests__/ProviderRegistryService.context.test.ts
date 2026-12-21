import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { mergePresetModel, providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { isAudioModel, isVideoModel, isVisionModel } from '@shared/utils/model'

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

    // Inkling-2-Mini is absent from Radeon Cloud's /models list (Dec-16 response in #28193), so the preset carries no override for it.
    expect(providerRegistryService.resolveModel(context, 'Inkling-2-Mini').registryOverride).toBeNull()

    const embedding = providerRegistryService.resolveModel(context, 'Qwen3-Embedding-8B')
    expect(embedding.registryOverride).toMatchObject({
      modelId: 'qwen3-embedding-8b',
      apiModelId: 'Qwen3-Embedding-8B',
      endpointTypes: ['openai-embeddings']
    })
    expect(resolveServed('Qwen3-Embedding-8B').capabilities).toContain('embedding')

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
})
