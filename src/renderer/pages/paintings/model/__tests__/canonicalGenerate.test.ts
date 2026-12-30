import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ModelListSchema, ProviderModelListSchema } from '@cherrystudio/provider-registry'
import en from '@renderer/i18n/locales/en-us.json'
import i18n from '@renderer/i18n/resolver'
import type { FileMetadata } from '@renderer/types/file'
import type { FileEntry } from '@shared/data/types/file'
import type { ImageGenerationSupport } from '@shared/data/types/model'

import modelCatalog from '../../../../../../packages/provider-registry/data/models.json'
import providerModelCatalog from '../../../../../../packages/provider-registry/data/provider-models.json'
import { isOptionsConfigItem } from '../../form/baseConfigItem'
import { imageGenerationToFields } from '../../form/imageGenerationToFields'
import { checkProviderEnabled } from '../../utils/checkProviderEnabled'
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

vi.mock('../../utils/checkProviderEnabled', () => ({
  checkProviderEnabled: vi.fn(async () => 'api-key')
}))

interface CapturedGenerate {
  paramValues: Record<string, unknown>
  inputImages?: string[]
}

function stubImageRead(readImage: (entryId: string) => unknown) {
  ;(window as unknown as { api: unknown }).api = {
    ipcApi: {
      request: async (route: string, input: { handle: { entryId: string } }) => {
        if (route !== 'file.read') throw new Error(`Unexpected request: ${route}`)
        return { ok: true, data: await readImage(input.handle.entryId) }
      }
    }
  }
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
      isEnabled: true
    },
    tab: 'default',
    abortController: new AbortController()
  }
}

