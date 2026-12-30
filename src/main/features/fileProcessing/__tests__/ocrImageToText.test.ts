import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { FileProcessorMerged } from '@shared/data/presets/fileProcessing'
import type { FileHandle } from '@shared/data/types/file'

const {
  cacheStore,
  cacheGetMock,
  cacheSetMock,
  getVersionMock,
  resolveProcessorConfigByFeatureMock,
  getCapabilityHandlerMock,
  resolveFileProcessingFileInfoMock,
  assertFileTypeSupportedMock
} = vi.hoisted(() => {
  const store = new Map<string, unknown>()
  return {
    cacheStore: store,
    cacheGetMock: vi.fn((key: string) => store.get(key)),
    cacheSetMock: vi.fn((key: string, value: unknown) => {
      store.set(key, value)
    }),
    getVersionMock: vi.fn(),
    resolveProcessorConfigByFeatureMock: vi.fn(),
    getCapabilityHandlerMock: vi.fn(),
    resolveFileProcessingFileInfoMock: vi.fn(),
    assertFileTypeSupportedMock: vi.fn()
  }
})

vi.mock('@application', () => ({
  application: {
    get: (service: string) => {
      if (service === 'CacheService') {
        return { get: cacheGetMock, set: cacheSetMock }
      }
      if (service === 'FileManager') {
        return { getVersion: getVersionMock }
      }
      throw new Error(`Unexpected service: ${service}`)
    }
  }
}))

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }
}))

vi.mock('../config/resolveProcessorConfig', () => ({
  resolveProcessorConfigByFeature: resolveProcessorConfigByFeatureMock
}))

vi.mock('../tasks/jobExecution', () => ({
  assertFileTypeSupported: assertFileTypeSupportedMock,
  getCapabilityHandler: getCapabilityHandlerMock,
  resolveFileProcessingFileInfo: resolveFileProcessingFileInfoMock
}))

import { NoOcrTextError } from '../errors'
import { ocrImageToText } from '../ocrImageToText'

const entryFile: FileHandle = { kind: 'entry', entryId: 'entry-1' }

const makeConfig = (
  id: FileProcessorMerged['id'],
  overrides?: { apiHost?: string; modelId?: string }
): FileProcessorMerged => ({
  id,
  type: 'api',
  capabilities: [
    {
      feature: 'image_to_text',
      inputs: ['image'],
      output: 'text',
      ...overrides
    }
  ]
})

const makeBackgroundHandler = (execute: () => Promise<{ text: string }>) => ({
  prepare: vi.fn(async () => ({
    mode: 'background' as const,
    execute: vi.fn(execute)
  }))
})

beforeEach(() => {
  vi.resetAllMocks()
  cacheStore.clear()
  cacheGetMock.mockImplementation((key: string) => cacheStore.get(key))
  cacheSetMock.mockImplementation((key: string, value: unknown) => {
    cacheStore.set(key, value)
  })
  getVersionMock.mockResolvedValue({ mtime: 1000, size: 2048 })
  resolveFileProcessingFileInfoMock.mockResolvedValue({ path: '/tmp/test.png', mimeType: 'image/png' })
})

