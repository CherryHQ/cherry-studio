import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ModelListSchema,
  ProviderModelListSchema,
  resolveImageGenerationSupport
} from '@cherrystudio/provider-registry'
import en from '@renderer/i18n/locales/en-us.json'
import i18n from '@renderer/i18n/resolver'
import type { FileMetadata } from '@renderer/types/file'
import type { FileEntry } from '@shared/data/types/file'
import type { ImageGenerationSupport } from '@shared/data/types/model'

import modelCatalog from '../../../../../../packages/provider-registry/data/models.json'
import providerModelCatalog from '../../../../../../packages/provider-registry/data/provider-models.json'
import { imageVariant } from '../../../../../../packages/provider-registry/src/__tests__/imageVariants'
import { defineImageGeneration } from '../../../../../../packages/provider-registry/src/utils/defineImageGeneration'
import { isOptionsConfigItem } from '../../form/baseConfigItem'
import { imageGenerationToFields } from '../../form/imageGenerationToFields'
import { canonicalGenerate } from '../canonicalGenerate'
import type { GenerateInput } from '../types/generateInput'
import type { PaintingData } from '../types/paintingData'

// Capture the options handed to the shared generate skeleton — this is the
// canonical `paramValues` bag (+ encoded inputImages) under test. The
// native-vs-vendor partition now lives in main (`splitParamValues`), so the bag
// stays canonical (no `numImages → n` rename here).
const generatePaintingMock = vi.fn<(opts: unknown) => Promise<FileMetadata[]>>(async () => [] as FileMetadata[])
vi.mock('../generatePainting', () => ({
  generatePainting: (opts: unknown) => generatePaintingMock(opts)
}))

const baseModels = ModelListSchema.parse(modelCatalog).models
function resolveCatalogImage(
  override: ReturnType<typeof ProviderModelListSchema.parse>['overrides'][number] | undefined
) {
  return resolveImageGenerationSupport(
    baseModels.find((model) => model.id === override?.modelId) ?? null,
    override ?? null
  )
}

interface CapturedGenerate {
  paramValues: Record<string, unknown>
  inputImages?: string[]
}

function lastGenerateCall(): CapturedGenerate {
  return generatePaintingMock.mock.calls.at(-1)?.[0] as CapturedGenerate
}

function makeInput(params: Record<string, unknown>, overrides: Partial<PaintingData> = {}): GenerateInput {
  const painting: PaintingData = {
    id: 'p1',
    providerId: 'dashscope',
    mode: 'generate',
    model: 'qwen-image',
    prompt: 'a fox',
    files: [],
    params,
    ...overrides
  }
  return {
    painting,
    provider: {
      id: 'dashscope',
      name: 'DashScope',
      apiHost: 'https://example.com',
      isEnabled: true,
      getApiKey: async () => 'api-key'
    },
    tab: 'default',
    abortController: new AbortController()
  }
}

