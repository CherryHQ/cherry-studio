import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as LifecycleModule from '@main/core/lifecycle'
import type { FileProcessorId } from '@shared/data/preference/preferenceTypes'

const { preferenceGetMock, preferenceSetMock } = vi.hoisted(() => ({
  preferenceGetMock: vi.fn(),
  preferenceSetMock: vi.fn()
}))

vi.mock('@application', () => ({
  application: {
    get: () => ({ get: preferenceGetMock, set: preferenceSetMock })
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
  }
}))

vi.mock('@main/core/lifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof LifecycleModule>()
  class MockBaseService {
    protected registerDisposable<T>(disposable: T): T {
      return disposable
    }
  }
  return { ...actual, BaseService: MockBaseService }
})

import { FileProcessingService } from '../FileProcessingService'

const overridesKey = 'feature.file_processing.overrides'
const reset = (processorId: FileProcessorId) => new FileProcessingService().resetProcessorOptions(processorId)

beforeEach(() => {
  vi.resetAllMocks()
  preferenceSetMock.mockResolvedValue(undefined)
})

describe('FileProcessingService.resetProcessorOptions', () => {
  it('keeps the saved keys and their hosts while clearing the recognition options', async () => {
    preferenceGetMock.mockReturnValue({
      doc2x: {
        apiKeys: ['saved-key'],
        capabilities: {
          document_to_markdown: {
            apiHost: 'https://gateway.example',
            modelId: 'custom',
            formulaLevel: 2
          },
          image_to_text: { apiHost: 'https://ocr.example', modelId: 'custom' }
        },
        options: { langs: ['en'] }
      }
    })

    await reset('doc2x')

    // A reset must not make the user re-enter a working key or the host it points at.
    expect(preferenceSetMock).toHaveBeenCalledWith(overridesKey, {
      doc2x: {
        apiKeys: ['saved-key'],
        capabilities: {
          document_to_markdown: { apiHost: 'https://gateway.example' },
          image_to_text: { apiHost: 'https://ocr.example' }
        }
      }
    })
  })

  it('drops the processor entirely when it has no keys to keep', async () => {
    preferenceGetMock.mockReturnValue({
      doc2x: { capabilities: { document_to_markdown: { modelId: 'custom' } } }
    })

    await reset('doc2x')

    expect(preferenceSetMock).toHaveBeenCalledWith(overridesKey, {})
  })

  it('leaves every other processor untouched', async () => {
    const untouched = {
      apiKeys: ['key-b'],
      capabilities: { document_to_markdown: { apiHost: 'https://b.example', modelId: 'custom' } }
    }
    preferenceGetMock.mockReturnValue({
      doc2x: {
        apiKeys: ['key-a'],
        capabilities: { document_to_markdown: { apiHost: 'https://a.example' } }
      },
      mineru: untouched
    })

    await reset('doc2x')

    expect(preferenceSetMock).toHaveBeenCalledWith(overridesKey, {
      doc2x: {
        apiKeys: ['key-a'],
        capabilities: { document_to_markdown: { apiHost: 'https://a.example' } }
      },
      mineru: untouched
    })
  })

  it('writes nothing when the processor has no saved options', async () => {
    preferenceGetMock.mockReturnValue({})

    await reset('doc2x')

    expect(preferenceSetMock).not.toHaveBeenCalled()
  })
})

describe('FileProcessingService.setProcessorOverride', () => {
  const write = (
    processorId: FileProcessorId,
    previous: Parameters<FileProcessingService['setProcessorOverride']>[1],
    next: Parameters<FileProcessingService['setProcessorOverride']>[2]
  ) => new FileProcessingService().setProcessorOverride(processorId, previous, next)

  it('drops a snapshot that a reset in another window already made stale', async () => {
    // Window A reads the processor while it still has recognition options and keeps that snapshot.
    const snapshot = {
      apiKeys: ['saved-key'],
      capabilities: { document_to_markdown: { modelId: 'custom' } },
      options: { langs: ['en'] }
    }
    preferenceGetMock.mockReturnValue({ doc2x: snapshot })

    // Window B resets it first, so the stored entry keeps only the credentials.
    await reset('doc2x')
    const stored = preferenceSetMock.mock.calls.at(-1)?.[1]
    expect(stored).toEqual({ doc2x: { apiKeys: ['saved-key'] } })

    // Window A's write must not put the cleared options back.
    preferenceGetMock.mockReturnValue(stored)
    await expect(write('doc2x', snapshot, { ...snapshot, options: { langs: ['en', 'de'] } })).resolves.toBe(false)
    expect(preferenceSetMock.mock.calls.at(-1)?.[1]).toEqual({ doc2x: { apiKeys: ['saved-key'] } })
  })

  it('writes the processor when the snapshot still matches, leaving other processors alone', async () => {
    const paddle = { capabilities: { document_to_markdown: { modelId: 'PP-StructureV3' } } }
    preferenceGetMock.mockReturnValue({ paddleocr: paddle, doc2x: { apiKeys: ['saved-key'] } })

    await expect(write('paddleocr', paddle, { ...paddle, options: { langs: ['en'] } })).resolves.toBe(true)
    expect(preferenceSetMock).toHaveBeenCalledWith(overridesKey, {
      paddleocr: {
        capabilities: { document_to_markdown: { modelId: 'PP-StructureV3' } },
        options: { langs: ['en'] }
      },
      doc2x: { apiKeys: ['saved-key'] }
    })
  })

  it('removes the entry when the write clears the last field', async () => {
    preferenceGetMock.mockReturnValue({ doc2x: { options: { langs: ['en'] } } })

    await expect(write('doc2x', { options: { langs: ['en'] } }, {})).resolves.toBe(true)
    expect(preferenceSetMock).toHaveBeenCalledWith(overridesKey, {})
  })
})