describe('ocrImageToText', () => {
  it('caches non-empty OCR results for the same file version and processor config', async () => {
    const config = makeConfig('minicpm', { apiHost: 'http://localhost:8000', modelId: 'minicpm-v1' })
    const handler = makeBackgroundHandler(async () => ({ text: 'ORANGE CRATE 7482' }))

    resolveProcessorConfigByFeatureMock.mockReturnValue(config)
    getCapabilityHandlerMock.mockReturnValue(handler)

    await expect(ocrImageToText(entryFile)).resolves.toBe('ORANGE CRATE 7482')
    await expect(ocrImageToText(entryFile)).resolves.toBe('ORANGE CRATE 7482')

    expect(handler.prepare).toHaveBeenCalledTimes(1)
    expect(cacheSetMock).toHaveBeenCalledTimes(1)
  })

  it('re-runs OCR when switching to a different OCR engine', async () => {
    const firstConfig = makeConfig('minicpm', { apiHost: 'http://localhost:8000', modelId: 'minicpm-v1' })
    const secondConfig = makeConfig('local-paddleocr')
    const firstHandler = makeBackgroundHandler(async () => ({ text: 'OLD TEXT' }))
    const secondHandler = makeBackgroundHandler(async () => ({ text: 'ORANGE CRATE 7482' }))

    resolveProcessorConfigByFeatureMock.mockReturnValueOnce(firstConfig).mockReturnValueOnce(secondConfig)
    getCapabilityHandlerMock.mockReturnValueOnce(firstHandler).mockReturnValueOnce(secondHandler)

    await expect(ocrImageToText(entryFile)).resolves.toBe('OLD TEXT')
    await expect(ocrImageToText(entryFile)).resolves.toBe('ORANGE CRATE 7482')

    expect(firstHandler.prepare).toHaveBeenCalledTimes(1)
    expect(secondHandler.prepare).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['system', ['en-us'], ['zh-cn']],
    ['system', ['en-us', 'zh-cn'], ['zh-cn', 'en-us']],
    ['tesseract', ['eng'], ['eng', 'chi_sim']]
  ] as const)('refreshes %s text when languages change from %j to %j', async (id, first, next) => {
    const config = { ...makeConfig(id), type: 'builtin' }
    const execute = vi.fn().mockResolvedValueOnce({ text: '1 20' }).mockResolvedValue({ text: '南京仓库 120' })
    getCapabilityHandlerMock.mockReturnValue(makeBackgroundHandler(execute))
    resolveProcessorConfigByFeatureMock
      .mockReturnValueOnce({ ...config, options: { langs: first } })
      .mockReturnValue({ ...config, options: { langs: next } })

    await expect(ocrImageToText(entryFile)).resolves.toBe('1 20')
    await expect(ocrImageToText(entryFile)).resolves.toBe('南京仓库 120')
    await expect(ocrImageToText(entryFile)).resolves.toBe('南京仓库 120')
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('re-runs OCR when the processor modelId or apiHost changes', async () => {
    const firstConfig = makeConfig('minicpm', { apiHost: 'http://localhost:8000', modelId: 'minicpm-v1' })
    const secondConfig = makeConfig('minicpm', { apiHost: 'http://localhost:8000', modelId: 'minicpm-v2' })
    const thirdConfig = makeConfig('minicpm', { apiHost: 'http://localhost:9000', modelId: 'minicpm-v2' })
    const firstHandler = makeBackgroundHandler(async () => ({ text: 'V1 TEXT' }))
    const secondHandler = makeBackgroundHandler(async () => ({ text: 'V2 TEXT' }))
    const thirdHandler = makeBackgroundHandler(async () => ({ text: 'HOST2 TEXT' }))

    resolveProcessorConfigByFeatureMock
      .mockReturnValueOnce(firstConfig)
      .mockReturnValueOnce(secondConfig)
      .mockReturnValueOnce(thirdConfig)
    getCapabilityHandlerMock
      .mockReturnValueOnce(firstHandler)
      .mockReturnValueOnce(secondHandler)
      .mockReturnValueOnce(thirdHandler)

    await expect(ocrImageToText(entryFile)).resolves.toBe('V1 TEXT')
    await expect(ocrImageToText(entryFile)).resolves.toBe('V2 TEXT')
    await expect(ocrImageToText(entryFile)).resolves.toBe('HOST2 TEXT')

    expect(firstHandler.prepare).toHaveBeenCalledTimes(1)
    expect(secondHandler.prepare).toHaveBeenCalledTimes(1)
    expect(thirdHandler.prepare).toHaveBeenCalledTimes(1)
  })

  it('does not cache empty or whitespace-only OCR results', async () => {
    const config = makeConfig('minicpm', { apiHost: 'http://localhost:8000', modelId: 'minicpm-v1' })
    const emptyHandler = makeBackgroundHandler(async () => ({ text: '   ' }))
    const retryHandler = makeBackgroundHandler(async () => ({ text: 'ORANGE CRATE 7482' }))

    resolveProcessorConfigByFeatureMock.mockReturnValue(config)
    getCapabilityHandlerMock.mockReturnValueOnce(emptyHandler).mockReturnValueOnce(retryHandler)

    await expect(ocrImageToText(entryFile)).resolves.toBe('   ')
    expect(cacheSetMock).not.toHaveBeenCalled()

    await expect(ocrImageToText(entryFile)).resolves.toBe('ORANGE CRATE 7482')
    expect(retryHandler.prepare).toHaveBeenCalledTimes(1)
    expect(cacheSetMock).toHaveBeenCalledTimes(1)
  })

  it('does not cache empty results produced by NoOcrTextError', async () => {
    const config = makeConfig('minicpm', { apiHost: 'http://localhost:8000', modelId: 'minicpm-v1' })
    const noTextHandler = makeBackgroundHandler(async () => {
      throw new NoOcrTextError()
    })
    const retryHandler = makeBackgroundHandler(async () => ({ text: 'RECOVERED' }))

    resolveProcessorConfigByFeatureMock.mockReturnValue(config)
    getCapabilityHandlerMock.mockReturnValueOnce(noTextHandler).mockReturnValueOnce(retryHandler)

    await expect(ocrImageToText(entryFile)).resolves.toBe('')
    expect(cacheSetMock).not.toHaveBeenCalled()

    await expect(ocrImageToText(entryFile)).resolves.toBe('RECOVERED')
    expect(retryHandler.prepare).toHaveBeenCalledTimes(1)
  })
})
