import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { FileProcessorOverrides } from '@shared/data/preference/preferenceTypes'

import { useFileProcessingPreferences } from '../hooks/useFileProcessingPreferences'

const ipcRequestMock = vi.hoisted(() => vi.fn())
const setPreferencesMock = vi.hoisted(() => vi.fn())
const setOverridesMock = vi.hoisted(() => vi.fn())
const preferencesMock = vi.hoisted(() => ({
  defaultDocumentProcessor: null as string | null,
  defaultImageProcessor: null as string | null
}))
const overridesMock = vi.hoisted(() => ({ value: {} as FileProcessorOverrides }))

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
    ipcRequestMock.mockResolvedValue(undefined)
  })

  it('routes API key edits through the main process instead of writing a captured map', async () => {
    const { result } = renderHook(() => useFileProcessingPreferences())

    await result.current.setApiKeys('mistral', ['mistral-key'])

    expect(ipcRequestMock).toHaveBeenCalledWith('file_processing.edit_processor_option', {
      processorId: 'mistral',
      edit: { type: 'apiKeys', apiKeys: ['mistral-key'] }
    })
    expect(setOverridesMock).not.toHaveBeenCalled()
  })

  it('routes capability edits through the main process', async () => {
    const { result } = renderHook(() => useFileProcessingPreferences())

    await result.current.setCapabilityField('paddleocr', 'document_to_markdown', 'modelId', 'PP-StructureV3')

    expect(ipcRequestMock).toHaveBeenCalledWith('file_processing.edit_processor_option', {
      processorId: 'paddleocr',
      edit: { type: 'capability', feature: 'document_to_markdown', field: 'modelId', value: 'PP-StructureV3' }
    })
    expect(setOverridesMock).not.toHaveBeenCalled()
  })

  it('routes language option edits through the main process', async () => {
    const { result } = renderHook(() => useFileProcessingPreferences())

    await result.current.setLanguageOptions('tesseract', ['eng', 'chi_sim'])

    expect(ipcRequestMock).toHaveBeenCalledWith('file_processing.edit_processor_option', {
      processorId: 'tesseract',
      edit: { type: 'langs', langs: ['eng', 'chi_sim'] }
    })
    expect(setOverridesMock).not.toHaveBeenCalled()
  })
})