describe('canonicalGenerate', () => {
  beforeEach(() => {
    generatePaintingMock.mockClear()
  })

  it('rejects a DMXAPI preset before provider checking', async () => {
    const input = makeInput({}, { model: 'doubao-seedream-5-5' })
    input.provider = { ...input.provider, id: 'user-provider', presetProviderId: 'dmxapi' }
    await expect(canonicalGenerate(input)).rejects.toMatchObject({
      code: 'REMOTE_ERROR',
      message: i18n.t('paintings.seedream.dmxapi_unsupported')
    })
    expect(generatePaintingMock).not.toHaveBeenCalled()
  })

  it.each(['1536x864', '864x1536', '1536x960', '3840x2160', '2160x3840'])(
    'offers and submits the GPT-Image-2 size %s without replacing it',
    async (size) => {
      const support = ModelListSchema.parse(modelCatalog).models.find(
        (model) => model.id === 'gpt-image-2'
      )?.imageGeneration
      const field = imageGenerationToFields(support, { hasImages: false }).find((item) => item.key === 'size')
      expect(field?.type).toBe('sizeChips')
      if (!field || !isOptionsConfigItem(field) || !Array.isArray(field.options)) {
        throw new Error('Expected static size choices')
      }
      expect(field.options).toContainEqual(expect.objectContaining({ value: size }))

      await canonicalGenerate(makeInput({ size }, { providerId: 'openai', model: 'gpt-image-2' }), {
        support,
        operation: 'generate'
      })
      expect(lastGenerateCall().paramValues.size).toBe(size)
    }
  )

  it('ships the validated params as one canonical paramValues bag (no partition / rename)', async () => {
    await canonicalGenerate(
      makeInput({ size: '1024x1024', numImages: 2, seed: 5, addWatermark: true, outputFormat: 'png' })
    )

    const call = lastGenerateCall()
    // Canonical key names (numImages, not n); main does the native split + rename.
    expect(call.paramValues).toEqual({
      size: '1024x1024',
      numImages: 2,
      seed: 5,
      addWatermark: true,
      outputFormat: 'png'
    })
    expect(call.inputImages).toBeUndefined()
  })

  it('submits the same effective slider value rendered from a numeric string', async () => {
    const support: ImageGenerationSupport = {
      supports: {
        strength: {
          type: 'range',
          min: 0,
          max: 10,
          default: 4
        }
      },
      inputs: {
        images: {
          min: 0,
          max: {
            kind: 'unknown'
          }
        },
        prompt: 'required',
        mask: 'unknown',
        mediaTypes: {
          kind: 'unknown'
        }
      }
    }

    await canonicalGenerate(makeInput({ strength: '4.5' }), { support, operation: 'generate' })

    expect(lastGenerateCall().paramValues.strength).toBe(4.5)
  })

  it.each([true, false, [], ['4.5']])('rejects invalid numeric input %# before submitting', async (value) => {
    const support: ImageGenerationSupport = {
      supports: {
        strength: {
          type: 'range',
          min: 0,
          max: 10
        }
      },
      inputs: {
        images: {
          min: 0,
          max: {
            kind: 'unknown'
          }
        },
        prompt: 'required',
        mask: 'unknown',
        mediaTypes: {
          kind: 'unknown'
        }
      }
    }
    await expect(canonicalGenerate(makeInput({ strength: value }), { support })).rejects.toMatchObject({
      code: 'OPERATION_FAILED'
    })
    expect(generatePaintingMock).not.toHaveBeenCalled()
  })

  it('composes the customSize widget trio into size and drops the companions', async () => {
    await canonicalGenerate(makeInput({ size: 'custom', customSize_width: 512, customSize_height: 768 }))

    const call = lastGenerateCall()
    expect(call.paramValues.size).toBe('512x768')
    expect(call.paramValues).not.toHaveProperty('customSize_width')
    expect(call.paramValues).not.toHaveProperty('customSize_height')
  })

  it("carries the 'auto' size sentinel through to paramValues untouched", async () => {
    await canonicalGenerate(makeInput({ size: 'auto' }))
    expect(lastGenerateCall().paramValues.size).toBe('auto')
  })

  it('rejects an incomplete custom size rather than submitting an unintended size', async () => {
    await expect(canonicalGenerate(makeInput({ size: 'custom', customSize_width: 512 }))).rejects.toMatchObject({
      code: 'OPERATION_FAILED'
    })
    expect(generatePaintingMock).not.toHaveBeenCalled()
  })

  it.each([true, false, [], ['512'], 'NaN', -1, 0, 1.5])(
    'rejects a malformed custom-size dimension %# before submission',
    async (width) => {
      await expect(
        canonicalGenerate(makeInput({ size: 'custom', customSize_width: width, customSize_height: 768 }))
      ).rejects.toMatchObject({ code: 'OPERATION_FAILED' })
      expect(generatePaintingMock).not.toHaveBeenCalled()
    }
  )

  it('removes input-inapplicable parameters while retaining explicit zero and false', async () => {
    const support: ImageGenerationSupport = {
      supports: {
        quality: {
          type: 'enum',
          options: ['high']
        }
      },
      inputs: {
        images: {
          min: 0,
          max: {
            kind: 'unknown'
          }
        },
        prompt: 'required',
        mask: 'unknown',
        mediaTypes: {
          kind: 'unknown'
        }
      },
      withImages: {
        supports: {
          seed: {
            type: 'text'
          },
          addWatermark: {
            type: 'switch'
          },
          quality: null
        }
      }
    }
    window.api.file.binaryImage = vi.fn().mockResolvedValue({ data: [1], mime: 'image/png' })
    await canonicalGenerate(
      makeInput(
        { quality: 'high', seed: 0, addWatermark: false },
        { inputFiles: [{ id: 'reference', ext: 'png' }] as FileEntry[] }
      ),
      { support }
    )
    expect(lastGenerateCall().paramValues).toEqual({ seed: 0, addWatermark: false })
  })

  it('omits empty / undefined / empty-string params from the bag', async () => {
    await canonicalGenerate(makeInput({ size: '', seed: undefined, addWatermark: '' }))
    expect(lastGenerateCall().paramValues).toEqual({})
  })

  it('prefetches attached input images as data URLs, carried separately from paramValues', async () => {
    const binaryImage = vi.fn(async () => ({ data: [1, 2, 3], mime: 'image/png' }))
    ;(window as unknown as { api: unknown }).api = { file: { binaryImage } }

    const inputFiles = [{ id: 'file-1', ext: 'png' }] as unknown as FileEntry[]
    await canonicalGenerate(makeInput({}, { inputFiles }))

    expect(binaryImage).toHaveBeenCalledWith('file-1.png')
    const call = lastGenerateCall()
    // Encoded to a `data:` URL (`base64('\x01\x02\x03') === 'AQID'`); not in paramValues.
    expect(call.inputImages).toEqual(['data:image/png;base64,AQID'])
    expect(call.paramValues).toEqual({})
  })

  it('rejects input images beyond the selected mode limit before reading files', async () => {
    const binaryImage = vi.fn()
    ;(window as unknown as { api: unknown }).api = { file: { binaryImage } }
    const inputFiles = [
      { id: 'file-1', ext: 'png' },
      { id: 'file-2', ext: 'png' }
    ] as unknown as FileEntry[]

    await expect(
      canonicalGenerate(makeInput({}, { inputFiles }), {
        operation: 'generate',
        support: {
          supports: {},
          inputs: {
            images: {
              min: 1,
              max: {
                kind: 'known',
                value: 1
              }
            },
            prompt: 'required',
            mask: 'unknown',
            mediaTypes: {
              kind: 'unknown'
            }
          }
        }
      })
    ).rejects.toMatchObject({ name: 'PaintingGenerateError', code: 'INPUT_IMAGE_LIMIT_EXCEEDED' })

    expect(binaryImage).not.toHaveBeenCalled()
    expect(generatePaintingMock).not.toHaveBeenCalled()
  })

  it('accepts multiple Qwen edit references when the registry does not declare a limit', async () => {
    const support = ModelListSchema.parse(modelCatalog).models.find(
      (model) => model.id === 'qwen-image-edit'
    )?.imageGeneration
    if (!imageVariant(support, 'edit')) throw new Error('Expected qwen-image-edit edit support')

    const binaryImage = vi.fn(async () => ({ data: [1, 2, 3], mime: 'image/png' }))
    ;(window as unknown as { api: unknown }).api = { file: { binaryImage } }
    const inputFiles = [
      { id: 'file-1', ext: 'png' },
      { id: 'file-2', ext: 'png' },
      { id: 'file-3', ext: 'png' }
    ] as unknown as FileEntry[]

    expect(imageVariant(support, 'edit')?.maxInputImages).toBeUndefined()
    await canonicalGenerate(makeInput({}, { inputFiles }), { operation: 'generate', support })

    expect(binaryImage).toHaveBeenCalledTimes(3)
    expect(lastGenerateCall().inputImages).toEqual([
      'data:image/png;base64,AQID',
      'data:image/png;base64,AQID',
      'data:image/png;base64,AQID'
    ])
  })

  it('skips non-image input files (e.g. a pasted-text .txt) so they never ship as images', async () => {
    const binaryImage = vi.fn(async () => ({ data: [1, 2, 3], mime: 'image/png' }))
    ;(window as unknown as { api: unknown }).api = { file: { binaryImage } }

    const inputFiles = [
      { id: 'note', ext: 'txt' },
      { id: 'pic', ext: 'png' }
    ] as unknown as FileEntry[]
    await canonicalGenerate(makeInput({}, { inputFiles }))

    // Only the image was fetched/encoded; the .txt was filtered out.
    expect(binaryImage).toHaveBeenCalledTimes(1)
    expect(binaryImage).toHaveBeenCalledWith('pic.png')
    expect(lastGenerateCall().inputImages).toEqual(['data:image/png;base64,AQID'])
  })

  it('throws EDIT_IMAGE_REQUIRED for an image-requiring mode with no image input', async () => {
    await expect(
      canonicalGenerate(makeInput({}), {
        operation: 'generate',
        support: {
          supports: {},
          inputs: {
            images: {
              min: 1,
              max: {
                kind: 'unknown'
              }
            },
            prompt: 'required',
            mask: 'unknown',
            mediaTypes: {
              kind: 'unknown'
            }
          }
        }
      })
    ).rejects.toMatchObject({
      code: 'EDIT_IMAGE_REQUIRED'
    })
  })

  it('throws EDIT_IMAGE_REQUIRED when the only input for an edit mode is a non-image file', async () => {
    const inputFiles = [{ id: 'note', ext: 'txt' }] as unknown as FileEntry[]
    await expect(
      canonicalGenerate(makeInput({}, { inputFiles }), {
        operation: 'generate',
        support: {
          supports: {},
          inputs: {
            images: {
              min: 1,
              max: {
                kind: 'unknown'
              }
            },
            prompt: 'required',
            mask: 'unknown',
            mediaTypes: {
              kind: 'unknown'
            }
          }
        }
      })
    ).rejects.toMatchObject({
      code: 'EDIT_IMAGE_REQUIRED'
    })
  })

  it('allows the generate mode without any input image', async () => {
    await expect(canonicalGenerate(makeInput({}), { operation: 'generate' })).resolves.toEqual([])
  })
  it('drops stale static-image size when generating animated GIF frames', async () => {
    const support = ModelListSchema.parse(modelCatalog).models.find(
      (model) => model.id === 'gpt-image-2-6-flare'
    )?.imageGeneration
    await canonicalGenerate(
      makeInput(
        { size: '1024x1024', outputFormat: 'gif', frameCount: 4, frameDurationMs: 200 },
        { providerId: 'openai', model: 'gpt-image-2.6-flare' }
      ),
      { support, operation: 'generate' }
    )
    expect(lastGenerateCall().paramValues).toEqual({
      outputFormat: 'gif',
      frameCount: 4,
      frameDurationMs: 200
    })
    expect(lastGenerateCall().paramValues).not.toHaveProperty('size')
  })
  it('drops stale animation parameters when references select a static-only edit mode', async () => {
    Object.assign(window, {
      api: { file: { binaryImage: vi.fn().mockResolvedValue({ data: [1], mime: 'image/png' }) } }
    })
    await canonicalGenerate(
      makeInput(
        { outputFormat: 'gif', frameCount: 4, frameDurationMs: 200, complexity: 'low' },
        {
          inputFiles: [{ id: 'reference', ext: 'png' }] as unknown as FileEntry[]
        }
      ),
      {
        operation: 'generate',
        support: defineImageGeneration({
          edit: {
            supports: {
              outputFormat: { type: 'enum', options: ['png', 'jpeg', 'webp'] },
              complexity: { type: 'enum', options: ['low', 'medium', 'high'] }
            }
          }
        })
      }
    )
    expect(lastGenerateCall().paramValues).toEqual({ complexity: 'low' })
  })
})