describe('canonicalGenerate', () => {
  beforeEach(() => {
    generatePaintingMock.mockClear()
  })

  it.each([undefined, null, '', '1024x1024'])(
    'submits the current model default only when size was never selected (%s)',
    async (size) => {
      const support: ImageGenerationSupport = {
        modes: {
          generate: { supports: { size: { type: 'enum', options: ['auto', '1024x1024'], default: '1024x1024' } } }
        }
      }
      await canonicalGenerate(makeInput({ size }, { model: 'gpt-image', providerId: 'openai' }), { support })
      expect(lastGenerateCall().paramValues.size).toBe(size || 'auto')
    }
  )

  it('submits the declared fixed default when Auto is unavailable and size is unset', async () => {
    const support: ImageGenerationSupport = {
      modes: { generate: { supports: { size: { type: 'enum', options: ['1024x1024'], default: '1024x1024' } } } }
    }
    const result = await canonicalGenerate(makeInput({}, { model: 'dall-e-3', providerId: 'openai' }), { support })
    expect(lastGenerateCall().paramValues.size).toBe('1024x1024')
    expect(result.requestedSize).toBe('1024x1024')
  })

  it('rejects a DMXAPI preset before provider checking', async () => {
    const input = makeInput({}, { model: 'doubao-seedream-5-5' })
    input.provider = { ...input.provider, id: 'user-provider', presetProviderId: 'dmxapi' }
    vi.mocked(checkProviderEnabled).mockClear()
    await expect(canonicalGenerate(input)).rejects.toMatchObject({
      code: 'REMOTE_ERROR',
      message: i18n.t('paintings.seedream.dmxapi_unsupported')
    })
    expect(checkProviderEnabled).not.toHaveBeenCalled()
    expect(generatePaintingMock).not.toHaveBeenCalled()
  })

  it.each(['1536x864', '864x1536', '1536x960', '3840x2160', '2160x3840'])(
    'offers and submits the GPT-Image-2 size %s without replacing it',
    async (size) => {
      const support = ModelListSchema.parse(modelCatalog).models.find(
        (model) => model.id === 'gpt-image-2'
      )?.imageGeneration
      const field = imageGenerationToFields(support, { mode: 'generate' }).find((item) => item.key === 'size')
      expect(field?.type).toBe('sizeChips')
      if (!field || !isOptionsConfigItem(field) || !Array.isArray(field.options)) {
        throw new Error('Expected static size choices')
      }
      expect(field.options).toContainEqual(expect.objectContaining({ value: size }))

      await canonicalGenerate(makeInput({ size }, { providerId: 'openai', model: 'gpt-image-2' }), {
        support,
        mode: 'generate'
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
    const support = {
      modes: {
        generate: {
          supports: { strength: { type: 'range' as const, min: 0, max: 10, default: 4 } }
        }
      }
    }

    await canonicalGenerate(makeInput({ strength: '4.5' }), { support, mode: 'generate' })

    expect(lastGenerateCall().paramValues.strength).toBe(4.5)
  })

  it.each([true, false, [], ['4.5']])('drops invalid numeric input %# instead of coercing it', async (value) => {
    const support = {
      modes: {
        generate: {
          supports: { strength: { type: 'range' as const, min: 0, max: 10, default: 4 } }
        }
      }
    }

    await canonicalGenerate(makeInput({ strength: value }), { support, mode: 'generate' })

    expect(lastGenerateCall().paramValues.strength).toBeUndefined()
  })

  it('composes the customSize widget trio into size and drops the companions', async () => {
    const result = await canonicalGenerate(makeInput({ size: 'custom', customSize_width: 512, customSize_height: 768 }))

    const call = lastGenerateCall()
    expect(call.paramValues.size).toBe('512x768')
    expect(result.requestedSize).toBe('512x768')
    expect(call.paramValues).not.toHaveProperty('customSize_width')
    expect(call.paramValues).not.toHaveProperty('customSize_height')
  })

  it("carries the 'auto' size sentinel through to paramValues untouched", async () => {
    const result = await canonicalGenerate(makeInput({ size: 'auto' }))
    expect(result.requestedSize).toBeUndefined()
    expect(lastGenerateCall().paramValues.size).toBe('auto')
  })

  it('drops size when the custom width/height pair is incomplete', async () => {
    const result = await canonicalGenerate(makeInput({ size: 'custom', customSize_width: 512 }))
    expect(result.requestedSize).toBeUndefined()
    expect(lastGenerateCall().paramValues).not.toHaveProperty('size')
  })

  it('omits empty / undefined / empty-string params from the bag', async () => {
    await canonicalGenerate(makeInput({ size: '', seed: undefined, addWatermark: '' }))
    expect(lastGenerateCall().paramValues).toEqual({})
  })

  it('prefetches attached input images as data URLs, carried separately from paramValues', async () => {
    const readImage = vi.fn(async () => ({ content: new Uint8Array([1, 2, 3]), mime: 'image/png' }))
    stubImageRead(readImage)

    const inputFiles = [{ id: 'file-1', ext: 'png' }] as unknown as FileEntry[]
    await canonicalGenerate(makeInput({}, { inputFiles }))

    expect(readImage).toHaveBeenCalledWith('file-1')
    const call = lastGenerateCall()
    // Encoded to a `data:` URL (`base64('\x01\x02\x03') === 'AQID'`); not in paramValues.
    expect(call.inputImages).toEqual(['data:image/png;base64,AQID'])
    expect(call.paramValues).toEqual({})
  })

  it('rejects input images beyond the selected mode limit before reading files', async () => {
    const readImage = vi.fn()
    stubImageRead(readImage)
    const inputFiles = [
      { id: 'file-1', ext: 'png' },
      { id: 'file-2', ext: 'png' }
    ] as unknown as FileEntry[]

    await expect(
      canonicalGenerate(makeInput({}, { inputFiles }), {
        mode: 'edit',
        support: { modes: { edit: { supports: {}, maxInputImages: 1 } } }
      })
    ).rejects.toMatchObject({ name: 'PaintingGenerateError', code: 'INPUT_IMAGE_LIMIT_EXCEEDED' })

    expect(readImage).not.toHaveBeenCalled()
    expect(generatePaintingMock).not.toHaveBeenCalled()
  })

  it('ignores non-painting image extensions such as heic and tiff in inputFiles', async () => {
    const readImage = vi.fn()
    stubImageRead(readImage)
    const inputFiles = [
      { id: 'file-heic', ext: 'heic' },
      { id: 'file-tiff', ext: 'tiff' }
    ] as unknown as FileEntry[]

    await expect(canonicalGenerate(makeInput({}, { inputFiles }), { mode: 'edit' })).rejects.toMatchObject({
      name: 'PaintingGenerateError',
      code: 'EDIT_IMAGE_REQUIRED'
    })

    expect(readImage).not.toHaveBeenCalled()
    expect(generatePaintingMock).not.toHaveBeenCalled()
  })

  it('accepts multiple Qwen edit references when the registry does not declare a limit', async () => {
    const support = ModelListSchema.parse(modelCatalog).models.find(
      (model) => model.id === 'qwen-image-edit'
    )?.imageGeneration
    if (!support?.modes.edit) throw new Error('Expected qwen-image-edit edit support')

    const readImage = vi.fn(async () => ({ content: new Uint8Array([1, 2, 3]), mime: 'image/png' }))
    stubImageRead(readImage)
    const inputFiles = [
      { id: 'file-1', ext: 'png' },
      { id: 'file-2', ext: 'png' },
      { id: 'file-3', ext: 'png' }
    ] as unknown as FileEntry[]

    expect(support.modes.edit.maxInputImages).toBeUndefined()
    await canonicalGenerate(makeInput({}, { inputFiles }), { mode: 'edit', support })

    expect(readImage).toHaveBeenCalledTimes(3)
    expect(lastGenerateCall().inputImages).toEqual([
      'data:image/png;base64,AQID',
      'data:image/png;base64,AQID',
      'data:image/png;base64,AQID'
    ])
  })

  it('skips non-image input files (e.g. a pasted-text .txt) so they never ship as images', async () => {
    const readImage = vi.fn(async () => ({ content: new Uint8Array([1, 2, 3]), mime: 'image/png' }))
    stubImageRead(readImage)

    const inputFiles = [
      { id: 'note', ext: 'txt' },
      { id: 'pic', ext: 'png' }
    ] as unknown as FileEntry[]
    await canonicalGenerate(makeInput({}, { inputFiles }))

    // Only the image was fetched/encoded; the .txt was filtered out.
    expect(readImage).toHaveBeenCalledTimes(1)
    expect(readImage).toHaveBeenCalledWith('pic')
    expect(lastGenerateCall().inputImages).toEqual(['data:image/png;base64,AQID'])
  })

  it('throws EDIT_IMAGE_REQUIRED for an image-requiring mode with no image input', async () => {
    await expect(canonicalGenerate(makeInput({}), { mode: 'edit' })).rejects.toMatchObject({
      code: 'EDIT_IMAGE_REQUIRED'
    })
  })

  it('throws EDIT_IMAGE_REQUIRED when the only input for an edit mode is a non-image file', async () => {
    const inputFiles = [{ id: 'note', ext: 'txt' }] as unknown as FileEntry[]
    await expect(canonicalGenerate(makeInput({}, { inputFiles }), { mode: 'edit' })).rejects.toMatchObject({
      code: 'EDIT_IMAGE_REQUIRED'
    })
  })

  it.each([
    [{ imageResolution: '2K' }, '2K'],
    [{ resolution: '2.5K' }, '2.5K'],
    [{ resolution: '2.5K', aspectRatio: '16:9' }, '2.5K'],
    [{ size: 'auto', resolution: '2.5K', aspectRatio: '16:9' }, '2.5K'],
    [{ imageResolution: '2K', resolution: '2.5K' }, '2K'],
    [{ resolution: 'auto', aspectRatio: 'auto' }, undefined],
    [{ resolution: '   ' }, undefined],
    [{ aspectRatio: 'ASPECT_16_9' }, 'ASPECT_16_9'],
    [{ size: 'auto', imageResolution: '2K', aspectRatio: 'ASPECT_16_9' }, '2K'],
    [{ size: '1792x1024', imageResolution: '2K', aspectRatio: 'ASPECT_16_9' }, '1792x1024'],
    [{ imageResolution: 'custom', aspectRatio: '   ' }, undefined]
  ] as const)('records the first concrete submitted size from %j', async (params, expected) => {
    const result = await canonicalGenerate(makeInput(params))
    expect(result.requestedSize).toBe(expected)
    if (expected) expect(Object.values(lastGenerateCall().paramValues)).toContain(expected)
  })

  it.each([
    [{ resolution: '2.5K' }, '2.5K'],
    [{}, undefined],
    [{ aspectRatio: 'auto' }, undefined]
  ] as const)('records only the resolution submitted to OpenRouter FLUX 3.1 for %j', async (params, expected) => {
    const providerId = 'openrouter'
    const model = 'black-forest-labs/flux-3-1-image'
    const support = ProviderModelListSchema.parse(providerModelCatalog).overrides.find(
      (row) => row.providerId === providerId && row.apiModelId === model
    )?.imageGeneration
    expect(support?.modes.generate?.supports.resolution).toMatchObject({ options: expect.arrayContaining(['2.5K']) })
    const input = makeInput(params, { providerId, model })
    const result = await canonicalGenerate(
      { ...input, provider: { ...input.provider, id: providerId } },
      { support, mode: 'generate' }
    )
    if (expected) expect(lastGenerateCall().paramValues).toMatchObject({ resolution: expected })
    else expect(lastGenerateCall().paramValues).not.toHaveProperty('resolution')
    expect(result.requestedSize).toBe(expected)
  })

  it('allows the generate mode without any input image', async () => {
    await expect(canonicalGenerate(makeInput({}), { mode: 'generate' })).resolves.toEqual({ files: [] })
  })
  it('uses automatic GIF frame sizing instead of a stale static-image size', async () => {
    const support = ModelListSchema.parse(modelCatalog).models.find(
      (model) => model.id === 'gpt-image-2-6-flare'
    )?.imageGeneration
    const result = await canonicalGenerate(
      makeInput(
        { size: '1024x1024', outputFormat: 'gif', frameCount: 4, frameDurationMs: 200 },
        { providerId: 'openai', model: 'gpt-image-2.6-flare' }
      ),
      { support, mode: 'generate' }
    )
    expect(result.requestedSize).toBeUndefined()
    expect(lastGenerateCall().paramValues).toMatchObject({
      size: 'auto',
      outputFormat: 'gif',
      frameCount: 4,
      frameDurationMs: 200
    })
  })
  it('drops stale animation parameters when references select a static-only edit mode', async () => {
    stubImageRead(vi.fn().mockResolvedValue({ content: new Uint8Array([1]), mime: 'image/png' }))
    await canonicalGenerate(
      makeInput(
        { outputFormat: 'gif', frameCount: 4, frameDurationMs: 200, complexity: 'low' },
        {
          inputFiles: [{ id: 'reference', ext: 'png' }] as unknown as FileEntry[]
        }
      ),
      {
        mode: 'edit',
        support: {
          modes: {
            edit: {
              supports: {
                outputFormat: { type: 'enum', options: ['png', 'jpeg', 'webp'] },
                complexity: { type: 'enum', options: ['low', 'medium', 'high'] }
              }
            }
          }
        }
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
        support: {
          modes: {
            generate: {
              supports: {
                imageResolution: { type: 'enum', options: ['1K', '1.5K', '2K'] },
                customSize: { type: 'size', pairedEnumKey: 'imageResolution', minSide: 240, maxSide: 8601 }
              }
            }
          }
        },
        mode: 'generate'
      }
    )
    expect(lastGenerateCall().paramValues).toEqual({
      size: '1024x1024',
      outputFormat: 'jpeg',
      background: 'auto',
      addWatermark: false
    })
  })
  it('actually transmits target defaults and preserves explicit true', async () => {
    const result = await canonicalGenerate(makeInput({}, target))
    expect(result.requestedSize).toBe('1K')
    expect(lastGenerateCall().paramValues).toEqual({
      imageResolution: '1K',
      outputFormat: 'jpeg',
      background: 'auto',
      addWatermark: false
    })
    await canonicalGenerate(makeInput({ addWatermark: true }, target))
    expect(lastGenerateCall().paramValues.addWatermark).toBe(true)
  })
  it.each([
    [{ size: '2150x2160' }, 'paintings.seedream.invalid_size'],
    [{ background: 'transparent', outputFormat: 'jpeg' }, 'paintings.seedream.transparent_png'],
    [{ background: 'transparent', outputFormat: 'webp' }, 'paintings.seedream.transparent_png']
  ])('rejects invalid parameters before provider, file or generation IPC: %j', async (params, key) => {
    const readImage = vi.fn()
    stubImageRead(readImage)
    await expect(
      canonicalGenerate(
        makeInput(params, { ...target, inputFiles: [{ id: 'ref', ext: 'png' }] as unknown as FileEntry[] })
      )
    ).rejects.toMatchObject({ code: 'REMOTE_ERROR', message: en[key as keyof typeof en] ?? 'missing translation' })
    expect(checkProviderEnabled).not.toHaveBeenCalled()
    expect(readImage).not.toHaveBeenCalled()
    expect(generatePaintingMock).not.toHaveBeenCalled()
  })
  it('leaves Lite and other models outside the target defaults and validation', async () => {
    await canonicalGenerate(makeInput({ size: '512x512', maxImages: 3 }, { model: 'doubao-seedream-5-0-lite' }))
    expect(lastGenerateCall().paramValues).toEqual({ size: '512x512', maxImages: 3 })
  })
})

it('uses the same effective mode fallback as the parameter schema for custom pairing', async () => {
  await canonicalGenerate(makeInput({ imageResolution: 'custom', customSize_width: 1024, customSize_height: 1024 }), {
    mode: 'generate',
    support: {
      modes: {
        edit: {
          supports: {
            imageResolution: { type: 'enum', options: ['1K'] },
            customSize: { type: 'size', pairedEnumKey: 'imageResolution', minSide: 240, maxSide: 8601 }
          }
        }
      }
    }
  })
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
      const support = dashscopeOverrides.find((row) => row.apiModelId === apiModelId)?.imageGeneration
      expect(support).toBeDefined()

      const fields = imageGenerationToFields(support, { mode })
      expect(fields.map((field) => field.key)).toEqual(expect.arrayContaining(['size', 'numImages', 'seed']))

      const sizeField = fields.find((field) => field.key === 'size')
      expect(sizeField?.type).toBe(sizeControl)
      if (sizeControl === 'sizeChips') {
        if (!sizeField || !isOptionsConfigItem(sizeField) || !Array.isArray(sizeField.options)) {
          throw new Error(`Expected sizeChips options for ${apiModelId}`)
        }
        expect(sizeField.options).toContainEqual(expect.objectContaining({ value: size }))
      }

      const readImage = vi.fn(async () => ({ content: new Uint8Array([1, 2, 3]), mime: 'image/png' }))
      stubImageRead(readImage)
      const inputFiles = mode === 'edit' ? ([{ id: 'ref-1', ext: 'png' }] as unknown as FileEntry[]) : []

      await canonicalGenerate(
        makeInput({ size, numImages: String(numImages), seed: String(seed) }, { model: apiModelId, inputFiles }),
        {
          support,
          mode
        }
      )

      expect(lastGenerateCall().paramValues).toMatchObject({ size, numImages, seed })
    }
  )

  it('omits unset size on z-image-turbo instead of substituting an unverified default', async () => {
    const support = dashscopeOverrides.find((row) => row.apiModelId === 'z-image-turbo')?.imageGeneration
    expect(support).toBeDefined()

    const fields = imageGenerationToFields(support, { mode: 'generate' })
    const sizeField = fields.find((field) => field.key === 'size')
    expect(sizeField?.type).toBe('input')
    expect(sizeField?.initialValue).toBeUndefined()

    await canonicalGenerate(makeInput({}, { model: 'z-image-turbo' }), { mode: 'generate', support })

    expect(lastGenerateCall().paramValues).toEqual({})
  })

  it('enforces the 10-image edit limit on qwen-image-2.1-pro', async () => {
    const support = dashscopeOverrides.find((row) => row.apiModelId === 'qwen-image-2.1-pro')?.imageGeneration
    const inputFiles = Array.from({ length: 11 }, (_, index) => ({
      id: `ref-${index + 1}`,
      ext: 'png'
    })) as unknown as FileEntry[]

    await expect(
      canonicalGenerate(makeInput({}, { model: 'qwen-image-2.1-pro', inputFiles }), {
        mode: 'edit',
        support
      })
    ).rejects.toMatchObject({ name: 'PaintingGenerateError', code: 'INPUT_IMAGE_LIMIT_EXCEEDED' })
  })

  it.each(['1536×1024', '1536*1024', '1536X1024', ' 1536 × 1024 '])(
    'normalizes z-image-turbo free-form size %j to canonical 1536x1024',
    async (size) => {
      const support = dashscopeOverrides.find((row) => row.apiModelId === 'z-image-turbo')?.imageGeneration
      await canonicalGenerate(makeInput({ size }, { model: 'z-image-turbo' }), { mode: 'generate', support })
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
    const support = overrides.find(
      (row) => row.providerId === providerId && row.apiModelId === apiModelId
    )?.imageGeneration
    expect(support?.modes.edit?.maxInputImages).toBe(3)

    const readImage = vi.fn(async () => ({ content: new Uint8Array([1, 2, 3]), mime: 'image/png' }))
    stubImageRead(readImage)

    const threeFiles = Array.from({ length: 3 }, (_, index) => ({
      id: `ref-${index + 1}`,
      ext: 'png'
    })) as unknown as FileEntry[]
    await canonicalGenerate(makeInput({}, { providerId, model: apiModelId, inputFiles: threeFiles }), {
      mode: 'edit',
      support
    })
    expect(readImage).toHaveBeenCalledTimes(3)
    expect(lastGenerateCall().inputImages).toHaveLength(3)

    readImage.mockClear()
    generatePaintingMock.mockClear()
    const fourFiles = Array.from({ length: 4 }, (_, index) => ({
      id: `ref-${index + 1}`,
      ext: 'png'
    })) as unknown as FileEntry[]
    await expect(
      canonicalGenerate(makeInput({}, { providerId, model: apiModelId, inputFiles: fourFiles }), {
        mode: 'edit',
        support
      })
    ).rejects.toMatchObject({ name: 'PaintingGenerateError', code: 'INPUT_IMAGE_LIMIT_EXCEEDED' })
    expect(readImage).not.toHaveBeenCalled()
    expect(generatePaintingMock).not.toHaveBeenCalled()
  })
})

