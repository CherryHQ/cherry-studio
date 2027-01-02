import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { FileProcessorOverrides } from '@shared/data/preference/preferenceTypes'

import { useFileProcessingPreferences } from '../hooks/useFileProcessingPreferences'

const setPreferencesMock = vi.hoisted(() => vi.fn())
const setOverridesMock = vi.hoisted(() => vi.fn())
const preferencesMock = vi.hoisted(() => ({
  defaultDocumentProcessor: null as string | null,
  defaultImageProcessor: null as string | null
}))
const overridesMock = vi.hoisted(() => ({ value: {} as FileProcessorOverrides }))

const ipcRequestMock = vi.hoisted(() => vi.fn())

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequestMock }
}))

vi.mock('@data/hooks/usePreference', () => ({
  useMultiplePreferences: () => [preferencesMock, setPreferencesMock],
  usePreference: () => [overridesMock.value, setOverridesMock]
}))

describe('useFileProcessingPreferences', () => {
  beforeEach(() => {
    preferencesMock.defaultDocumentProcessor = null
    preferencesMock.defaultImageProcessor = null
    overridesMock.value = {}
    setPreferencesMock.mockReset()
    setPreferencesMock.mockResolvedValue(undefined)
    setOverridesMock.mockReset()
    setOverridesMock.mockResolvedValue(undefined)
    ipcRequestMock.mockReset()
    ipcRequestMock.mockResolvedValue({ applied: true })
  })

  it('writes API keys by merging into the current overrides', async () => {
    overridesMock.value = {
      paddleocr: {
        capabilities: {
          document_to_markdown: {
            modelId: 'PP-StructureV3'
          }
        }
      }
    }

    const { result } = renderHook(() => useFileProcessingPreferences())

    await result.current.setApiKeys('mistral', ['mistral-key'])

    expect(ipcRequestMock).toHaveBeenCalledWith('file_processing.set_processor_override', {
      processorId: 'mistral',
      previous: null,
      next: { apiKeys: ['mistral-key'] }
    })
  })

  it('writes capability fields by preserving existing processor override fields', async () => {
    overridesMock.value = {
      paddleocr: {
        apiKeys: ['paddle-key'],
        capabilities: {
          image_to_text: {
            modelId: 'PP-OCRv5'
          }
        }
      }
    }

    const { result } = renderHook(() => useFileProcessingPreferences())

    await result.current.setCapabilityField('paddleocr', 'document_to_markdown', 'modelId', 'PP-StructureV3')

    expect(ipcRequestMock).toHaveBeenCalledWith('file_processing.set_processor_override', {
      processorId: 'paddleocr',
      previous: {
        apiKeys: ['paddle-key'],
        capabilities: {
          image_to_text: {
            modelId: 'PP-OCRv5'
          }
        }
      },
      next: {
        apiKeys: ['paddle-key'],
        capabilities: {
          image_to_text: {
            modelId: 'PP-OCRv5'
          },
          document_to_markdown: {
            modelId: 'PP-StructureV3'
          }
        }
      }
    })
  })

  it('runs a reset behind an option write that is still in flight', async () => {
    let releaseWrite: () => void = () => {}
    ipcRequestMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseWrite = () => resolve()
        })
    )
    const { result } = renderHook(() => useFileProcessingPreferences())

    const write = result.current.setCapabilityField('minicpm', 'image_to_text', 'modelId', 'custom')
    const resetPromise = result.current.resetProcessorOptions('minicpm')
    await Promise.resolve()
    // The reset waits for the queued write instead of racing it.
    expect(ipcRequestMock).not.toHaveBeenCalledWith('file_processing.reset_processor_options', expect.anything())

    releaseWrite()
    await Promise.all([write, resetPromise])
    expect(ipcRequestMock).toHaveBeenCalledWith('file_processing.reset_processor_options', {
      processorId: 'minicpm'
    })
    ipcRequestMock.mockReset()
    ipcRequestMock.mockResolvedValue({ applied: true })
  })

  it('writes language options from the current overrides', async () => {
    overridesMock.value = {
      tesseract: {
        apiKeys: ['unused-key']
      }
    }

    const { result } = renderHook(() => useFileProcessingPreferences())

    await result.current.setLanguageOptions('tesseract', ['eng', 'chi_sim'])

    expect(ipcRequestMock).toHaveBeenCalledWith('file_processing.set_processor_override', {
      processorId: 'tesseract',
      previous: { apiKeys: ['unused-key'] },
      next: {
        apiKeys: ['unused-key'],
        options: {
          langs: ['eng', 'chi_sim']
        }
      }
    })
  })
})
