import type { ProviderV3 } from '@ai-sdk/provider'
import { describe, expect, it, vi } from 'vitest'

import {
  assemblePortableSdkConfig,
  coreExtensions,
  ExtensionRegistry,
  formatBaseURL,
  formatNewApiBaseURL,
  OllamaTagsResponseSchema,
  OmlxModelStatusResponseSchema,
  OpenAIModelsResponseSchema,
  portableCustomExtensions,
  ProviderExtension,
  RuntimeExecutor,
  type RuntimeProviderCallEvent
} from '../runtime'
import { ENDPOINT_TYPE, SystemProviderIds } from '../types'
import { resolveEffectiveEndpoint, resolveProviderOptionsKey, resolveWireModelId } from '../wire'

function mockProviderV3(id = 'openai'): ProviderV3 {
  return {
    specificationVersion: 'v3',
    languageModel: vi.fn((modelId: string) => ({
      specificationVersion: 'v3',
      provider: id,
      modelId,
      supportedUrls: {},
      doGenerate: vi.fn(),
      doStream: vi.fn()
    })) as any,
    embeddingModel: vi.fn((modelId: string) => ({
      specificationVersion: 'v3',
      provider: id,
      modelId,
      maxEmbeddingsPerCall: 8,
      supportsParallelCalls: false,
      doEmbed: vi.fn(async ({ values }: { values: string[] }) => ({
        embeddings: values.map(() => [0.1, 0.2]),
        usage: { tokens: values.length },
        warnings: []
      }))
    })) as any,
    imageModel: vi.fn() as any
  }
}

describe('@cherrystudio/model-runtime/runtime', () => {
  it('lazily seeds ExtensionRegistry with coreExtensions and stays empty after clear()', () => {
    const registry = new ExtensionRegistry(() => coreExtensions)
    expect(registry.has('openai')).toBe(true)
    expect(registry.has('azure-anthropic')).toBe(true)
    expect(portableCustomExtensions.length).toBe(15)

    registry.clear()
    expect(registry.getAll()).toEqual([])
    expect(registry.has('openai')).toBe(false)
  })

  it('evicts least-recently-used provider instances at maxSize=10', async () => {
    const createSpy = vi.fn((settings?: { apiKey?: string }) => mockProviderV3(settings?.apiKey))
    const ext = ProviderExtension.create({
      name: 'lru-test',
      create: createSpy
    })

    for (let i = 0; i < 11; i++) {
      await ext.createProvider({ apiKey: `k-${i}` })
    }
    expect(ext.getCacheStats().cachedInstances).toBe(10)
    expect(createSpy).toHaveBeenCalledTimes(11)

    // Cache hit on most recent entry should not call createSpy again.
    await ext.createProvider({ apiKey: 'k-10' })
    expect(createSpy).toHaveBeenCalledTimes(11)

    // Evicted oldest entry k-0 triggers re-creation.
    await ext.createProvider({ apiKey: 'k-0' })
    expect(createSpy).toHaveBeenCalledTimes(12)
  })

  it('uses injected ModelRuntimeHost capabilities inside RuntimeExecutor', async () => {
    const events: RuntimeProviderCallEvent[] = []
    let clock = 100
    const executor = RuntimeExecutor.create('openai', mockProviderV3('openai'), { apiKey: 'k' }, undefined, undefined, {
      randomUUID: () => 'custom-uuid-1',
      now: () => 1700000000000,
      perfNow: () => (clock += 25)
    })

    await executor.embedMany({
      model: 'text-embedding-3-small',
      values: ['hello'],
      onProviderCall: (event) => events.push(event)
    })

    expect(events).toEqual([
      {
        modality: 'embedding',
        requestId: 'ai-core:embedding:custom-uuid-1',
        providerId: 'openai',
        modelId: 'text-embedding-3-small',
        usage: { tokens: 1 },
        metrics: { timeCompletionMs: 25 },
        completedAt: 1700000000000
      }
    ])
  })

  it('resolves endpoints, wire model IDs, providerOptions namespaces, URLs, and listing schemas', () => {
    const provider = {
      id: 'aihubmix',
      presetProviderId: 'aihubmix',
      authType: 'api-key' as const,
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://aihubmix.com' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://aihubmix.com' }
      },
      settings: {}
    }
    const model = {
      id: 'aihubmix::claude-sonnet-4',
      providerId: 'aihubmix',
      apiModelId: 'claude-sonnet-4',
      capabilities: []
    }
    const resolved = resolveEffectiveEndpoint(provider, model)
    expect(resolved.endpointType).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    expect(resolved.providerOptionsKey).toBe('anthropic')

    const sdk = assemblePortableSdkConfig({
      provider,
      model,
      resolvedEndpoint: resolved,
      config: { providerId: 'aihubmix', providerSettings: { apiKey: 'k' } }
    })
    expect(sdk.providerOptionsKey).toBe('anthropic')
    expect(sdk.modelId).toBe('claude-sonnet-4')

    expect(
      resolveWireModelId(
        { id: 'google::models/gemini-2.5-flash', apiModelId: 'models/gemini-2.5-flash' },
        ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      )
    ).toBe('gemini-2.5-flash')
    expect(resolveProviderOptionsKey(SystemProviderIds.dmxapi, { endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES })).toBe(
      'openai'
    )

    expect(
      formatBaseURL('https://generativelanguage.googleapis.com/v1beta', provider, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    ).toBe('https://generativelanguage.googleapis.com/v1beta/openai')
    expect(formatNewApiBaseURL('https://proxy.example.com/v1beta', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)).toBe(
      'https://proxy.example.com/v1'
    )

    const parsedOpenAI = OpenAIModelsResponseSchema.parse({ data: [{ id: 'gpt-4o' }, { bad: true }] })
    expect(parsedOpenAI.data).toHaveLength(1)
    expect(parsedOpenAI.skippedModelCount).toBe(1)

    expect(OllamaTagsResponseSchema.parse({ models: [{ name: 'qwen3:8b' }] }).models[0].name).toBe('qwen3:8b')
    expect(
      OmlxModelStatusResponseSchema.parse({
        models: [{ id: 'm1', model_alias: '', max_context_window: null, max_tokens: null }]
      }).models[0]
    ).toEqual({
      id: 'm1',
      model_alias: undefined,
      max_context_window: undefined,
      max_tokens: undefined
    })
  })
})