describe('Seedream 5.5 request contract', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
  })
  const target = { model: 'doubao-seedream-5-5' }
  it('projects the effective mode pairing to canonical size only', async () => {
    await canonicalGenerate(
      makeInput({ imageResolution: 'custom', customSize_width: '1024', customSize_height: '1024' }, target),
      {
        support: defineImageGeneration({
          generate: {
            supports: {
              imageResolution: { type: 'enum', options: ['1K', '1.5K', '2K'] },
              customSize: { type: 'size', pairedEnumKey: 'imageResolution', minSide: 240, maxSide: 8601 }
            }
          }
        }),
        operation: 'generate'
      }
    )
    expect(lastGenerateCall().paramValues).toEqual({
      size: '1024x1024'
    })
  })
  it('forwards canonical draft selections to Main without injecting Seedream defaults in the renderer', async () => {
    await canonicalGenerate(makeInput({}, target))
    expect(lastGenerateCall().paramValues).toEqual({})
    await canonicalGenerate(makeInput({ addWatermark: true }, target))
    expect(lastGenerateCall().paramValues).toEqual({ addWatermark: true })
  })
  it.each([
    [{ size: '2150x2160' }, 'paintings.seedream.invalid_size'],
    [{ background: 'transparent', outputFormat: 'jpeg' }, 'paintings.seedream.transparent_png'],
    [{ background: 'transparent', outputFormat: 'webp' }, 'paintings.seedream.transparent_png']
  ])('rejects invalid parameters before provider, file or generation IPC: %j', async (params, key) => {
    const binaryImage = vi.fn()
    Object.assign(window, { api: { file: { binaryImage } } })
    await expect(
      canonicalGenerate(
        makeInput(params, { ...target, inputFiles: [{ id: 'ref', ext: 'png' }] as unknown as FileEntry[] })
      )
    ).rejects.toMatchObject({ code: 'REMOTE_ERROR', message: en[key as keyof typeof en] ?? 'missing translation' })
    expect(binaryImage).not.toHaveBeenCalled()
    expect(generatePaintingMock).not.toHaveBeenCalled()
  })
  it('leaves Lite and other models outside the target defaults and validation', async () => {
    await canonicalGenerate(makeInput({ size: '512x512', maxImages: 3 }, { model: 'doubao-seedream-5-0-lite' }))
    expect(lastGenerateCall().paramValues).toEqual({ size: '512x512', maxImages: 3 })
  })
})

