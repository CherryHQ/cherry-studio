import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { mergePresetModel, providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { isAudioModel, isVisionModel } from '@shared/utils/model'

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
    vi.mocked(application.get('DbService').getDb).mockReset()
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

  describe('Ollama image model tags', () => {
    beforeEach(() => {
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId: 'ollama',
          presetProviderId: 'ollama',
          name: 'Ollama',
          isEnabled: true,
          orderKey: 'a0'
        })
        .run()
    })

    it('keeps image capabilities, distinct names and raw IDs for pulled variants', () => {
      const variants = [
        ['x/z-image-turbo', 'Z-Image Turbo'],
        ['x/z-image-turbo:fp8', 'X: Z-Image Turbo (fp8)'],
        ['x/z-image-turbo:bf16', 'X: Z-Image Turbo (bf16)'],
        ['x/flux2-klein:fp8', 'X: FLUX.2 Klein (fp8)']
      ]
      const models = providerRegistryService.resolveModels(
        'ollama',
        variants.map(([apiModelId]) => apiModelId)
      )

      expect(models).toMatchObject(
        variants.map(([apiModelId, name]) => ({
          id: `ollama::${apiModelId}`,
          apiModelId,
          name,
          capabilities: ['image-generation'],
          outputModalities: ['image']
        }))
      )
    })

    it.each([
      ['x/z-image-turbo:fp8', ['numInferenceSteps', 'seed', 'size']],
      ['x/flux2-klein:fp8', ['seed', 'size']]
    ])('returns Ollama generation controls for %s', (apiModelId, fields) => {
      const support = providerRegistryService.getImageGenerationSupport('ollama', apiModelId)

      expect(support).not.toBeNull()
      expect(Object.keys(support?.modes.generate?.supports ?? {}).sort()).toEqual(fields)
    })

    it('keeps undeclared pulls out of image generation and selects the matching GPT OSS size', () => {
      const [qwen, gptOss, unknown] = providerRegistryService.resolveModels('ollama', [
        'qwen2.5:7b',
        'gpt-oss:20b',
        'x/unknown-image:fp8'
      ])

      expect(qwen.capabilities).not.toContain('image-generation')
      expect(gptOss.capabilities).not.toContain('image-generation')
      expect(gptOss.presetModelId).toBe('gpt-oss-20b')
      expect(unknown.capabilities).not.toContain('image-generation')
    })
  })
})
