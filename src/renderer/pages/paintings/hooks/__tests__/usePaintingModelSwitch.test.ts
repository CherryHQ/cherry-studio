import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { buildParamsSchema } from '@cherrystudio/provider-registry'
import { cacheService } from '@data/CacheService'
import type { FileEntry } from '@shared/data/types/file'
import type { ImageGenerationSupport } from '@shared/data/types/model'
import { MODALITY, MODEL_CAPABILITY, type Model } from '@shared/data/types/model'

import type { PaintingData } from '../../model/types/paintingData'
import type { ModelOption } from '../../model/types/paintingModel'
import {
  PAINTING_MODEL_PARAMS_CACHE_KEY,
  writePersistedPaintingParams
} from '../../model/utils/persistedPaintingParams'
import { usePaintingModelSwitch } from '../usePaintingModelSwitch'

const prefetchMock = vi.fn<(path: string, options?: unknown) => Promise<ImageGenerationSupport | null>>()
vi.mock('@data/hooks/useDataApi', () => ({
  prefetch: (path: string, options?: unknown) => prefetchMock(path, options)
}))

const mockUseModels = vi.fn()
vi.mock('@renderer/hooks/useModel', () => ({
  useModels: (...args: unknown[]) => mockUseModels(...args)
}))

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ error: vi.fn(), warn: vi.fn() }) }
}))

vi.mock('../../errors/paintingGenerateError', () => ({
  presentPaintingGenerateError: vi.fn()
}))

function makeModel(providerId: string, apiModelId: string, editCapable: boolean): Model {
  return {
    id: `${providerId}::${apiModelId}`,
    providerId,
    apiModelId,
    name: apiModelId,
    capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
    ...(editCapable ? { inputModalities: [MODALITY.IMAGE] } : {}),
    outputModalities: [MODALITY.IMAGE],
    supportsStreaming: false,
    isEnabled: true,
    isHidden: false
  }
}

function makeOption(providerId: string, apiModelId: string, editCapable: boolean): ModelOption<Model> {
  return { label: apiModelId, value: apiModelId, raw: makeModel(providerId, apiModelId, editCapable) }
}

const inputFile = { id: 'input-1' } as unknown as FileEntry

function basePainting(overrides: Partial<PaintingData> = {}): PaintingData {
  return {
    id: 'p1',
    providerId: 'gemini',
    mode: 'edit',
    model: 'gemini-2.5-flash-image',
    prompt: 'a cat',
    files: [],
    inputFiles: [inputFile],
    params: { size: '1024x1024' },
    ...overrides
  }
}

const sizeSupport = (sizes: string[], fallbackDefault: string): ImageGenerationSupport => ({
  modes: {
    generate: { supports: { size: { type: 'enum', options: sizes, default: fallbackDefault } } },
    edit: { supports: { size: { type: 'enum', options: sizes, default: fallbackDefault } } }
  }
})

beforeEach(() => {
  prefetchMock.mockReset()
  mockUseModels.mockReset()
  cacheService.setPersist(PAINTING_MODEL_PARAMS_CACHE_KEY, {})
})

describe('usePaintingModelSwitch size defaults', () => {
  it.each([undefined, '1024x1024'])('keeps the size implicit unless the user selected it (%s)', async (size) => {
    prefetchMock.mockImplementation(async (_path, options) => {
      const { modelId } = (options as { params: { modelId: string } }).params
      return modelId === 'gpt-image'
        ? sizeSupport(['auto', '1024x1024'], '1024x1024')
        : sizeSupport(['1024x1024'], '1024x1024')
    })
    mockUseModels.mockReturnValue({ models: [] })
    let painting = basePainting({ providerId: 'openai', model: 'gpt-image', mode: 'generate', params: { size } })
    const onPaintingChange = (updates: Partial<PaintingData>) => {
      painting = { ...painting, ...updates }
    }
    const { result, rerender } = renderHook(
      ({ current }) =>
        usePaintingModelSwitch({
          painting: current,
          onPaintingChange,
          ensureProviderCatalog: async () => []
        }),
      { initialProps: { current: painting } }
    )
    await result.current({ providerId: 'openai', modelId: 'dall-e-3' })
    expect(painting.params?.size).toBe(size)
    rerender({ current: painting })
    await result.current({ providerId: 'openai', modelId: 'gpt-image' })
    expect(painting.params?.size).toBe(size)
  })
})