it('uses the edit capability for custom image dimensions', async () => {
  Object.assign(window, { api: { file: { binaryImage: vi.fn().mockResolvedValue({ data: [1], mime: 'image/png' }) } } })
  await canonicalGenerate(
    makeInput(
      { imageResolution: 'custom', customSize_width: 1024, customSize_height: 1024 },
      { inputFiles: [{ id: 'reference', ext: 'png' }] as unknown as FileEntry[] }
    ),
    {
      operation: 'generate',
      support: defineImageGeneration({
        edit: {
          supports: {
            imageResolution: { type: 'enum', options: ['1K'] },
            customSize: { type: 'size', pairedEnumKey: 'imageResolution', minSide: 240, maxSide: 8601 }
          }
        }
      })
    }
  )
  expect(lastGenerateCall().paramValues).toEqual({ size: '1024x1024' })
})

describe('DashScope newly registered image models (A2)', () => {
  const dashscopeOverrides = ProviderModelListSchema.parse(providerModelCatalog).overrides.filter(
    (row) => row.providerId === 'dashscope'
  )

  beforeEach(() => {
    generatePaintingMock.mockClear()
  })

  it.each([
    {
      apiModelId: 'qwen-image-max',
      mode: 'generate' as const,
      sizeControl: 'input' as const,
      size: '1664x928',
      numImages: 1,
      seed: 42
    },
    {
      apiModelId: 'qwen-image-plus',
      mode: 'generate' as const,
      sizeControl: 'input' as const,
      size: '1472x1140',
      numImages: 1,
      seed: 13
    },
    {
      apiModelId: 'qwen-image-2.0',
      mode: 'generate' as const,
      sizeControl: 'sizeChips' as const,
      size: '2688x1536',
      numImages: 3,
      seed: 7
    },
    {
      apiModelId: 'qwen-image-2.0-pro',
      mode: 'generate' as const,
      sizeControl: 'sizeChips' as const,
      size: '2048x2048',
      numImages: 6,
      seed: 9
    },
    {
      apiModelId: 'qwen-image-2.1-pro',
      mode: 'edit' as const,
      sizeControl: 'sizeChips' as const,
      size: '2688x1536',
      numImages: 4,
      seed: 11
    },
    {
      apiModelId: 'qwen-image-2.1-turbo',
      mode: 'generate' as const,
      sizeControl: 'sizeChips' as const,
      size: 'auto',
      numImages: 2,
      seed: 17
    },
    {
      apiModelId: 'qwen-image-edit-max',
      mode: 'edit' as const,
      sizeControl: 'sizeChips' as const,
      size: '2048x2048',
      numImages: 5,
      seed: 23
    },
    {
      apiModelId: 'qwen-image-edit-plus',
      mode: 'edit' as const,
      sizeControl: 'sizeChips' as const,
      size: '1536x2688',
      numImages: 2,
      seed: 31
    },
    {
      apiModelId: 'z-image-turbo',
      mode: 'generate' as const,
      sizeControl: 'input' as const,
      size: '2048x2048',
      numImages: 1,
      seed: 123
    }
  ])(
    '$apiModelId ($mode) exposes size/numImages/seed controls and submits chosen values',
    async ({ apiModelId, mode, sizeControl, size, numImages, seed }) => {
      const support = resolveCatalogImage(dashscopeOverrides.find((row) => row.apiModelId === apiModelId))
      expect(support).toBeDefined()

      const fields = imageGenerationToFields(support, { hasImages: mode === 'edit' })
      expect(fields.map((field) => field.key)).toEqual(expect.arrayContaining(['size', 'numImages', 'seed']))

      const sizeField = fields.find((field) => field.key === 'size')
      expect(sizeField?.type).toBe(sizeControl)
      if (sizeControl === 'sizeChips') {
        if (!sizeField || !isOptionsConfigItem(sizeField) || !Array.isArray(sizeField.options)) {
          throw new Error(`Expected sizeChips options for ${apiModelId}`)
        }
        expect(sizeField.options).toContainEqual(expect.objectContaining({ value: size }))
      }

      const binaryImage = vi.fn(async () => ({ data: [1, 2, 3], mime: 'image/png' }))
      ;(window as unknown as { api: unknown }).api = { file: { binaryImage } }
      const inputFiles = mode === 'edit' ? ([{ id: 'ref-1', ext: 'png' }] as unknown as FileEntry[]) : []

      await canonicalGenerate(
        makeInput({ size, numImages: String(numImages), seed: String(seed) }, { model: apiModelId, inputFiles }),
        {
          support,
          operation: 'generate'
        }
      )

      expect(lastGenerateCall().paramValues).toMatchObject({ size, numImages, seed })
    }
  )

  it('omits unset size on z-image-turbo instead of substituting an unverified default', async () => {
    const support = resolveCatalogImage(dashscopeOverrides.find((row) => row.apiModelId === 'z-image-turbo'))
    expect(support).toBeDefined()

    const fields = imageGenerationToFields(support, { hasImages: false })
    const sizeField = fields.find((field) => field.key === 'size')
    expect(sizeField?.type).toBe('input')
    expect(sizeField?.initialValue).toBeUndefined()

    await canonicalGenerate(makeInput({}, { model: 'z-image-turbo' }), { operation: 'generate', support })

    expect(lastGenerateCall().paramValues).toEqual({})
  })

  it('enforces the 10-image edit limit on qwen-image-2.1-pro', async () => {
    const support = resolveCatalogImage(dashscopeOverrides.find((row) => row.apiModelId === 'qwen-image-2.1-pro'))
    const inputFiles = Array.from({ length: 11 }, (_, index) => ({
      id: `ref-${index + 1}`,
      ext: 'png'
    })) as unknown as FileEntry[]

    await expect(
      canonicalGenerate(makeInput({}, { model: 'qwen-image-2.1-pro', inputFiles }), {
        operation: 'generate',
        support
      })
    ).rejects.toMatchObject({ name: 'PaintingGenerateError', code: 'INPUT_IMAGE_LIMIT_EXCEEDED' })
  })

  it.each(['1536×1024', '1536*1024', '1536X1024', ' 1536 × 1024 '])(
    'normalizes z-image-turbo free-form size %j to canonical 1536x1024',
    async (size) => {
      const support = resolveCatalogImage(dashscopeOverrides.find((row) => row.apiModelId === 'z-image-turbo'))
      await canonicalGenerate(makeInput({ size }, { model: 'z-image-turbo' }), { operation: 'generate', support })
      expect(lastGenerateCall().paramValues.size).toBe('1536x1024')
    }
  )

  it.each([
    ['dashscope', 'qwen-image-2.0'],
    ['dashscope', 'qwen-image-2.0-pro'],
    ['qwencloud', 'qwen-image-2.0'],
    ['qwencloud', 'qwen-image-2.0-pro']
  ])('enforces the 3-image edit limit for %s %s', async (providerId, apiModelId) => {
    const overrides = ProviderModelListSchema.parse(providerModelCatalog).overrides
    const support = resolveCatalogImage(
      overrides.find((row) => row.providerId === providerId && row.apiModelId === apiModelId)
    )
    expect(imageVariant(support, 'edit')?.maxInputImages).toBe(3)

    const binaryImage = vi.fn(async () => ({ data: [1, 2, 3], mime: 'image/png' }))
    ;(window as unknown as { api: unknown }).api = { file: { binaryImage } }

    const threeFiles = Array.from({ length: 3 }, (_, index) => ({
      id: `ref-${index + 1}`,
      ext: 'png'
    })) as unknown as FileEntry[]
    await canonicalGenerate(makeInput({}, { providerId, model: apiModelId, inputFiles: threeFiles }), {
      operation: 'generate',
      support
    })
    expect(binaryImage).toHaveBeenCalledTimes(3)
    expect(lastGenerateCall().inputImages).toHaveLength(3)

    binaryImage.mockClear()
    generatePaintingMock.mockClear()
    const fourFiles = Array.from({ length: 4 }, (_, index) => ({
      id: `ref-${index + 1}`,
      ext: 'png'
    })) as unknown as FileEntry[]
    await expect(
      canonicalGenerate(makeInput({}, { providerId, model: apiModelId, inputFiles: fourFiles }), {
        operation: 'generate',
        support
      })
    ).rejects.toMatchObject({ name: 'PaintingGenerateError', code: 'INPUT_IMAGE_LIMIT_EXCEEDED' })
    expect(binaryImage).not.toHaveBeenCalled()
    expect(generatePaintingMock).not.toHaveBeenCalled()
  })

  it('normalizes legacy saved ASPECT_W_H aspect ratios before schema validation', async () => {
    const support = ModelListSchema.parse(modelCatalog).models.find(
      (model) => model.id === 'gemini-2-5-flash-image'
    )?.imageGeneration
    if (!support) throw new Error('Expected gemini-2-5-flash-image capability')

    await canonicalGenerate(
      makeInput({ aspectRatio: 'ASPECT_1_1' }, { providerId: 'google', model: 'gemini-2.5-flash-image' }),
      { support, operation: 'generate' }
    )

    expect(lastGenerateCall().paramValues.aspectRatio).toBe('1:1')
  })
})
