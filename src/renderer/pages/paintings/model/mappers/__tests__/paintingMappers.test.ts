import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { FileMetadata } from '@renderer/types/file'
import type { Painting as PaintingRecord } from '@shared/data/types/painting'

import { clearPaintingParamsCache, rememberPaintingParams } from '../../paintingParamsCache'
import { paintingDataToCreateDto } from '../paintingDataToCreateDto'
import { paintingDataToUpdateDto } from '../paintingDataToUpdateDto'
import { recordsToPaintingDataList, recordToPaintingData } from '../recordToPaintingData'

const { mockDataApiGet, mockGetPhysicalPath } = vi.hoisted(() => ({
  mockDataApiGet: vi.fn(),
  mockGetPhysicalPath: vi.fn()
}))

vi.mock('@data/DataApiService', () => ({
  dataApiService: {
    get: mockDataApiGet
  }
}))

vi.stubGlobal('window', {
  api: {
    ipcApi: {
      request: async (route: string, input: unknown) =>
        route === 'file.get_physical_path' ? { ok: true, data: await mockGetPhysicalPath(input) } : undefined
    }
  }
})

describe('paintingMappers', () => {
  const file: FileMetadata = {
    id: 'file-1',
    name: 'file-1.png',
    origin_name: 'file-1.png',
    path: '/tmp/file-1.png',
    size: 10,
    ext: '.png',
    type: 'image',
    created_at: '2026-01-01T00:00:00.000Z',
    count: 1
  }

  const record: PaintingRecord = {
    id: 'painting-1',
    providerId: 'silicon',
    modelId: 'silicon::model-1',
    prompt: 'draw a cat',
    files: {
      output: ['file-1', 'missing-file'],
      input: ['input-file-1', 'missing-input-file']
    },
    orderKey: 'a0',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }

  beforeEach(() => {
    mockDataApiGet.mockReset()
    mockGetPhysicalPath.mockReset()
    clearPaintingParamsCache()
    mockDataApiGet.mockImplementation(async (path: string) => {
      // DataApi path is `/files/entries/${id}` after template-literal resolution.
      const id = path.split('/').pop() ?? ''
      if (id === 'file-1' || id === 'input-file-1') {
        return {
          id,
          origin: 'internal',
          name: id,
          ext: 'png',
          size: 10,
          createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
          updatedAt: Date.parse('2026-01-01T00:00:00.000Z')
        }
      }
      throw new Error(`not found: ${id}`)
    })
    mockGetPhysicalPath.mockImplementation(async ({ id }: { id: string }) => `/tmp/${id}.png`)
  })

  it('hydrates a Painting record into PaintingData with resolved files', async () => {
    const result = await recordToPaintingData({ ...record, requestedSize: '1792x1024' })

    expect(result).toEqual({
      requestedSize: '1792x1024',
      id: 'painting-1',
      providerId: 'silicon',
      mode: 'generate',
      model: 'model-1',
      prompt: 'draw a cat',
      // `name` keeps the legacy on-disk filename (`${id}${ext}`) shape while
      // paintings still carry FileMetadata. `path` carries the main-resolved
      // physical path used for preview URLs; `origin_name` carries the
      // user-facing display name.
      files: [{ ...file, name: 'file-1.png', origin_name: 'file-1.png', path: '/tmp/file-1.png' }],
      // `inputFiles` are raw v2 `FileEntry[]` — the painting form passes them
      // through to canonicalGenerate which pre-fetches bytes via
      // the `file.read` route. No FileMetadata adaption.
      inputFiles: [
        {
          id: 'input-file-1',
          origin: 'internal',
          name: 'input-file-1',
          ext: 'png',
          size: 10,
          createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
          updatedAt: Date.parse('2026-01-01T00:00:00.000Z')
        }
      ],
      persistedAt: '2026-01-01T00:00:00.000Z'
    })
  })

  it('starts output and input file-entry batches concurrently', async () => {
    let resolveOutput!: (value: unknown) => void
    let resolveInput!: (value: unknown) => void
    const outputEntry = new Promise((resolve) => {
      resolveOutput = resolve
    })
    const inputEntry = new Promise((resolve) => {
      resolveInput = resolve
    })
    mockDataApiGet.mockImplementation((path: string) => (path.endsWith('/output-file') ? outputEntry : inputEntry))

    const hydration = recordToPaintingData({
      ...record,
      files: { output: ['output-file'], input: ['input-file'] }
    })

    expect(mockDataApiGet).toHaveBeenCalledTimes(2)
    expect(mockDataApiGet).toHaveBeenNthCalledWith(1, '/files/entries/output-file')
    expect(mockDataApiGet).toHaveBeenNthCalledWith(2, '/files/entries/input-file')

    resolveOutput({
      id: 'output-file',
      origin: 'internal',
      name: 'output-file',
      ext: 'png',
      size: 10,
      createdAt: 0,
      updatedAt: 0
    })
    resolveInput({
      id: 'input-file',
      origin: 'internal',
      name: 'input-file',
      ext: 'png',
      size: 10,
      createdAt: 0,
      updatedAt: 0
    })

    await hydration
  })

  it('round-trips painting through create DTO carrying only the frozen-receipt fields', async () => {
    const paintingDataList = await recordsToPaintingDataList([record])
    const paintingData = paintingDataList[0]

    expect(paintingDataList).toHaveLength(1)

    expect(
      paintingDataToCreateDto({
        ...paintingData,
        providerId: 'silicon'
      })
    ).toEqual({
      id: 'painting-1',
      providerId: 'silicon',
      modelId: 'model-1',
      prompt: 'draw a cat',
      files: {
        output: ['file-1'],
        input: ['input-file-1']
      }
    })
  })

  it('handles modelId: null — model resolves to undefined and round-trips as absent modelId', async () => {
    const nullModelRecord: PaintingRecord = {
      ...record,
      id: 'painting-null-model',
      modelId: null
    }

    const paintingData = await recordToPaintingData(nullModelRecord)
    expect(paintingData.model).toBeUndefined()

    const createDto = paintingDataToCreateDto({ ...paintingData, providerId: 'silicon' })
    expect(createDto.modelId).toBeUndefined()

    const updateDto = paintingDataToUpdateDto(paintingData)
    expect(updateDto.modelId).toBeUndefined()
  })

  it('translates a PaintingData into an UpdatePaintingDto', async () => {
    const paintingDataList = await recordsToPaintingDataList([record])
    const paintingData = paintingDataList[0]

    expect(paintingDataToUpdateDto(paintingData)).toEqual({
      providerId: 'silicon',
      modelId: 'model-1',
      prompt: 'draw a cat',
      files: {
        output: ['file-1'],
        input: ['input-file-1']
      }
    })
  })

  it('hydrates the raw receipt so read-time recall applies the latest snapshot (#25593)', async () => {
    rememberPaintingParams('painting-1', {
      params: { size: 'auto', quality: 'high' },
      mode: 'generate',
      requestTimeoutMs: 60000
    })
    const raw = await recordToPaintingData(record)
    // The receipt itself carries no params; history caches this raw shape and
    // merges the session snapshot at read time, so a retry remembered after
    // hydration still wins on re-select.
    expect(raw.params).toBeUndefined()
    expect(raw.requestTimeoutMs).toBeUndefined()
    const { withRecalledPaintingParams } = await import('../../paintingParamsCache')
    const result = withRecalledPaintingParams(raw)
    expect(result.params).toEqual({ size: 'auto', quality: 'high' })
    expect(result.requestTimeoutMs).toBe(60000)
  })
})