describe('usePaintingModelSwitch cross-provider same model', () => {
  it('preserves params, mode and inputFiles when moving the same model to another provider', async () => {
    const support = sizeSupport(['1024x1024', '2048x2048'], '1024x1024')
    prefetchMock.mockResolvedValue(support)
    mockUseModels.mockReturnValue({ models: [] })
    const targetCatalog = [makeOption('aggregator', 'gemini-2.5-flash-image', true)]

    const onPaintingChange = vi.fn()
    const { result } = renderHook(() =>
      usePaintingModelSwitch({
        painting: basePainting(),
        onPaintingChange,
        ensureProviderCatalog: async () => targetCatalog
      })
    )

    await result.current({ providerId: 'aggregator', modelId: 'gemini-2.5-flash-image' })

    expect(prefetchMock).toHaveBeenCalledTimes(2)
    // Cross-provider diff hits both providers' registry blocks.
    const requestedProviders = prefetchMock.mock.calls.map(
      (call) => (call[1] as { params: { providerId: string } }).params.providerId
    )
    expect(requestedProviders.sort()).toEqual(['aggregator', 'gemini'])
    expect(onPaintingChange).toHaveBeenCalledTimes(1)
    const patch = onPaintingChange.mock.calls[0][0] as Partial<PaintingData>
    expect(patch.providerId).toBe('aggregator')
    expect(patch.model).toBe('gemini-2.5-flash-image')
    expect(patch.params).toEqual({ size: '1024x1024' })
    // Mode + attachments survive: only provider/model/params/inputFiles are patched.
    expect(patch).not.toHaveProperty('mode')
    expect(patch).not.toHaveProperty('inputFiles')
  })

  it('clamps params the new provider rejects while keeping mode and inputFiles', async () => {
    prefetchMock.mockImplementation(async (_path: string, options?: unknown) => {
      const params = (options as { params: { providerId: string; modelId: string } }).params
      if (params.providerId === 'gemini') return sizeSupport(['1024x1024'], '1024x1024')
      return sizeSupport(['2048x2048'], '2048x2048')
    })
    mockUseModels.mockReturnValue({ models: [] })
    const targetCatalog = [makeOption('aggregator', 'gemini-2.5-flash-image', true)]

    const onPaintingChange = vi.fn()
    const { result } = renderHook(() =>
      usePaintingModelSwitch({
        painting: basePainting(),
        onPaintingChange,
        ensureProviderCatalog: async () => targetCatalog
      })
    )

    await result.current({ providerId: 'aggregator', modelId: 'gemini-2.5-flash-image' })

    const patch = onPaintingChange.mock.calls[0][0] as Partial<PaintingData>
    expect(patch.params).toStrictEqual({ size: undefined })
    expect(patch).not.toHaveProperty('mode')
    expect(patch).not.toHaveProperty('inputFiles')
  })

  it('drops inputFiles when the target provider model cannot edit', async () => {
    prefetchMock.mockResolvedValue(sizeSupport(['1024x1024'], '1024x1024'))
    mockUseModels.mockReturnValue({ models: [] })
    const targetCatalog = [makeOption('aggregator', 'gemini-2.5-flash-image', false)]

    const onPaintingChange = vi.fn()
    const { result } = renderHook(() =>
      usePaintingModelSwitch({
        painting: basePainting(),
        onPaintingChange,
        ensureProviderCatalog: async () => targetCatalog
      })
    )

    await result.current({ providerId: 'aggregator', modelId: 'gemini-2.5-flash-image' })

    const patch = onPaintingChange.mock.calls[0][0] as Partial<PaintingData>
    expect(patch.inputFiles).toEqual([])
    expect(patch.params).toEqual({ size: '1024x1024' })
    expect(patch).not.toHaveProperty('mode')
  })

  it('still fully resets when the model actually differs across providers', async () => {
    mockUseModels.mockReturnValue({ models: [] })

    const onPaintingChange = vi.fn()
    const { result } = renderHook(() =>
      usePaintingModelSwitch({
        painting: basePainting(),
        onPaintingChange,
        ensureProviderCatalog: async () => [makeOption('aggregator', 'other-model', false)]
      })
    )

    await result.current({ providerId: 'aggregator', modelId: 'other-model' })

    const patch = onPaintingChange.mock.calls[0][0] as Partial<PaintingData>
    expect(patch.model).toBe('other-model')
    expect(patch.providerId).toBe('aggregator')
    expect(patch.mode).toBe('generate')
    expect(patch.params).toEqual({})
    expect(patch.inputFiles).toEqual([])
    expect(prefetchMock).not.toHaveBeenCalled()
  })
})

