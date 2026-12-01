import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { fileEntryService } from '@data/services/FileEntryService'
import { fileRefService } from '@data/services/FileRefService'
import { paintingService } from '@data/services/PaintingService'
import { danglingCache } from '@main/services/file/danglingCache'
import { discardUnreferencedEntry, retainEntries } from '@main/services/file/internal/entry/lifecycle'
import { createVersionCacheImpl } from '@main/services/file/versionCache'
import { createUniqueModelId } from '@shared/data/types/model'
import { KeyedMutex } from '@shared/utils/async/KeyedMutex'

describe('painting delivery and output ownership', () => {
  setupTestDatabase()
  afterEach(() => vi.restoreAllMocks())
  const deps = {
    fileEntryService,
    fileRefService,
    danglingCache,
    versionCache: createVersionCacheImpl(10),
    contentWriteLock: new KeyedMutex()
  }
  const expected = {
    providerId: 'image-provider',
    modelId: createUniqueModelId('image-provider', 'image-model'),
    prompt: 'a fox'
  }
  const receipt = () => paintingService.create({ ...expected, files: { input: [], output: [] } })
  const file = () =>
    fileEntryService.create({
      id: crypto.randomUUID(),
      origin: 'internal',
      name: 'generated',
      ext: 'png',
      size: 3,
      cleanupPolicy: 'delete_when_unreferenced'
    })

  it('attaches the complete output before a reply and preserves it during late compensation', async () => {
    const painting = receipt()
    const output = file()
    paintingService.completeGeneration(painting.id, expected, [output.id])
    await discardUnreferencedEntry(deps, output.id)
    expect(paintingService.getById(painting.id).files.output).toEqual([output.id])
    expect(fileEntryService.getById(output.id).cleanupPolicy).toBe('delete_when_unreferenced')
  })

  it('rejects missing files atomically instead of silently attaching a subset', () => {
    const painting = receipt()
    const output = file()
    expect(() => paintingService.completeGeneration(painting.id, expected, [output.id, crypto.randomUUID()])).toThrow()
    expect(paintingService.getById(painting.id).files.output).toEqual([])
  })

  it('rejects changed or deleted destinations before attaching output', () => {
    const painting = receipt()
    const output = file()
    paintingService.update(painting.id, { prompt: 'a different request' })
    expect(() => paintingService.completeGeneration(painting.id, expected, [output.id])).toThrow()
    paintingService.delete(painting.id)
    expect(() => paintingService.assertGenerationDestination(painting.id, expected)).toThrow()
  })

  it('cannot overwrite an already completed receipt', () => {
    const painting = receipt()
    const first = file()
    const second = file()
    paintingService.completeGeneration(painting.id, expected, [first.id])
    expect(() => paintingService.completeGeneration(painting.id, expected, [second.id])).toThrow()
    expect(paintingService.getById(painting.id).files.output).toEqual([first.id])
  })

  it('rolls back an output association when its transaction fails', () => {
    const painting = receipt()
    const output = file()
    const service = application.get('DbService')
    const original = vi.mocked(service.withWriteTx).getMockImplementation() ?? service.withWriteTx
    vi.spyOn(service, 'withWriteTx').mockImplementationOnce((fn) =>
      original.call(service, (tx) => {
        fn(tx)
        throw new Error('commit rejected')
      })
    )
    expect(() => paintingService.completeGeneration(painting.id, expected, [output.id])).toThrow('commit rejected')
    expect(paintingService.getById(painting.id).files.output).toEqual([])
  })

  it('retains a manual delivery atomically and never lets compensation remove it', async () => {
    const output = file()
    expect(() => retainEntries(deps, [output.id, crypto.randomUUID()])).toThrow()
    expect(fileEntryService.getById(output.id).cleanupPolicy).toBe('delete_when_unreferenced')
    retainEntries(deps, [output.id])
    await discardUnreferencedEntry(deps, output.id)
    expect(fileEntryService.getById(output.id).cleanupPolicy).toBe('manual')
  })

  it('preserves double-colon custom model IDs under the provider prefix during receipt creation and completion', () => {
    const customExpected = {
      providerId: 'custom',
      modelId: createUniqueModelId('custom', 'tenant::image'),
      prompt: 'a fox'
    }
    const painting = paintingService.create({
      providerId: 'custom',
      modelId: 'tenant::image',
      prompt: 'a fox',
      files: { input: [], output: [] }
    })
    expect(painting.modelId).toBe('custom::tenant::image')
    const output = file()
    paintingService.completeGeneration(painting.id, customExpected, [output.id])
    expect(paintingService.getById(painting.id).files.output).toEqual([output.id])
  })
})
