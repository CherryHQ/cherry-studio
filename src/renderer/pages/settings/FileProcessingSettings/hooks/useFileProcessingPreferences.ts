import { isEqual } from 'es-toolkit/compat'
import { useCallback, useMemo } from 'react'

import { useMultiplePreferences, usePreference } from '@data/hooks/usePreference'
import { preferenceService } from '@data/PreferenceService'
import type {
  FileProcessorFeature,
  FileProcessorId,
  FileProcessorOverride
} from '@shared/data/preference/preferenceTypes'
import {
  type FileProcessorMerged,
  FILE_PROCESSOR_PRESET_MAP,
  PRESETS_FILE_PROCESSORS
} from '@shared/data/presets/fileProcessing'
import { Sequencer } from '@shared/utils/async'

const OVERRIDES_KEY = 'feature.file_processing.overrides'
// All processors share one preference. Serialize the read/merge/write across settings panels.
const overrideWrites = new Sequencer()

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
  const [overrides, setOverrides] = usePreference(OVERRIDES_KEY)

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
    (processorId: FileProcessorId, update: (current: FileProcessorOverride) => FileProcessorOverride) =>
      overrideWrites.queue(async () => {
        const latest = preferenceService.getCachedValue(OVERRIDES_KEY) ?? overrides
        const current = latest[processorId] ?? {}
        const next = update(current)
        if (next === current) return
        await setOverrides({ ...latest, [processorId]: next })
      }),
    [overrides, setOverrides]
  )

  const setApiKeys = useCallback(
    async (processorId: FileProcessorId, apiKeys: string[]) => {
      await updateProcessor(processorId, (current) =>
        isEqual(current.apiKeys ?? [], apiKeys) ? current : { ...current, apiKeys }
      )
    },
    [updateProcessor]
  )

  const setCapabilityField = useCallback(
    async (
      processorId: FileProcessorId,
      feature: FileProcessorFeature,
      field: 'apiHost' | 'modelId' | 'formulaLevel' | 'mergeCrossPageForms',
      value: string | number | boolean
    ) => {
      await updateProcessor(processorId, (current) => {
        const previous = current.capabilities?.[feature]
        const capability = { ...previous, [field]: value }
        if (processorId === 'minicpm' && (field === 'modelId' || field === 'apiHost')) {
          const preset = FILE_PROCESSOR_PRESET_MAP.minicpm.capabilities[0]
          if (value === preset[field]) delete capability[field]
        }
        if (previous?.[field] === capability[field]) return current
        return { ...current, capabilities: { ...current.capabilities, [feature]: capability } }
      })
    },
    [updateProcessor]
  )

  const setLanguageOptions = useCallback(
    async (processorId: Extract<FileProcessorId, 'system' | 'tesseract'>, langs: string[]) => {
      await updateProcessor(processorId, (current) => ({
        ...current,
        options: { ...current.options, langs }
      }))
    },
    [updateProcessor]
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