describe('usePaintingModelSwitch upscale mode and mask', () => {
  const upscaleSupport: ImageGenerationSupport = {
    modes: {
      generate: { supports: { aspectRatio: { type: 'enum', options: ['1:1', '16:9'], default: '1:1' } } },
      upscale: {
        requirePrompt: false,
        supports: { imageResolution: { type: 'enum', options: ['2K', '4K'], default: '2K' } }
      }
    }
  }

  function supportFor(models: Record<string, ImageGenerationSupport>) {
    prefetchMock.mockImplementation(async (_path: string, options?: unknown) => {
      const { modelId } = (options as { params: { modelId: string } }).params
      return models[modelId] ?? null
    })
  }

  it('falls back to generate and drops the mask when the next model cannot upscale', async () => {
    supportFor({
      'gemini-nano-banana-3': upscaleSupport,
      'gemini-2.5-flash-image': sizeSupport(['1024x1024'], '1024x1024')
    })
    mockUseModels.mockReturnValue({ models: [makeModel('gemini', 'gemini-2.5-flash-image', true)] })
    const onPaintingChange = vi.fn()
    const { result } = renderHook(() =>
      usePaintingModelSwitch({
        painting: basePainting({
          mode: 'upscale',
          model: 'gemini-nano-banana-3',
          params: { imageResolution: '4K' },
          maskDataUrl: 'data:image/png;base64,TUFTSw=='
        }),
        onPaintingChange,
        ensureProviderCatalog: async () => []
      })
    )

    await result.current({ providerId: 'gemini', modelId: 'gemini-2.5-flash-image' })

    const patch = onPaintingChange.mock.calls[0][0] as Partial<PaintingData>
    expect(patch.mode).toBe('generate')
    expect(patch).toHaveProperty('maskDataUrl', undefined)
    // Upscale-only values are cleared and fields reconcile against the generate mode.
    expect(patch.params).toHaveProperty('imageResolution', undefined)
    expect(patch.params).toStrictEqual({ imageResolution: undefined, aspectRatio: undefined })
  })

  it('keeps upscale when the next provider serves the same upscale-capable model', async () => {
    supportFor({ 'gemini-nano-banana-3': upscaleSupport })
    mockUseModels.mockReturnValue({ models: [] })
    const onPaintingChange = vi.fn()
    const { result } = renderHook(() =>
      usePaintingModelSwitch({
        painting: basePainting({ mode: 'upscale', model: 'gemini-nano-banana-3', params: { imageResolution: '4K' } }),
        onPaintingChange,
        ensureProviderCatalog: async () => [makeOption('aggregator', 'gemini-nano-banana-3', true)]
      })
    )

    await result.current({ providerId: 'aggregator', modelId: 'gemini-nano-banana-3' })

    const patch = onPaintingChange.mock.calls[0][0] as Partial<PaintingData>
    expect(patch).not.toHaveProperty('mode')
    expect(patch.params).toEqual({ imageResolution: '4K' })
  })

  it('drops the mask when moving to a different model on another provider', async () => {
    mockUseModels.mockReturnValue({ models: [] })
    const onPaintingChange = vi.fn()
    const { result } = renderHook(() =>
      usePaintingModelSwitch({
        painting: basePainting({ model: 'gemini-nano-banana-3', maskDataUrl: 'data:image/png;base64,TUFTSw==' }),
        onPaintingChange,
        ensureProviderCatalog: async () => [makeOption('aggregator', 'other-model', true)]
      })
    )

    await result.current({ providerId: 'aggregator', modelId: 'other-model' })

    expect(onPaintingChange.mock.calls[0][0]).toHaveProperty('maskDataUrl', undefined)
  })
})