describe('Nano Banana 3 upscale and hard-mask contract', () => {
  const nanoBananaEnum = (options: string[], fallback: string, render?: 'chips') =>
    ({ type: 'enum', options, default: fallback, ...(render && { render }) }) as const
  const generateSupports = {
    aspectRatio: nanoBananaEnum(['ASPECT_1_1', 'ASPECT_16_9'], 'ASPECT_1_1', 'chips'),
    imageResolution: nanoBananaEnum(['1K', '2K', '4K', '8K'], '1K', 'chips'),
    background: nanoBananaEnum(['auto', 'transparent', 'opaque'], 'auto'),
    outputFormat: nanoBananaEnum(['auto', 'svg'], 'auto')
  }
  const support: ImageGenerationSupport = {
    modes: {
      generate: { maxInputImages: 14, supports: generateSupports },
      edit: { maxInputImages: 14, supports: generateSupports },
      upscale: {
        requirePrompt: false,
        maxInputImages: 14,
        supports: { imageResolution: nanoBananaEnum(['2K', '4K', '8K'], '2K', 'chips') }
      }
    }
  }
  const inputFiles = [{ id: 'base', ext: 'png' }] as unknown as FileEntry[]
  const maskDataUrl = 'data:image/png;base64,TUFTSw=='

  beforeEach(() => {
    generatePaintingMock.mockClear()
    const readImage = vi.fn(async () => ({ content: new Uint8Array([1, 2, 3]), mime: 'image/png' }))
    stubImageRead(readImage)
  })

  it('upscales with an empty prompt and only the upscale-mode params, never a mask', async () => {
    const input = makeInput(
      {
        size: '1792x1024',
        aspectRatio: 'ASPECT_16_9',
        imageResolution: '8K',
        background: 'transparent',
        outputFormat: 'svg'
      },
      { providerId: 'gemini', model: 'gemini-nano-banana-3', mode: 'upscale', prompt: '', inputFiles, maskDataUrl }
    )

    const result = await canonicalGenerate(input, { mode: 'upscale', support })
    expect(result.requestedSize).toBe('8K')

    const call = generatePaintingMock.mock.calls.at(-1)?.[0] as CapturedGenerate & { prompt: string; mask?: string }
    expect(call.prompt).toBe('')
    expect(call.paramValues).toEqual({ imageResolution: '8K' })
    expect(call.inputImages).toEqual(['data:image/png;base64,AQID'])
    expect(call).not.toHaveProperty('mask')
  })

  it('still requires a prompt for generation on the same model', async () => {
    await expect(
      canonicalGenerate(makeInput({}, { providerId: 'gemini', model: 'gemini-nano-banana-3', prompt: '' }), {
        mode: 'generate',
        support
      })
    ).rejects.toMatchObject({ code: 'PROMPT_REQUIRED' })
  })

  it('sends the draft mask with an edit of the attached base image', async () => {
    await canonicalGenerate(
      makeInput({}, { providerId: 'gemini', model: 'gemini-nano-banana-3', inputFiles, maskDataUrl }),
      { mode: 'edit', support }
    )

    expect(generatePaintingMock.mock.calls.at(-1)?.[0]).toHaveProperty('mask', maskDataUrl)
  })

  it.each([
    ['google-generate-content', 'google-vertex', false],
    ['google-generate-content', 'google', true],
    ['openai-image-generation', 'google-vertex', true],
    ['openai-image-edit', 'google-vertex', true]
  ] as const)(
    'checks the selected %s endpoint with %s as default (mask %s)',
    async (endpoint, adapterFamily, acceptsMask) => {
      const input = makeInput({}, { model: 'gemini-nano-banana-3', inputFiles, maskDataUrl })
      const compatible = { baseUrl: 'https://relay.example.com', adapterFamily: 'openai-compatible' } as const
      input.provider.defaultChatEndpoint = 'google-generate-content'
      input.provider.endpointConfigs = {
        'google-generate-content': { baseUrl: 'https://google.example.com', adapterFamily },
        'openai-image-generation': compatible,
        'openai-image-edit': compatible
      }
      await canonicalGenerate(input, { mode: 'edit', model: { endpointTypes: [endpoint] } })
      expect(lastGenerateCall()).toMatchObject({ mode: 'edit' })
      if (acceptsMask) expect(lastGenerateCall()).toHaveProperty('mask', maskDataUrl)
      else expect(lastGenerateCall()).not.toHaveProperty('mask')
    }
  )

  it('drops a stale mask when generating without a base image', async () => {
    await canonicalGenerate(makeInput({}, { providerId: 'gemini', model: 'gemini-nano-banana-3', maskDataUrl }), {
      mode: 'generate',
      support
    })

    expect(generatePaintingMock.mock.calls.at(-1)?.[0]).not.toHaveProperty('mask')
  })
})
