import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CreateModelInput } from '@data/services/ModelService'
import { DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import {
  BulkUpdateModelsSchema,
  CreateModelsSchema,
  DeleteModelsQuerySchema,
  MODELS_BATCH_MAX_ITEMS,
  MODELS_DELETE_MAX_IDS,
  UpdateModelSchema
} from '@shared/data/api/schemas/models'

import { mockMainLoggerService } from '../../../../../../tests/__mocks__/MainLoggerService'

const {
  listMock,
  getByKeyMock,
  updateMock,
  deleteMock,
  bulkDeleteMock,
  createMock,
  bulkUpdateMock,
  reconcileForProviderMock,
  getEffectiveProviderContextMock,
  resolveModelMock,
  resolveModelsMock,
  getImageGenerationSupportMock,
  reorderMock,
  reorderBatchMock
} = vi.hoisted(() => ({
  listMock: vi.fn(),
  getByKeyMock: vi.fn(),
  updateMock: vi.fn(),
  deleteMock: vi.fn(),
  bulkDeleteMock: vi.fn(),
  createMock: vi.fn(),
  bulkUpdateMock: vi.fn(),
  reconcileForProviderMock: vi.fn(),
  getEffectiveProviderContextMock: vi.fn(),
  resolveModelMock: vi.fn(),
  resolveModelsMock: vi.fn(),
  getImageGenerationSupportMock: vi.fn(),
  reorderMock: vi.fn(),
  reorderBatchMock: vi.fn()
}))

vi.mock('@data/services/ModelService', () => ({
  modelService: {
    list: listMock,
    getByKey: getByKeyMock,
    update: updateMock,
    delete: deleteMock,
    bulkDelete: bulkDeleteMock,
    create: createMock,
    bulkUpdate: bulkUpdateMock,
    reconcileForProvider: reconcileForProviderMock,
    reorder: reorderMock,
    reorderBatch: reorderBatchMock
  }
}))

vi.mock('@data/services/ProviderRegistryService', () => ({
  providerRegistryService: {
    getEffectiveProviderContext: getEffectiveProviderContextMock,
    resolveModel: resolveModelMock,
    resolveModels: resolveModelsMock,
    getImageGenerationSupport: getImageGenerationSupportMock
  }
}))

import { modelHandlers } from '../models'

const DISABLED_REASONING_PROFILE = { format: 'none', wire: { disabled: true } } as const

beforeEach(() => {
  vi.clearAllMocks()
  getEffectiveProviderContextMock.mockImplementation((providerId: string) => ({ providerId }))
})

describe('Model handler validation', () => {
  it('distinguishes setting, omitting, and clearing positive model token limits', () => {
    expect(UpdateModelSchema.parse({ contextWindow: 128_000 })).toEqual({ contextWindow: 128_000 })
    expect(UpdateModelSchema.parse({})).not.toHaveProperty('contextWindow')
    expect(UpdateModelSchema.parse({ contextWindow: null })).toEqual({ contextWindow: null })
    expect(() => UpdateModelSchema.parse({ contextWindow: 0 })).toThrow()
  })

  it('accepts create payload arrays up to the configured limit', () => {
    const items = Array.from({ length: MODELS_BATCH_MAX_ITEMS }, (_, index) => ({
      providerId: 'openai',
      modelId: `gpt-${index}`
    }))

    expect(() => CreateModelsSchema.parse(items)).not.toThrow()
  })

  it('rejects single-object payloads for /models', () => {
    expect(() => CreateModelsSchema.parse({ providerId: 'openai', modelId: 'gpt-4o' })).toThrow()
  })

  it('rejects create payload arrays over the configured limit', () => {
    const items = Array.from({ length: MODELS_BATCH_MAX_ITEMS + 1 }, (_, index) => ({
      providerId: 'openai',
      modelId: `gpt-${index}`
    }))

    expect(() => CreateModelsSchema.parse(items)).toThrow()
  })

  it('accepts bulk update payload arrays larger than the create batch limit', () => {
    const items = Array.from({ length: MODELS_BATCH_MAX_ITEMS + 63 }, (_, index) => ({
      uniqueModelId: `cherryin::model-${index}`,
      patch: { isEnabled: false }
    }))

    expect(() => BulkUpdateModelsSchema.parse(items)).not.toThrow()
  })

  it('accepts delete query ids larger than the create batch limit', () => {
    const ids = Array.from({ length: MODELS_BATCH_MAX_ITEMS + 63 }, (_, index) => `cherryin::model-${index}`)

    expect(DeleteModelsQuerySchema.parse({ ids }).ids).toHaveLength(ids.length)
  })

  it('preserves commas inside delete query ids when passed as an array', () => {
    const ids = ['cherryin::model,with-comma', 'cherryin::model-2']

    expect(DeleteModelsQuerySchema.parse({ ids }).ids).toEqual(ids)
  })

  it('treats a string delete query id as one id without comma splitting', () => {
    const id = 'cherryin::model,with-comma'

    expect(DeleteModelsQuerySchema.parse({ ids: id }).ids).toEqual([id])
  })

  it('rejects delete query ids over the configured limit', () => {
    const ids = Array.from({ length: MODELS_DELETE_MAX_IDS + 1 }, (_, index) => `cherryin::model-${index}`)

    expect(() => DeleteModelsQuerySchema.parse({ ids })).toThrow()
  })
})

describe('/models', () => {
  it('delegates GET to modelService.list with an empty query when none is provided', async () => {
    listMock.mockReturnValueOnce([{ id: 'openai::gpt-4', providerId: 'openai' }])

    const result = await modelHandlers['/models'].GET({} as never)

    expect(listMock).toHaveBeenCalledWith({})
    expect(result).toEqual([{ id: 'openai::gpt-4', providerId: 'openai' }])
  })

  it('forwards a provided GET query to modelService.list', async () => {
    listMock.mockReturnValueOnce([])

    await modelHandlers['/models'].GET({ query: { providerId: 'openai', enabled: true } })

    expect(listMock).toHaveBeenCalledWith({ providerId: 'openai', enabled: true })
  })

  it('passes registry data to modelService.create for a single-item array', async () => {
    const registryData = {
      presetModel: { id: 'gpt-4o', name: 'GPT-4o' },
      registryOverride: null,
      reasoningProfile: { format: 'openai-chat' as const, wire: { disabled: true as const } }
    }
    resolveModelMock.mockReturnValue(registryData)
    createMock.mockReturnValue([{ id: 'openai::gpt-4o' }])

    await modelHandlers['/models'].POST({
      body: [{ providerId: 'openai', modelId: 'gpt-4o' }]
    })

    expect(getEffectiveProviderContextMock).toHaveBeenCalledWith('openai')
    expect(resolveModelMock).toHaveBeenCalledWith({ providerId: 'openai' }, 'gpt-4o')
    expect(createMock).toHaveBeenCalledWith([
      {
        dto: { providerId: 'openai', modelId: 'gpt-4o' },
        registryData
      }
    ] satisfies CreateModelInput[])
  })

  it('falls back to custom model creation when registry lookup returns NOT_FOUND', async () => {
    const warnSpy = vi.spyOn(mockMainLoggerService, 'warn').mockImplementation(() => {})
    resolveModelMock.mockImplementation(() => {
      throw DataApiErrorFactory.notFound('Registry model', 'custom-model')
    })
    createMock.mockReturnValue([{ id: 'openai::custom-model' }])

    await modelHandlers['/models'].POST({
      body: [{ providerId: 'openai', modelId: 'custom-model' }]
    })

    expect(createMock).toHaveBeenCalledWith([
      {
        dto: { providerId: 'openai', modelId: 'custom-model' },
        registryData: undefined
      }
    ] satisfies CreateModelInput[])
    expect(warnSpy).toHaveBeenCalledWith(
      'Registry lookup missed during create, falling back to custom',
      expect.objectContaining({ providerId: 'openai', modelId: 'custom-model' })
    )
  })

  it('rethrows non-NOT_FOUND registry lookup errors instead of creating custom models', async () => {
    const error = new Error('registry down')
    const errorSpy = vi.spyOn(mockMainLoggerService, 'error').mockImplementation(() => {})
    resolveModelMock.mockImplementation(() => {
      throw error
    })

    await expect(
      modelHandlers['/models'].POST({
        body: [{ providerId: 'openai', modelId: 'gpt-4o' }]
      } as any)
    ).rejects.toBe(error)

    expect(createMock).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith(
      'Registry lookup failed during create',
      expect.objectContaining({ providerId: 'openai', modelId: 'gpt-4o', error })
    )
  })

  it('accepts a bare array body and delegates to create', async () => {
    const registryData1 = {
      presetModel: { id: 'gpt-4o', name: 'GPT-4o' },
      registryOverride: null,
      reasoningProfile: DISABLED_REASONING_PROFILE
    }
    const registryData2 = {
      presetModel: { id: 'gpt-5', name: 'GPT-5' },
      registryOverride: null,
      reasoningProfile: DISABLED_REASONING_PROFILE
    }
    const created = [{ id: 'openai::gpt-4o' }, { id: 'openai::gpt-5' }]

    resolveModelMock.mockReturnValueOnce(registryData1).mockReturnValueOnce(registryData2)
    createMock.mockReturnValue(created)

    const result = await modelHandlers['/models'].POST({
      body: [
        { providerId: 'openai', modelId: 'gpt-4o' },
        { providerId: 'openai', modelId: 'gpt-5' }
      ]
    })

    expect(getEffectiveProviderContextMock).toHaveBeenCalledTimes(1)
    expect(getEffectiveProviderContextMock).toHaveBeenCalledWith('openai')
    expect(resolveModelMock).toHaveBeenNthCalledWith(1, { providerId: 'openai' }, 'gpt-4o')
    expect(resolveModelMock).toHaveBeenNthCalledWith(2, { providerId: 'openai' }, 'gpt-5')

    expect(createMock).toHaveBeenCalledWith([
      {
        dto: { providerId: 'openai', modelId: 'gpt-4o' },
        registryData: registryData1
      },
      {
        dto: { providerId: 'openai', modelId: 'gpt-5' },
        registryData: registryData2
      }
    ] satisfies CreateModelInput[])
    expect(result).toEqual(created)
  })

  it('falls back to custom model creation when registry lookup returns NOT_FOUND for one batch item', async () => {
    const warnSpy = vi.spyOn(mockMainLoggerService, 'warn').mockImplementation(() => {})
    const registryData = {
      presetModel: { id: 'gpt-4o', name: 'GPT-4o' },
      registryOverride: null,
      reasoningProfile: DISABLED_REASONING_PROFILE
    }

    resolveModelMock.mockReturnValueOnce(registryData).mockImplementationOnce(() => {
      throw DataApiErrorFactory.notFound('Model', 'my-model')
    })
    createMock.mockReturnValue([])

    await modelHandlers['/models'].POST({
      body: [
        { providerId: 'openai', modelId: 'gpt-4o' },
        { providerId: 'custom/provider', modelId: 'my-model' }
      ]
    })

    expect(createMock).toHaveBeenCalledWith([
      {
        dto: { providerId: 'openai', modelId: 'gpt-4o' },
        registryData
      },
      {
        dto: { providerId: 'custom/provider', modelId: 'my-model' },
        registryData: undefined
      }
    ] satisfies CreateModelInput[])
    expect(warnSpy).toHaveBeenCalledWith(
      'Registry lookup missed during batch create, falling back to custom',
      expect.objectContaining({ providerId: 'custom/provider', modelId: 'my-model' })
    )
  })

  it('propagates create service errors without wrapping them', async () => {
    const serviceError = DataApiErrorFactory.conflict('Model', 'openai/gpt-4o')
    const registryData = {
      presetModel: { id: 'gpt-4o', name: 'GPT-4o' },
      registryOverride: null,
      reasoningProfile: DISABLED_REASONING_PROFILE
    }

    resolveModelMock.mockReturnValueOnce(registryData)
    createMock.mockImplementationOnce(() => {
      throw serviceError
    })

    await expect(
      modelHandlers['/models'].POST({
        body: [{ providerId: 'openai', modelId: 'gpt-4o' }]
      } as any)
    ).rejects.toBe(serviceError)
  })

  it('delegates bulk PATCH to modelService.bulkUpdate', async () => {
    const updated = [{ id: 'cherryin::model-1', isEnabled: false }]
    bulkUpdateMock.mockReturnValueOnce(updated)

    const result = await modelHandlers['/models'].PATCH({
      body: [{ uniqueModelId: 'cherryin::model-1', patch: { isEnabled: false } }]
    } as any)

    expect(bulkUpdateMock).toHaveBeenCalledWith([
      { providerId: 'cherryin', modelId: 'model-1', patch: { isEnabled: false } }
    ])
    expect(result).toBe(updated)
  })
  it('delegates DELETE to modelService.bulkDelete', async () => {
    const result = await modelHandlers['/models'].DELETE({
      query: { ids: ['openai::gpt-4o', 'anthropic::claude-3-opus'] }
    } as never)

    expect(bulkDeleteMock).toHaveBeenCalledWith([
      { providerId: 'openai', modelId: 'gpt-4o' },
      { providerId: 'anthropic', modelId: 'claude-3-opus' }
    ])
    expect(result).toBeUndefined()
  })

  it('accepts a single DELETE query id and delegates to modelService.bulkDelete', async () => {
    await modelHandlers['/models'].DELETE({
      query: { ids: 'openai::gpt-4o' }
    } as never)

    expect(bulkDeleteMock).toHaveBeenCalledWith([{ providerId: 'openai', modelId: 'gpt-4o' }])
  })

  it('accepts DELETE query id arrays without splitting commas inside model ids', async () => {
    await modelHandlers['/models'].DELETE({
      query: { ids: ['openai::model,with-comma'] }
    } as never)

    expect(bulkDeleteMock).toHaveBeenCalledWith([{ providerId: 'openai', modelId: 'model,with-comma' }])
  })

  it('accepts a string DELETE query id without splitting commas inside the model id', async () => {
    await modelHandlers['/models'].DELETE({
      query: { ids: 'openai::model,with-comma' }
    } as never)

    expect(bulkDeleteMock).toHaveBeenCalledWith([{ providerId: 'openai', modelId: 'model,with-comma' }])
  })

  it('rejects malformed unique model ids before calling the service', async () => {
    await expect(
      modelHandlers['/models'].DELETE({
        query: { ids: 'not-a-unique-id' }
      } as never)
    ).rejects.toThrow('Must be a valid UniqueModelId')

    expect(bulkDeleteMock).not.toHaveBeenCalled()
  })
})

describe('/models/:uniqueModelId*', () => {
  it('splits a slash-containing uniqueModelId at the first :: and forwards GET', async () => {
    const model = { id: 'fireworks::accounts/fireworks/models/deepseek-v3p2' }
    getByKeyMock.mockReturnValueOnce(model)

    const result = await modelHandlers['/models/:uniqueModelId*'].GET({
      params: { uniqueModelId: 'fireworks::accounts/fireworks/models/deepseek-v3p2' }
    } as never)

    expect(getByKeyMock).toHaveBeenCalledWith('fireworks', 'accounts/fireworks/models/deepseek-v3p2')
    expect(result).toBe(model)
  })

  it('splits a slash-containing uniqueModelId at the first :: and forwards PATCH with body', async () => {
    const updated = { id: 'qwen::qwen/qwen3-vl', isEnabled: false }
    updateMock.mockReturnValueOnce(updated)

    const result = await modelHandlers['/models/:uniqueModelId*'].PATCH({
      params: { uniqueModelId: 'qwen::qwen/qwen3-vl' },
      body: { isEnabled: false }
    } as never)

    expect(updateMock).toHaveBeenCalledWith('qwen', 'qwen/qwen3-vl', { isEnabled: false })
    expect(result).toBe(updated)
  })

  it('forwards an explicit null model limit as a clear operation', async () => {
    updateMock.mockReturnValueOnce({ id: 'openai::gpt-4o' })

    await modelHandlers['/models/:uniqueModelId*'].PATCH({
      params: { uniqueModelId: 'openai::gpt-4o' },
      body: { maxOutputTokens: null }
    } as never)

    expect(updateMock).toHaveBeenCalledWith('openai', 'gpt-4o', { maxOutputTokens: null })
  })
  it('splits a slash-containing uniqueModelId at the first :: and forwards DELETE', async () => {
    deleteMock.mockReturnValueOnce(undefined)

    const result = await modelHandlers['/models/:uniqueModelId*'].DELETE({
      params: { uniqueModelId: 'fireworks::accounts/fireworks/models/deepseek-v3p2' }
    } as never)

    expect(deleteMock).toHaveBeenCalledWith('fireworks', 'accounts/fireworks/models/deepseek-v3p2')
    expect(result).toBeUndefined()
  })

  it('splits on the FIRST :: when the modelId itself contains ::', async () => {
    const model = { id: 'openai::ns::model' }
    getByKeyMock.mockReturnValueOnce(model)

    await modelHandlers['/models/:uniqueModelId*'].GET({
      params: { uniqueModelId: 'openai::ns::model' }
    } as never)

    expect(getByKeyMock).toHaveBeenCalledWith('openai', 'ns::model')
  })

  it.each([
    ['empty modelId', 'openai::', 'openai', ''],
    ['empty providerId', '::gpt-4', '', 'gpt-4']
  ])('passes %s through to the service (contract pinned)', async (_label, uniqueModelId, providerId, modelId) => {
    getByKeyMock.mockReturnValueOnce(null)

    await modelHandlers['/models/:uniqueModelId*'].GET({
      params: { uniqueModelId }
    } as never)

    expect(getByKeyMock).toHaveBeenCalledWith(providerId, modelId)
  })

  it('rejects an id missing the :: separator with a 422 validation error', async () => {
    await expect(
      modelHandlers['/models/:uniqueModelId*'].GET({ params: { uniqueModelId: 'no-separator' } } as never)
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR })

    expect(getByKeyMock).not.toHaveBeenCalled()
  })

  it('propagates service errors without wrapping them', async () => {
    const serviceError = DataApiErrorFactory.notFound('Model', 'openai/missing')
    getByKeyMock.mockImplementationOnce(() => {
      throw serviceError
    })

    await expect(
      modelHandlers['/models/:uniqueModelId*'].GET({ params: { uniqueModelId: 'openai::missing' } } as never)
    ).rejects.toBe(serviceError)
  })
})

