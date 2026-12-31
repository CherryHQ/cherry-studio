import { mockPreferenceService } from '@test-mocks/renderer/PreferenceService'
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
    vi.mocked(mockPreferenceService.editFileProcessorOption).mockClear()
  })

  it('routes API key edits through the main process instead of writing a captured map', async () => {
    const { result } = renderHook(() => useFileProcessingPreferences())

    await result.current.setApiKeys('mistral', ['mistral-key'])

    expect(mockPreferenceService.editFileProcessorOption).toHaveBeenCalledWith('mistral', {
      type: 'apiKeys',
      apiKeys: ['mistral-key']
    })
    expect(setOverridesMock).not.toHaveBeenCalled()
  })

  it('routes capability edits through the main process', async () => {
    const { result } = renderHook(() => useFileProcessingPreferences())

    await result.current.setCapabilityField('paddleocr', 'document_to_markdown', 'modelId', 'PP-StructureV3')

    expect(mockPreferenceService.editFileProcessorOption).toHaveBeenCalledWith('paddleocr', {
      type: 'capability',
      feature: 'document_to_markdown',
      field: 'modelId',
      value: 'PP-StructureV3'
    })
    expect(setOverridesMock).not.toHaveBeenCalled()
  })

  it('routes language option edits through the main process', async () => {
    const { result } = renderHook(() => useFileProcessingPreferences())

    await result.current.setLanguageOptions('tesseract', ['eng', 'chi_sim'])

    expect(mockPreferenceService.editFileProcessorOption).toHaveBeenCalledWith('tesseract', {
      type: 'langs',
      langs: ['eng', 'chi_sim']
    })
    expect(setOverridesMock).not.toHaveBeenCalled()
  })
})
