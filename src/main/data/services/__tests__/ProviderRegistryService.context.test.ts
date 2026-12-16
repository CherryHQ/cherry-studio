import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { modelService } from '@data/services/ModelService'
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
    vi.mocked(application.get('DbService').getDb).mockReset()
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

  it('preserves a deliberate MiniMax preset ID rename', () => {
    const providerId = 'minimax'
    const modelId = 'MiniMax-M4'
    dbh.db
      .insert(userProviderTable)
      .values({ providerId, presetProviderId: providerId, name: 'MiniMax', orderKey: 'a0' })
      .run()
    modelService.create([
      { dto: { providerId, modelId }, registryData: providerRegistryService.lookupModel(providerId, modelId) }
    ])
    modelService.update(providerId, modelId, { name: 'minimax-m4' })
    expect(dbh.db.select().from(userModelTable).get()).toMatchObject({
      presetModelId: 'minimax-m4',
      name: 'minimax-m4'
    })
    expect(modelService.getByKey(providerId, modelId).name).toBe('minimax-m4')
  })

  describe('AMD GPU Cloud model names', () => {
    const providerId = 'radeon-cloud'
    const modelId = 'Qwen3.8-Flash-Next'
    const presetModelId = 'qwen3-8-flash-next'
    const id = 'radeon-cloud::Qwen3.8-Flash-Next'

    beforeEach(() => {
      dbh.db
        .insert(userProviderTable)
        .values({ providerId, presetProviderId: providerId, name: 'AMD GPU Cloud', orderKey: 'a0' })
        .run()
    })

    it('inherits the resolved catalog name without changing the served ID', () => {
      const [resolved] = providerRegistryService.resolveModels(providerId, [modelId])
      modelService.create([
        {
          dto: { providerId, modelId: resolved.apiModelId!, name: resolved.name },
          registryData: providerRegistryService.lookupModel(providerId, modelId)
        }
      ])
      expect(dbh.db.select().from(userModelTable).get()).toMatchObject({ modelId, presetModelId, name: null })
      expect(modelService.list({ providerId })).toMatchObject([{ apiModelId: modelId, name: 'Qwen 3.8 Flash Next' }])
      expect(modelService.getNamesByUniqueIdsTx(dbh.db, [id]).get(id)).toBe('Qwen 3.8 Flash Next')
      expect(modelService.getByKey(providerId, modelId)).toMatchObject({
        apiModelId: modelId,
        name: 'Qwen 3.8 Flash Next'
      })
    })

    it('resets a legacy name only on request and respects subsequent renames', () => {
      dbh.db
        .insert(userModelTable)
        .values({ id, providerId, modelId, presetModelId, name: presetModelId, orderKey: 'a0' })
        .run()
      expect(modelService.getByKey(providerId, modelId).name).toBe(presetModelId)
      expect(modelService.update(providerId, modelId, { name: null }).name).toBe('Qwen 3.8 Flash Next')
      expect(modelService.list({ providerId })).toMatchObject([{ apiModelId: modelId, name: 'Qwen 3.8 Flash Next' }])
      expect(modelService.getByKey(providerId, modelId).name).toBe('Qwen 3.8 Flash Next')
      expect(modelService.getNamesByUniqueIdsTx(dbh.db, [id]).get(id)).toBe('Qwen 3.8 Flash Next')
      expect(dbh.db.select().from(userModelTable).get()?.name).toBeNull()

      modelService.update(providerId, modelId, { name: 'My Custom Qwen' })
      expect(modelService.list({ providerId })).toMatchObject([{ apiModelId: modelId, name: 'My Custom Qwen' }])

      modelService.update(providerId, modelId, { name: presetModelId })
      expect(modelService.getByKey(providerId, modelId).name).toBe(presetModelId)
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
})