describe('/models:reorder/:uniqueModelId*', () => {
  it('forwards a slash-containing uniqueModelId verbatim with the parsed anchor', async () => {
    await modelHandlers['/models:reorder/:uniqueModelId*'].PATCH({
      params: { uniqueModelId: 'qwen::qwen/qwen3-vl' },
      body: { position: 'first' }
    } as never)

    // The service needs the full UniqueModelId, not a split pair: the move is
    // scoped by provider, and the id is the only thing that carries it.
    expect(reorderMock).toHaveBeenCalledWith('qwen::qwen/qwen3-vl', { position: 'first' })
  })

  it('accepts a relative anchor', async () => {
    await modelHandlers['/models:reorder/:uniqueModelId*'].PATCH({
      params: { uniqueModelId: 'openai::gpt-5' },
      body: { after: 'openai::o3' }
    })

    expect(reorderMock).toHaveBeenCalledWith('openai::gpt-5', { after: 'openai::o3' })
  })

  it('rejects an id missing the :: separator with a 422 validation error', async () => {
    await expect(
      modelHandlers['/models:reorder/:uniqueModelId*'].PATCH({
        params: { uniqueModelId: 'no-separator' },
        body: { position: 'first' }
      } as never)
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR })

    expect(reorderMock).not.toHaveBeenCalled()
  })

  it('rejects a body that is not one of the three anchor shapes', async () => {
    await expect(
      modelHandlers['/models:reorder/:uniqueModelId*'].PATCH({
        params: { uniqueModelId: 'openai::gpt-5' },
        body: { position: 'middle' }
      } as never)
    ).rejects.toThrow()

    expect(reorderMock).not.toHaveBeenCalled()
  })

  it('is reachable through the real route table', async () => {
    const { ApiServer } = await import('../../core/ApiServer')
    const server = new (ApiServer as any)(modelHandlers)

    const response = await server.handleRequest({
      id: 'req_reorder',
      method: 'PATCH',
      path: '/models:reorder/openai::gpt-5',
      body: { position: 'first' },
      metadata: { timestamp: Date.now() }
    })

    expect(response.status).toBe(200)
    expect(reorderMock).toHaveBeenCalledWith('openai::gpt-5', { position: 'first' })
  })

  it('does not shadow an ordinary row update whose model id ends with /order', async () => {
    const { ApiServer } = await import('../../core/ApiServer')
    const server = new (ApiServer as any)(modelHandlers)
    const id = 'qwen::qwen/order'
    updateMock.mockReturnValueOnce({ id })
    const response = await server.handleRequest({
      id: 'req_update_suffix',
      method: 'PATCH',
      path: `/models/${id}`,
      body: { isEnabled: false },
      metadata: { timestamp: Date.now() }
    })

    expect(response.status).toBe(200)
    expect(updateMock).toHaveBeenCalledWith('qwen', 'qwen/order', { isEnabled: false })
    expect(reorderMock).not.toHaveBeenCalled()
  })

  it('routes a slash-bearing id through the real route table', async () => {
    const { ApiServer } = await import('../../core/ApiServer')
    const server = new (ApiServer as any)(modelHandlers)

    const response = await server.handleRequest({
      id: 'req_reorder_slash',
      method: 'PATCH',
      path: '/models:reorder/qwen::qwen/qwen3-vl',
      body: { position: 'last' },
      metadata: { timestamp: Date.now() }
    })

    expect(response.status).toBe(200)
    expect(reorderMock).toHaveBeenCalledWith('qwen::qwen/qwen3-vl', { position: 'last' })
  })
})