describe('usePaintingModelSwitch persisted params restoration', () => {
  it('restores target model persisted params across providers and drops unsupported values', async () => {
    writePersistedPaintingParams('openai', 'gpt-image-2.6-flare', {
      quality: 'low',
      size: '1536x1024',
      style: 'vivid'
    })
    prefetchMock.mockResolvedValue({
      modes: {
        generate: {
          supports: {
            quality: { type: 'enum', options: ['auto', 'low', 'medium', 'high'] },
            size: { type: 'enum', options: ['auto', '1024x1024', '1536x1024'] },
            style: { type: 'enum', options: ['natural'] }
          }
        }
      }
    })
    mockUseModels.mockReturnValue({ models: [] })
    const onPaintingChange = vi.fn()
    const { result } = renderHook(() =>
      usePaintingModelSwitch({
        painting: basePainting({ providerId: 'gemini', model: 'gemini-2.5-flash-image', params: {} }),
        onPaintingChange,
        ensureProviderCatalog: async () => [makeOption('openai', 'gpt-image-2.6-flare', true)]
      })
    )

    await result.current({ providerId: 'openai', modelId: 'gpt-image-2.6-flare' })

    const patch = onPaintingChange.mock.calls[0][0] as Partial<PaintingData>
    expect(patch.providerId).toBe('openai')
    expect(patch.model).toBe('gpt-image-2.6-flare')
    expect(patch.params).toEqual({
      quality: 'low',
      size: '1536x1024',
      style: undefined
    })
  })

  it.each(['dall-e-3', 'gpt-image-2.5-flare'])(
    'clears fallback numImages when switching a model-less draft to %s',
    async (targetModelId) => {
      const sourceSupport: ImageGenerationSupport = {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              quality: { type: 'enum', options: ['auto', 'low', 'medium', 'high'] }
            }
          }
        }
      }
      const targetSupport: ImageGenerationSupport = {
        modes: {
          generate: {
            supports: {
              quality: { type: 'enum', options: ['auto', 'low', 'medium', 'high'] }
            }
          }
        }
      }
      prefetchMock.mockImplementation(async (_path, options) => {
        const { modelId } = (options as { params: { modelId: string } }).params
        return modelId === 'gpt-image-2.6-flare' ? sourceSupport : targetSupport
      })
      mockUseModels.mockReturnValue({ models: [] })
      const onPaintingChange = vi.fn()
      const { result } = renderHook(() =>
        usePaintingModelSwitch({
          painting: basePainting({
            providerId: 'openai',
            mode: 'generate',
            model: undefined,
            params: { numImages: 4, quality: 'low' }
          }),
          sourceModelId: 'gpt-image-2.6-flare',
          onPaintingChange,
          ensureProviderCatalog: async () => []
        })
      )

      await result.current({ providerId: 'openai', modelId: targetModelId })

      const patch = onPaintingChange.mock.calls[0][0] as Partial<PaintingData>
      expect(patch.model).toBe(targetModelId)
      expect(patch.params).toEqual({ numImages: undefined, quality: 'low' })
      const validated = buildParamsSchema(targetSupport, 'generate').parse(patch.params)
      expect(validated.numImages).toBeUndefined()
      expect(validated.quality).toBe('low')
    }
  )

  it('uses sourceModelId for cross-provider same-model switch on a model-less draft', async () => {
    const support = sizeSupport(['1024x1024', '2048x2048'], '1024x1024')
    prefetchMock.mockResolvedValue(support)
    mockUseModels.mockReturnValue({ models: [] })
    const targetCatalog = [makeOption('aggregator', 'gemini-2.5-flash-image', true)]
    const onPaintingChange = vi.fn()
    const { result } = renderHook(() =>
      usePaintingModelSwitch({
        painting: basePainting({ model: undefined }),
        sourceModelId: 'gemini-2.5-flash-image',
        onPaintingChange,
        ensureProviderCatalog: async () => targetCatalog
      })
    )

    await result.current({ providerId: 'aggregator', modelId: 'gemini-2.5-flash-image' })

    const patch = onPaintingChange.mock.calls[0][0] as Partial<PaintingData>
    expect(patch.providerId).toBe('aggregator')
    expect(patch.model).toBe('gemini-2.5-flash-image')
    expect(patch.params).toEqual({ size: '1024x1024' })
    expect(patch).not.toHaveProperty('mode')
  })
})
