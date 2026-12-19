import { type SetStateAction, useCallback, useMemo, useRef } from 'react'

import { useMultiplePreferences, usePreference } from '@data/hooks/usePreference'
import type {
  FileProcessorCapabilityOverride,
  FileProcessorFeature,
  FileProcessorId,
  FileProcessorOverride
} from '@shared/data/preference/preferenceTypes'
import { type FileProcessorMerged, PRESETS_FILE_PROCESSORS } from '@shared/data/presets/fileProcessing'

const FILE_PROCESSING_KEYS = {
  defaultDocumentProcessor: 'feature.file_processing.default_document_to_markdown',
  defaultImageProcessor: 'feature.file_processing.default_image_to_text'
} as const

const DEFAULT_KEY_BY_FEATURE = {
  document_to_markdown: 'defaultDocumentProcessor',
  image_to_text: 'defaultImageProcessor'
} as const satisfies Record<FileProcessorFeature, keyof typeof FILE_PROCESSING_KEYS>

export function useFileProcessingPreferences() {
  const [preferences, setPreferences] = useMultiplePreferences(FILE_PROCESSING_KEYS)
  const [overrides, setOverrides] = usePreference('feature.file_processing.overrides')

  // PreferenceService only exposes the head of its write queue to renders.
  const pendingOverrides = useRef<typeof overrides | null>(null)

  const processors = useMemo<FileProcessorMerged[]>(() => {
    return PRESETS_FILE_PROCESSORS.map((preset) => {
      const override = overrides[preset.id]

      return {
        ...preset,
        ...override,
        capabilities: preset.capabilities.map((capability) => ({
          ...capability,
          ...override?.capabilities?.[capability.feature]
        }))
      }
    })
  }, [overrides])

  const setDefaultProcessor = useCallback(
    async (feature: FileProcessorFeature, processorId: FileProcessorId) => {
      await setPreferences({
        [DEFAULT_KEY_BY_FEATURE[feature]]: processorId
      })
    },
    [setPreferences]
  )

  const updateProcessor = useCallback(
    async (processorId: FileProcessorId, patch: FileProcessorOverride) => {
      const current = pendingOverrides.current ?? overrides
      const next = { ...current, [processorId]: { ...current[processorId], ...patch } }
      pendingOverrides.current = next
      try {
        await setOverrides(next)
      } finally {
        if (pendingOverrides.current === next) pendingOverrides.current = null
      }
    },
    [overrides, setOverrides]
  )

  const setApiKeys = useCallback(
    async (processorId: FileProcessorId, apiKeys: string[]) => {
      await updateProcessor(processorId, { apiKeys })
    },
    [updateProcessor]
  )

  const setCapabilityField = useCallback(
    async <K extends keyof FileProcessorCapabilityOverride>(
      processorId: FileProcessorId,
      feature: FileProcessorFeature,
      field: K,
      value: SetStateAction<FileProcessorCapabilityOverride[K]>
    ) => {
      const capabilities = (pendingOverrides.current ?? overrides)[processorId]?.capabilities
      const capability = { ...capabilities?.[feature] }
      const next = typeof value === 'function' ? value(capability[field]) : value
      if (next === undefined) delete capability[field]
      else capability[field] = next
      await updateProcessor(processorId, {
        capabilities: {
          ...capabilities,
          [feature]: capability
        }
      })
    },
    [overrides, updateProcessor]
  )

  const setLanguageOptions = useCallback(
    async (processorId: Extract<FileProcessorId, 'system' | 'tesseract'>, langs: string[]) => {
      await updateProcessor(processorId, {
        options: { ...(pendingOverrides.current ?? overrides)[processorId]?.options, langs }
      })
    },
    [overrides, updateProcessor]
  )

  return {
    defaultDocumentProcessor: preferences.defaultDocumentProcessor,
    defaultImageProcessor: preferences.defaultImageProcessor,
    overrides,
    processors,
    setApiKeys,
    setCapabilityField,
    setDefaultProcessor,
    setLanguageOptions
  }
}