describe('/models/order:batch', () => {
  it('forwards the parsed moves to the service', async () => {
    const moves = [
      { id: 'openai::gpt-5', anchor: { after: 'openai::o3' } },
      { id: 'openai::o3', anchor: { position: 'first' } as const }
    ]

    await modelHandlers['/models/order:batch'].PATCH({ body: { moves } })

    expect(reorderBatchMock).toHaveBeenCalledWith(moves)
  })

  it('rejects an empty move list at the transport layer', async () => {
    // `OrderBatchRequestSchema` requires at least one move, so a caller can
    // never reach the service's empty-batch guard over HTTP.
    await expect(modelHandlers['/models/order:batch'].PATCH({ body: { moves: [] } })).rejects.toThrow()

    expect(reorderBatchMock).not.toHaveBeenCalled()
  })

  it('rejects a move entry without an anchor', async () => {
    await expect(
      modelHandlers['/models/order:batch'].PATCH({ body: { moves: [{ id: 'openai::gpt-5' }] } } as never)
    ).rejects.toThrow()

    expect(reorderBatchMock).not.toHaveBeenCalled()
  })
})

describe('/providers/:providerId/models:resolve', () => {
  it('resolves a single ids query string through ProviderRegistryService', async () => {
    resolveModelsMock.mockReturnValueOnce([{ id: 'openai::gpt-4o' }])

    const result = await modelHandlers['/providers/:providerId/models:resolve'].GET({
      params: { providerId: 'openai' },
      query: { ids: 'gpt-4o' }
    })

    expect(resolveModelsMock).toHaveBeenCalledWith('openai', ['gpt-4o'])
    expect(result).toEqual([{ id: 'openai::gpt-4o' }])
  })

  it('resolves repeated ids arrays without a request body', async () => {
    resolveModelsMock.mockReturnValueOnce([])

    await modelHandlers['/providers/:providerId/models:resolve'].GET({
      params: { providerId: 'openai' },
      query: { ids: ['gpt-4o', 'o3'] }
    })

    expect(resolveModelsMock).toHaveBeenCalledWith('openai', ['gpt-4o', 'o3'])
  })

  it('requires caller-provided ids instead of doubling as the preset catalog endpoint', async () => {
    await expect(
      modelHandlers['/providers/:providerId/models:resolve'].GET({
        params: { providerId: 'openai' }
      } as never)
    ).rejects.toThrow()

    expect(resolveModelsMock).not.toHaveBeenCalled()
  })

  it('rejects empty ids arrays before calling the registry service', async () => {
    await expect(
      modelHandlers['/providers/:providerId/models:resolve'].GET({
        params: { providerId: 'openai' },
        query: { ids: [] }
      })
    ).rejects.toThrow()

    expect(resolveModelsMock).not.toHaveBeenCalled()
  })
})

describe('/providers/:providerId/models/:modelId*/image-generation-support', () => {
  it('forwards (providerId, modelId) to the registry service and returns the block', async () => {
    const block = {
      modes: ['generate'],
      sizes: ['1024x1024'],
      sizeMode: 'pixel',
      defaultSize: '1024x1024',
      batch: { min: 1, max: 4, default: 1 },
      supports: { seed: true }
    }
    getImageGenerationSupportMock.mockReturnValueOnce(block)

    const result = await modelHandlers['/providers/:providerId/models/:modelId*/image-generation-support'].GET({
      params: { providerId: 'silicon', modelId: 'Kwai-Kolors/Kolors' }
    })

    expect(getImageGenerationSupportMock).toHaveBeenCalledWith('silicon', 'Kwai-Kolors/Kolors')
    expect(result).toBe(block)
  })

  it('returns null when the registry has no metadata for the pair', async () => {
    getImageGenerationSupportMock.mockReturnValueOnce(null)

    const result = await modelHandlers['/providers/:providerId/models/:modelId*/image-generation-support'].GET({
      params: { providerId: 'silicon', modelId: 'unknown-model' }
    })

    expect(result).toBeNull()
  })
})
