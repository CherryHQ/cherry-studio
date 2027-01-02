import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { modelHandlers } from '@data/api/handlers/models'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { modelService } from '@data/services/ModelService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import {
  getRawModelId,
  isEmbeddingModel,
  isFunctionCallingModel,
  isGatewayRoutableModel,
  isNonChatModel,
  isVisionModel
} from '@shared/utils/model'

describe('ProviderRegistryService provider-owned model metadata', () => {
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
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'workflow-server',
        presetProviderId: 'comfyui',
        name: 'Workflows',
        orderKey: 'a0'
      })
      .run()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    providerRegistryService.clearCache()
  })

  function insertNvidiaProvider() {
    const providerId = 'nvidia'
    dbh.db
      .insert(userProviderTable)
      .values({ providerId, presetProviderId: providerId, name: 'NVIDIA', orderKey: 'a1' })
      .run()
    return providerId
  }

  it('keeps NVIDIA embeddings out of chat after sync and batch creation', async () => {
    const providerId = insertNvidiaProvider()
    const nemotronIds = ['nvidia/nemotron-3.5-embed-1b', 'nvidia/nemotron-3.5-embed-8b']
    const embeddingIds = [
      'nvidia/embed-qa-4',
      'nvidia/nv-embedqa-mistral-7b-v2',
      'snowflake/arctic-embed-l',
      'nvidia/llama-3.2-nv-embedqa-1b-v1',
      ...nemotronIds,
      'nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1',
      'nvidia/nvclip'
    ]
    const chatId = 'nvidia/nemotron-3-super-120b-a12b'
    const resolved = providerRegistryService.resolveModels(providerId, [...embeddingIds, chatId])
    await modelHandlers['/models'].POST({
      body: resolved.map((model) => ({ providerId, modelId: getRawModelId(model), name: model.name }))
    })
    providerRegistryService.clearCache()
    const saved = modelService.list({ providerId })

    for (const models of [resolved, saved]) {
      const embeddings = models.filter(isEmbeddingModel)
      expect.soft(embeddings.map(getRawModelId).sort()).toEqual([...embeddingIds].sort())
      expect.soft(models.filter((m) => !isNonChatModel(m)).map((m) => m.apiModelId)).toEqual([chatId])
      expect.soft(models.filter(isGatewayRoutableModel).map((m) => m.apiModelId)).toEqual([chatId])
      for (const model of embeddings) {
        expect(model.presetModelId).toBeTruthy()
        expect(model.outputModalities).toEqual(['vector'])
        if (nemotronIds.includes(getRawModelId(model))) {
          expect.soft(model.inputModalities).toEqual(['text', 'image'])
          expect.soft(isVisionModel(model)).toBe(true)
        }
      }
    }
    const rows = dbh.db.select().from(userModelTable).all()
    expect(saved.find((model) => model.apiModelId === chatId)).toMatchObject({ isEnabled: true, isHidden: false })
    const storedEmbeddings = rows.filter((row) => embeddingIds.includes(row.modelId))
    expect(storedEmbeddings).toHaveLength(8)
    for (const row of storedEmbeddings) {
      expect(row.presetModelId).toBeTruthy()
      expect(row.capabilities).toBeNull()
      expect(row.outputModalities).toBeNull()
    }
  })

  it.each([
    { modelId: 'nvidia/nvclip', vision: true },
    { modelId: 'nvidia/embed-qa-4', vision: false }
  ])('inherits the Sync classification after manually saving and reloading $modelId', async ({ modelId, vision }) => {
    const providerId = insertNvidiaProvider()
    const [synced] = providerRegistryService.resolveModels(providerId, [modelId])
    const createdResult = await modelHandlers['/models'].POST({
      body: [{ providerId, modelId, name: modelId, group: 'nvidia' }]
    })
    const [created] = Array.isArray(createdResult) ? createdResult : createdResult.data
    providerRegistryService.clearCache()
    const [saved] = modelService.list({ providerId })

    for (const model of [created, saved]) {
      expect(model).toMatchObject({
        capabilities: synced.capabilities,
        inputModalities: synced.inputModalities,
        outputModalities: synced.outputModalities
      })
      expect(isEmbeddingModel(model)).toBe(true)
      expect(isVisionModel(model)).toBe(vision)
      expect(isNonChatModel(model)).toBe(true)
      expect(isGatewayRoutableModel(model)).toBe(false)
    }
    const [row] = dbh.db.select().from(userModelTable).all()
    expect(row.presetModelId).toBeTruthy()
    expect(row).toMatchObject({ capabilities: null, inputModalities: null, outputModalities: null })
  })

  it.each([{ capabilities: [] }, { capabilities: ['rerank' as const] }])(
    'keeps a manual NVIDIA capability override of $capabilities after reload',
    async ({ capabilities }) => {
      const providerId = insertNvidiaProvider()
      const modelId = 'nvidia/nvclip'
      await modelHandlers['/models'].POST({
        body: [{ providerId, modelId, name: modelId, group: 'nvidia', capabilities }]
      })
      providerRegistryService.clearCache()
      expect(modelService.getByKey(providerId, modelId).capabilities).toEqual(capabilities)
    }
  )

  it.each(['qwen-image-edit', 'gpt-image-1', 'flux-2-pro', 'deepseek-r1', 'folder/my-workflow'])(
    'keeps workflow %s independent of global model names across resolve, create and read',
    (modelId) => {
      const providerId = 'workflow-server'
      const [resolved] = providerRegistryService.resolveModels(providerId, [modelId])
      expect(resolved).toMatchObject({
        apiModelId: modelId,
        presetModelId: null,
        capabilities: ['image-generation'],
        inputModalities: ['text'],
        outputModalities: ['image'],
        supportsStreaming: false
      })
      expect(resolved.reasoning).toBeUndefined()
      modelService.create([
        {
          dto: { providerId, modelId, name: 'My workflow' },
          registryData: providerRegistryService.lookupModel(providerId, modelId)
        }
      ])
      const [stored] = dbh.db.select().from(userModelTable).all()
      expect(stored.presetModelId).toBeNull()
      providerRegistryService.clearCache()
      const read = modelService.getByKey(providerId, modelId)
      expect(read).toMatchObject({
        name: 'My workflow',
        apiModelId: modelId,
        presetModelId: null,
        capabilities: ['image-generation'],
        supportsStreaming: false
      })
      expect(read.reasoning).toBeUndefined()
      expect(providerRegistryService.getImageGenerationSupport(providerId, modelId)).toEqual({
        modes: { generate: { supports: { seed: { type: 'text' } } } }
      })
    }
  )

  it('ignores an old catalog association while preserving saved display and user state', () => {
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'workflow-server::qwen-image-edit',
        providerId: 'workflow-server',
        modelId: 'qwen-image-edit',
        presetModelId: 'qwen-image-edit',
        name: 'My saved workflow',
        notes: 'Keep this',
        isEnabled: false,
        isHidden: true,
        orderKey: 'a0'
      })
      .run()
    expect(modelService.getByKey('workflow-server', 'qwen-image-edit')).toMatchObject({
      name: 'My saved workflow',
      notes: 'Keep this',
      isEnabled: false,
      isHidden: true,
      presetModelId: null,
      capabilities: ['image-generation'],
      inputModalities: ['text'],
      imageGeneration: { modes: { generate: { supports: { seed: { type: 'text' } } } } }
    })
  })

  it('does not assign a bundled endpoint to an untyped Ace model', () => {
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'ace', presetProviderId: 'acedatacloud', name: 'Ace', orderKey: 'b0' })
      .run()
    const modelId = 'custom-alias'
    const [resolved] = providerRegistryService.resolveModels('ace', [modelId])
    expect(resolved.endpointTypes ?? []).toEqual([])
    modelService.create([
      {
        dto: { providerId: 'ace', modelId },
        registryData: providerRegistryService.lookupModel('ace', modelId)
      }
    ])
    providerRegistryService.clearCache()
    const model = modelService.getByKey('ace', modelId)
    expect(model.endpointTypes ?? []).toEqual([])
    expect(isFunctionCallingModel(model)).toBe(false)
    expect(model.contextWindow).toBeUndefined()
    expect(model.pricing).toBeUndefined()
    modelService.update('ace', modelId, { capabilities: ['image-recognition'] })
    const visionModel = modelService.getByKey('ace', modelId)
    expect(isVisionModel(visionModel)).toBe(true)
    expect(isFunctionCallingModel(visionModel)).toBe(false)
  })

  it('reads back the explicitly discovered vision input after importing an Ace model', () => {
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'my-ace', presetProviderId: 'acedatacloud', name: 'Ace', orderKey: 'b0' })
      .run()
    const modelId = 'vision-fixture'
    modelService.create([
      {
        dto: {
          providerId: 'my-ace',
          modelId,
          capabilities: ['image-recognition'],
          inputModalities: ['text', 'image']
        },
        registryData: providerRegistryService.lookupModel('my-ace', modelId)
      }
    ])
    providerRegistryService.clearCache()
    const saved = modelService.getByKey('my-ace', modelId)
    expect(saved.inputModalities).toEqual(['text', 'image'])
    expect(isFunctionCallingModel(saved)).toBe(false)
  })

  it('keeps catalog matching for ordinary providers', () => {
    const result = providerRegistryService.resolveModel({ id: 'openai', presetProviderId: 'openai' }, 'gpt-image-1')
    expect(result.presetModel?.id).toBe('gpt-image-1')
  })
})
