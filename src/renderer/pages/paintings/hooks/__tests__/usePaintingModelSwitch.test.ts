import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ImageGenerationSupportSchema } from '@cherrystudio/provider-registry'

import type { PaintingData } from '../../model/types/paintingData'

const mockModels = vi.hoisted(() => ({ current: [] as Array<Record<string, unknown>> }))
const mockComputeModelFieldReset = vi.hoisted(() => vi.fn())
const mockPresentError = vi.hoisted(() => vi.fn())

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: () => ({ models: mockModels.current })
}))

vi.mock('../../utils/computeModelFieldReset', () => ({
  computeModelFieldReset: mockComputeModelFieldReset
}))

vi.mock('../../errors/paintingGenerateError', () => ({
  presentPaintingGenerateError: mockPresentError
}))

const { usePaintingModelSwitch } = await import('../usePaintingModelSwitch')

const makePainting = (overrides: Partial<PaintingData> = {}): PaintingData =>
  ({
    id: 'painting-1',
    providerId: 'provider-1',
    model: 'model-upscale',
    mode: 'upscale',
    params: { upscaleFactor: 2 },
    inputFiles: [{ id: 'file-1', ext: 'png' }],
    files: [],
    prompt: 'a cat',
    ...overrides
  }) as unknown as PaintingData

describe('usePaintingModelSwitch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockComputeModelFieldReset.mockResolvedValue({})
  })

  it('falls back to generate and clears inputFiles when switching same-provider to a text-only model', async () => {
    mockModels.current = [
      {
        apiModelId: 'model-text-only',
        imageGeneration: ImageGenerationSupportSchema.parse({
          supports: {},
          inputs: {
            images: { min: 0, max: { kind: 'known', value: 0 } },
            prompt: 'required',
            mask: 'unknown',
            mediaTypes: { kind: 'unknown' }
          }
        })
      }
    ]
    const onPaintingChange = vi.fn()
    const { result } = renderHook(() =>
      usePaintingModelSwitch({
        painting: makePainting(),
        onPaintingChange,
        ensureProviderCatalog: vi.fn(async () => [])
      })
    )

    await act(async () => {
      await result.current({ providerId: 'provider-1', modelId: 'model-text-only', hasImages: true })
    })

    expect(mockComputeModelFieldReset).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'generate', hasImages: false })
    )
    expect(onPaintingChange).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'model-text-only', mode: 'generate', inputFiles: [] })
    )
  })

  it('falls back to generate while keeping inputFiles when the target model supports image-guided generate', async () => {
    mockModels.current = [
      {
        apiModelId: 'model-edit-via-generate',
        imageGeneration: ImageGenerationSupportSchema.parse({
          supports: {},
          inputs: {
            images: { min: 0, max: { kind: 'known', value: 2 } },
            prompt: 'required',
            mask: 'unknown',
            mediaTypes: { kind: 'unknown' }
          }
        })
      }
    ]
    const onPaintingChange = vi.fn()
    const { result } = renderHook(() =>
      usePaintingModelSwitch({
        painting: makePainting(),
        onPaintingChange,
        ensureProviderCatalog: vi.fn(async () => [])
      })
    )

    await act(async () => {
      await result.current({ providerId: 'provider-1', modelId: 'model-edit-via-generate', hasImages: true })
    })

    expect(mockComputeModelFieldReset).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'generate', hasImages: true })
    )
    const update = onPaintingChange.mock.calls[0][0]
    expect(update).toMatchObject({ model: 'model-edit-via-generate', mode: 'generate' })
    expect(update).not.toHaveProperty('inputFiles')
  })

  it('preserves operation and inputFiles when switching to a model supporting the current operation', async () => {
    mockModels.current = [
      {
        apiModelId: 'model-upscale-v2',
        imageGeneration: ImageGenerationSupportSchema.parse({
          supports: {},
          inputs: {
            images: { min: 0, max: { kind: 'known', value: 0 } },
            prompt: 'required',
            mask: 'unknown',
            mediaTypes: { kind: 'unknown' }
          },
          operations: { upscale: { inputs: { images: { min: 1, max: { kind: 'known', value: 1 } } } } }
        })
      }
    ]
    const onPaintingChange = vi.fn()
    const { result } = renderHook(() =>
      usePaintingModelSwitch({
        painting: makePainting(),
        onPaintingChange,
        ensureProviderCatalog: vi.fn(async () => [])
      })
    )

    await act(async () => {
      await result.current({ providerId: 'provider-1', modelId: 'model-upscale-v2', hasImages: true })
    })

    expect(mockComputeModelFieldReset).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'upscale', hasImages: true })
    )
    const update = onPaintingChange.mock.calls[0][0]
    expect(update).toMatchObject({ model: 'model-upscale-v2', mode: 'upscale' })
    expect(update).not.toHaveProperty('inputFiles')
  })
})
