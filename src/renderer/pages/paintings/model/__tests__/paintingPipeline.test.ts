import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { FileEntrySchema } from '@shared/data/types/file'
import type { ImageModeDef } from '@shared/data/types/model'

import { paintingGenerate } from '../paintingPipeline'
import type { GenerateInput } from '../types/generateInput'
import type { PaintingData } from '../types/paintingData'

const { prefetchMock, ipcRequestMock } = vi.hoisted(() => ({ prefetchMock: vi.fn(), ipcRequestMock: vi.fn() }))
vi.mock('@data/hooks/useDataApi', () => ({ prefetch: prefetchMock }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: ipcRequestMock } }))

const image = FileEntrySchema.parse({
  id: '00000000-0000-4000-8000-000000000001',
  cleanupPolicy: 'manual',
  origin: 'internal',
  name: 'reference',
  ext: 'png',
  size: 3,
  contentHash: null,
  createdAt: 0,
  updatedAt: 0
})

function makeInput(overrides: Partial<PaintingData> = {}, isFreshDraft = !overrides.persistedAt): GenerateInput {
  return {
    painting: {
      id: 'p1',
      providerId: 'aihubmix',
      mode: 'generate',
      model: 'image-model',
      prompt: 'a fox',
      files: [],
      params: {},
      ...overrides
    },
    provider: {
      id: 'aihubmix',
      name: 'AiHubMix',
      apiHost: 'https://example.com',
      isEnabled: true,
      getApiKey: async () => 'api-key'
    },
    tab: 'default',
    abortController: new AbortController(),
    isFreshDraft
  }
}

function sentPayload() {
  return ipcRequestMock.mock.calls.find(([route]) => route === 'ai.image.generate')?.[1]?.payload
}

describe('paintingGenerate', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    prefetchMock.mockReset()
    ipcRequestMock.mockReset().mockResolvedValue({ files: [image] })
    Object.assign(window, {
      api: {
        file: {
          binaryImage: vi.fn().mockResolvedValue({ data: [1, 2, 3], mime: 'image/png' }),
          getPhysicalPath: vi.fn().mockResolvedValue('/generated.png')
        }
      }
    })
  })

  it('sends edit mode and encoded references despite a saved generate mode', async () => {
    prefetchMock.mockResolvedValue({
      modes: { generate: { supports: {} }, edit: { requirePrompt: true, supports: {} } }
    })
    const result = await paintingGenerate(makeInput({ mode: 'generate', inputFiles: [image] }))
    expect(sentPayload()).toMatchObject({ mode: 'edit', inputImages: ['data:image/png;base64,AQID'] })
    expect(result[0]).toMatchObject({ path: '/generated.png', ext: '.png' })
  })

  describe('default image size in outbound image IPC', () => {
    const supportedSize = { type: 'enum', options: ['auto', '1024x1024', '1536x1024'], default: '1024x1024' } as const
    const generate = {
      supports: { size: { ...supportedSize, options: [...supportedSize.options] } }
    } satisfies ImageModeDef
    const fixedSize = { type: 'enum', options: ['1328x1328'], default: '1328x1328' } satisfies NonNullable<
      ImageModeDef['supports']
    >['size']

    it.each([
      { params: {}, expected: '1536x1024' },
      { params: { size: '1024x1024' }, expected: '1024x1024' }
    ])('sends $expected for draft params $params', async ({ params, expected }) => {
      MockUsePreferenceUtils.setPreferenceValue('feature.paintings.default_image_size', '1536x1024')
      prefetchMock.mockResolvedValue({ modes: { generate } })
      await paintingGenerate(makeInput({ params }))
      expect(sentPayload().paramValues.size).toBe(expected)
    })

    it.each([
      { label: 'cleared', preference: null, supports: generate.supports },
      { label: 'unsupported', preference: '1536x1024', supports: { size: fixedSize } }
    ])('omits size when the preference is $label', async ({ preference, supports }) => {
      MockUsePreferenceUtils.setPreferenceValue('feature.paintings.default_image_size', preference)
      prefetchMock.mockResolvedValue({ modes: { generate: { supports } } })
      await paintingGenerate(makeInput())
      expect(sentPayload().paramValues).not.toHaveProperty('size')
    })

    it.each([
      { label: 'supported', supports: generate.supports, expected: { size: '1536x1024' } },
      { label: 'unsupported', supports: { size: fixedSize }, expected: {} },
      { label: 'size is unavailable', supports: {}, expected: {} }
    ])('uses edit mode options when $label', async ({ supports, expected }) => {
      MockUsePreferenceUtils.setPreferenceValue('feature.paintings.default_image_size', '1536x1024')
      prefetchMock.mockResolvedValue({ modes: { generate, edit: { supports } } })
      await paintingGenerate(makeInput({ inputFiles: [image] }))
      expect(sentPayload()).toMatchObject({ mode: 'edit' })
      expect(sentPayload().paramValues).toStrictEqual(expected)
    })

    it('fills missing size only for a fresh draft, even after persistence', async () => {
      const paintingOverrides = { persistedAt: '2026-12-07T00:00:00.000Z', params: undefined }
      MockUsePreferenceUtils.setPreferenceValue('feature.paintings.default_image_size', '1536x1024')
      prefetchMock.mockResolvedValue({ modes: { generate } })

      await paintingGenerate(makeInput(paintingOverrides, true))
      expect(sentPayload().paramValues.size).toBe('1536x1024')

      ipcRequestMock.mockClear()
      await paintingGenerate(makeInput(paintingOverrides, false))
      expect(sentPayload().paramValues).not.toHaveProperty('size')
    })

    it('sends an explicit size from a reopened receipt', async () => {
      MockUsePreferenceUtils.setPreferenceValue('feature.paintings.default_image_size', '1536x1024')
      prefetchMock.mockResolvedValue({ modes: { generate } })
      await paintingGenerate(
        makeInput({ persistedAt: '2026-01-01T00:00:00.000Z', params: { size: '1024x1024' } }, false)
      )
      expect(sentPayload().paramValues.size).toBe('1024x1024')
    })
  })

  it('sends generation when the selected model only supports generation', async () => {
    prefetchMock.mockResolvedValue({ modes: { generate: { supports: {} } } })
    await paintingGenerate(makeInput({ mode: 'edit' }))
    expect(sentPayload()).toMatchObject({ mode: 'generate', uniqueModelId: 'aihubmix::image-model' })
  })

  it('honors an edit-only model that allows empty prompts', async () => {
    prefetchMock.mockResolvedValue({ modes: { edit: { requirePrompt: false, supports: {} } } })
    await paintingGenerate(makeInput({ mode: 'edit', prompt: '', inputFiles: [image] }))
    expect(sentPayload()).toMatchObject({ mode: 'edit', prompt: '' })
  })

  it('still sends reference image bytes when metadata is unavailable', async () => {
    prefetchMock.mockRejectedValue(new Error('offline'))
    await paintingGenerate(makeInput({ inputFiles: [image] }))
    expect(sentPayload()).toMatchObject({ inputImages: ['data:image/png;base64,AQID'] })
  })

  it('rejects missing model IDs before requesting generation', async () => {
    await expect(paintingGenerate(makeInput({ model: undefined }))).rejects.toMatchObject({
      code: 'MISSING_REQUIRED_FIELDS'
    })
    expect(ipcRequestMock).not.toHaveBeenCalled()
  })
})
