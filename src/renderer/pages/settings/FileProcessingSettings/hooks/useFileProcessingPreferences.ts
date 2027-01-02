import { isEqual } from 'es-toolkit/compat'
import { useCallback, useMemo } from 'react'

import { useMultiplePreferences, usePreference } from '@data/hooks/usePreference'
import { preferenceService } from '@data/PreferenceService'
import { ipcApi } from '@renderer/ipc'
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
// The last slice this window wrote, so consecutive edits merge onto it before the preference
// broadcast comes back. Main still owns the authoritative map; this only orders this window's own
// writes and is cleared whenever a reset replaces what was stored.
const writtenOverrides = new Map<FileProcessorId, FileProcessorOverride | null>()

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
  const [overrides] = usePreference(OVERRIDES_KEY)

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
        const stored = preferenceService.getCachedValue(OVERRIDES_KEY) ?? overrides
        const previous = writtenOverrides.has(processorId)
          ? writtenOverrides.get(processorId)!
          : (stored[processorId] ?? null)
        const current = previous ?? {}
        const next = update(current)
        if (next === current) return
        // Every settings window shares this one map, so writing the whole map would restore fields
        // a reset in another window just cleared. Send this processor's slice with the snapshot it
        // was built from and let main drop it when that snapshot is already out of date.
        const { applied } = await ipcApi.request('file_processing.set_processor_override', {
          processorId,
          previous,
          next
        })
        if (applied) writtenOverrides.set(processorId, Object.keys(next).length ? next : null)
      }),
    [overrides]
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

  /** Whether the processor carries user-set recognition options (capability fields or language options). */
  const hasProcessorOptions = useCallback(
    (processorId: FileProcessorId) => {
      const override = overrides[processorId]
      return Boolean(
        (override?.capabilities &&
          Object.values(override.capabilities).some((capability) =>
            Object.keys(capability ?? {}).some((field) => field !== 'apiHost' || !override.apiKeys?.length)
          )) ||
        (override?.options?.langs && override.options.langs.length > 0)
      )
    },
    [overrides]
  )

  /**
   * Reset a processor's recognition options (capability fields and language
   * options) to the preset defaults. Saved credentials and their configured
   * API destinations stay together until the user explicitly edits them.
   */
  const resetProcessorOptions = useCallback(async (processorId: FileProcessorId) => {
    // Queue behind pending whole-map writes: an edit that lands after the reset would put the
    // cleared override back, so the reset runs in the same order the user made the changes.
    await overrideWrites.queue(async () => {
      await ipcApi.request('file_processing.reset_processor_options', { processorId })
      writtenOverrides.delete(processorId)
    })
  }, [])

  return {
    defaultDocumentProcessor: preferences.defaultDocumentProcessor,
    defaultImageProcessor: preferences.defaultImageProcessor,
    overrides,
    processors,
    hasProcessorOptions,
    resetProcessorOptions,
    setApiKeys,
    setCapabilityField,
    setDefaultProcessor,
    setLanguageOptions
  }
}
