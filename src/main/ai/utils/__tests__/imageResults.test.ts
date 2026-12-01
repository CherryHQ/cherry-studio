import { MockMainFileManagerExport } from '@test-mocks/main/FileManager'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { FileEntrySchema } from '@shared/data/types/file'

import { discardImageResults, stageImageResults } from '../imageResults'

const { download } = vi.hoisted(() => ({ download: vi.fn() }))
vi.mock('@main/utils/downloadAsBase64', () => ({ downloadImageAsBase64: download }))
const manager = MockMainFileManagerExport.fileManager
const DATA = 'data:image/png;base64,AQID'
const entry = (name: string) =>
  FileEntrySchema.parse({
    id: crypto.randomUUID(),
    origin: 'internal',
    name,
    ext: 'png',
    size: 3,
    contentHash: null,
    cleanupPolicy: 'delete_when_unreferenced',
    createdAt: 1,
    updatedAt: 1
  })

describe('generated image staging', () => {
  beforeEach(() => {
    manager.createInternalEntry.mockReset()
    manager.discardUnreferencedEntry.mockReset().mockResolvedValue(undefined)
    download.mockReset()
  })

  it('saves SDK bytes without downloading them again and rejects empty success', async () => {
    const file = entry('first')
    manager.createInternalEntry.mockResolvedValue(file)
    expect(await stageImageResults([DATA], undefined)).toEqual([file])
    expect(download).not.toHaveBeenCalled()
    expect(manager.createInternalEntry).toHaveBeenCalledWith({
      source: 'base64',
      data: DATA,
      cleanupPolicy: 'delete_when_unreferenced'
    })
    await expect(stageImageResults([], undefined)).rejects.toThrow('no persistable images')
  })

  it('compensates earlier outputs after a later write fails without replacing the original error', async () => {
    const file = entry('first')
    const failure = new Error('disk full')
    manager.createInternalEntry.mockResolvedValueOnce(file).mockRejectedValueOnce(failure)
    manager.discardUnreferencedEntry.mockRejectedValue(new Error('cleanup unavailable'))
    await expect(stageImageResults([DATA, DATA], undefined)).rejects.toBe(failure)
    expect(manager.discardUnreferencedEntry).toHaveBeenCalledWith(file.id)
  })

  it('waits for a pending creation before compensating an abort', async () => {
    const controller = new AbortController()
    const file = entry('late')
    manager.createInternalEntry.mockImplementation(async () => {
      controller.abort()
      return file
    })
    await expect(stageImageResults([DATA, DATA], controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(manager.createInternalEntry).toHaveBeenCalledTimes(1)
    expect(manager.discardUnreferencedEntry).toHaveBeenCalledWith(file.id)
  })

  it('returns a downloadable subset but rejects an entirely failed download set', async () => {
    const file = entry('downloaded')
    download.mockResolvedValueOnce(null).mockResolvedValueOnce({ media_type: 'image/png', data: 'AQID' })
    manager.createInternalEntry.mockResolvedValue(file)
    expect(
      await stageImageResults(['https://images.example/missing', 'https://images.example/result'], undefined)
    ).toEqual([file])
    download.mockResolvedValue(null)
    await expect(stageImageResults(['https://images.example/missing'], undefined)).rejects.toThrow(
      'no persistable images'
    )
  })

  it('strips extra MIME parameters from inline data URLs before schema validation', async () => {
    const file = entry('comfyui')
    manager.createInternalEntry.mockResolvedValue(file)
    expect(await stageImageResults(['data:image/png; name=example.png;base64,AQID'], undefined)).toEqual([file])
    expect(manager.createInternalEntry).toHaveBeenCalledWith({
      source: 'base64',
      data: DATA,
      cleanupPolicy: 'delete_when_unreferenced'
    })
  })

  it('continues compensating the complete created set when one removal fails', async () => {
    manager.discardUnreferencedEntry.mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce(undefined)
    const files = [entry('first'), entry('second')]
    await discardImageResults(files)
    expect(manager.discardUnreferencedEntry.mock.calls.map(([id]) => id)).toEqual(files.map((file) => file.id))
  })
})
