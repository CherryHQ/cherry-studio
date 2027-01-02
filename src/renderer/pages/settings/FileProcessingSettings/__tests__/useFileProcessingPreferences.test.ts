import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@data/PreferenceService'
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

  it('applies the committed map from the reply before the setter resolves', async () => {
    const committed: FileProcessorOverrides = { mistral: { apiKeys: ['first-key'] } }
    ipcRequestMock.mockResolvedValue(committed)
    const { result } = renderHook(() => useFileProcessingPreferences())

    await result.current.setApiKeys('mistral', ['first-key'])

    // A caller that reads the cache straight after the setter (the API-key list does) must see the
    // value main stored, even when the preference broadcast has not arrived yet.
    expect(preferenceService.getCachedValue('feature.file_processing.overrides')).toEqual(committed)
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
