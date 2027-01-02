import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { type FileEntry, FileEntrySchema } from '@shared/data/types/file'
import type { ImageGenerationSupport } from '@shared/data/types/model'
import { MODALITY, MODEL_CAPABILITY, type Model } from '@shared/data/types/model'

import { presentPaintingGenerateError } from '../../errors/paintingGenerateError'
import { paintingGenerate } from '../../model/paintingPipeline'
import type { PaintingData } from '../../model/types/paintingData'
import type { ModelOption } from '../../model/types/paintingModel'
import { usePaintingModelSwitch } from '../usePaintingModelSwitch'

const ipcRequestMock = vi.fn()
vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (route: string, ...args: unknown[]) =>
      route === 'file.get_physical_path' ? Promise.resolve('/generated.png') : ipcRequestMock(route, ...args)
  }
}))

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
})

describe('usePaintingModelSwitch different provider and model', () => {
  const landscape = '1536x1024'
  const square = '1024x1024'
  const fixed = sizeSupport([square, landscape], square)
  const automatic = sizeSupport(['auto', square, landscape], 'auto')

  function setup(
    painting: PaintingData,
    supports: Record<string, ImageGenerationSupport | null>,
    ensureProviderCatalog: (providerId: string) => Promise<ModelOption[]> = async () => []
  ) {
    mockUseModels.mockReturnValue({ models: [] })
    prefetchMock.mockImplementation(async (_path, options) => {
      const { providerId, modelId } = (options as { params: { providerId: string; modelId: string } }).params
      return supports[`${providerId}::${modelId}`] ?? null
    })
    const onPaintingChange = (patch: Partial<PaintingData>) => {
      painting = { ...painting, ...patch }
    }
    const { result, rerender } = renderHook(
      (current) => usePaintingModelSwitch({ painting: current, onPaintingChange, ensureProviderCatalog }),
      { initialProps: painting }
    )
    return async (providerId: string, modelId: string) => {
      await result.current({ providerId, modelId })
      rerender(painting)
      return painting
    }
  }

  it('resets the form and preserves draft identity and outputs when target support is unknown', async () => {
    const initial = basePainting({ maskDataUrl: 'data:image/png;base64,TUFTSw==', requestTimeoutMs: 30000 })
    const switchTo = setup(initial, { 'B::other-model': null })
    const draft = await switchTo('B', 'other-model')
    expect(draft).toStrictEqual({
      ...initial,
      providerId: 'B',
      model: 'other-model',
      mode: 'generate',
      params: {},
      inputFiles: [],
      maskDataUrl: undefined
    })
    expect(draft.files).toBe(initial.files)
  })

  it('submits the selected size after A/GPT Image 2 → A/GPT Image 1 → B/GPT Image 2', async () => {
    const initial = basePainting({
      providerId: 'A',
      model: 'gpt-image-2',
      mode: 'generate',
      inputFiles: [],
      params: { size: landscape }
    })
    const switchTo = setup(initial, {
      'A::gpt-image-2': automatic,
      'A::gpt-image-1': fixed,
      'B::gpt-image-2': automatic
    })
    expect((await switchTo('A', 'gpt-image-1')).params?.size).toBe(landscape)
    const painting = await switchTo('B', 'gpt-image-2')
    expect(painting.params?.size).toBe(landscape)

    const image = FileEntrySchema.parse({
      id: '00000000-0000-4000-8000-000000000001',
      cleanupPolicy: 'manual',
      origin: 'internal',
      name: 'generated',
      ext: 'png',
      size: 3,
      contentHash: null,
      createdAt: 0,
      updatedAt: 0
    })
    ipcRequestMock.mockReset().mockResolvedValue({ files: [image] })
    await paintingGenerate({
      painting,
      provider: {
        id: painting.providerId,
        name: 'B',
        apiHost: 'https://example.com',
        isEnabled: true,
        getApiKey: async () => 'api-key'
      },
      tab: 'default',
      abortController: new AbortController()
    })
    const payload = ipcRequestMock.mock.calls.find(([route]) => route === 'ai.image.generate')?.[1]?.payload
    expect(payload).toMatchObject({
      uniqueModelId: 'B::gpt-image-2',
      prompt: initial.prompt,
      paramValues: { size: landscape }
    })
  })

  it('drops an unsupported size without storing the target default', async () => {
    const switchTo = setup(basePainting({ params: { size: '1536x864' } }), { 'B::gpt-image-1': fixed })
    expect((await switchTo('B', 'gpt-image-1')).params).toStrictEqual({})
  })

  it('uses the target provider’s options for the target model', async () => {
    const switchTo = setup(basePainting({ providerId: 'A', model: 'source' }), {
      'A::target': fixed,
      'B::target': sizeSupport([landscape], landscape)
    })
    expect((await switchTo('B', 'target')).params).toStrictEqual({})
  })

  it('uses generate even when edit comes first and accepts the old size', async () => {
    const switchTo = setup(basePainting(), {
      'B::target': { modes: { edit: fixed.modes.edit, generate: sizeSupport([landscape], landscape).modes.generate } }
    })
    expect((await switchTo('B', 'target')).params).toStrictEqual({})
  })

  it('falls back to the only edit mode while resetting the draft to generate', async () => {
    const switchTo = setup(basePainting(), { 'B::qwen-image-edit-max': { modes: { edit: fixed.modes.edit } } })
    const draft = await switchTo('B', 'qwen-image-edit-max')
    expect(draft.params).toStrictEqual({ size: square })
    expect(draft.mode).toBe('generate')
    expect(draft.inputFiles).toEqual([])
  })

  it('keeps untouched size implicit through fixed and Auto defaults', async () => {
    const switchTo = setup(basePainting({ params: {} }), { 'A::fixed': fixed, 'B::automatic': automatic })
    expect((await switchTo('A', 'fixed')).params).toStrictEqual({})
    expect((await switchTo('B', 'automatic')).params).toStrictEqual({})
  })

  it.each([undefined, null, '', 1024, 'custom'])('drops an invalid size (%s)', async (size) => {
    const switchTo = setup(basePainting({ params: { size } }), {
      'B::target': sizeSupport([square, 'custom', '1024'], square)
    })
    expect((await switchTo('B', 'target')).params).toStrictEqual({})
  })

  it.each(['rejected lookup', 'text size', 'absent size'])(
    'completes the switch with implicit size for %s',
    async (reason) => {
      const switchTo = setup(basePainting(), {
        'B::target': { modes: { generate: { supports: reason === 'text size' ? { size: { type: 'text' } } : {} } } }
      })
      if (reason === 'rejected lookup') prefetchMock.mockRejectedValueOnce(new Error('offline'))
      const draft = await switchTo('B', 'target')
      expect(draft).toMatchObject({ providerId: 'B', model: 'target' })
      expect(draft.params).toStrictEqual({})
    }
  )

  it('retains only size even when quality and image count are compatible', async () => {
    const switchTo = setup(basePainting({ params: { size: landscape, quality: 'high', numImages: 3 } }), {
      'B::target': {
        modes: {
          generate: {
            supports: {
              size: { type: 'enum', options: [square, landscape] },
              quality: { type: 'enum', options: ['high', 'low'] },
              numImages: { type: 'range', min: 1, max: 4 }
            }
          }
        }
      }
    })
    expect((await switchTo('B', 'target')).params).toStrictEqual({ size: landscape })
  })

  it('reports catalog failure and leaves the draft unchanged', async () => {
    const initial = basePainting()
    const error = new Error('catalog unavailable')
    const switchTo = setup(initial, {}, async () => {
      throw error
    })
    expect(await switchTo('B', 'target')).toBe(initial)
    expect(presentPaintingGenerateError).toHaveBeenCalledWith(error)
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
