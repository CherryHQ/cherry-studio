import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import type { FileProcessorOverrides } from '@shared/data/preference/preferenceTypes'

vi.unmock('@data/PreferenceService')
vi.unmock('@data/hooks/usePreference')

it('sends each overlapping field edit instead of writing back a captured map', async ({ onTestFinished }) => {
  const key = 'feature.file_processing.overrides'
  const firstSave = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let stored: FileProcessorOverrides = {}

  // Stands in for the main process, which applies each edit to the current value and answers with the
  // map it committed. This double is not the thing under test: what this file proves is that the
  // renderer dispatches field edits instead of writing back a captured whole map, so that the
  // production merge never sees a stale snapshot. The merge itself is covered against the real
  // service in PreferenceService.fileProcessingOverrides.test.ts.
  const editFileProcessorOption = vi.fn(async (input: { processorId: string; edit: Record<string, any> }) => {
    const { processorId, edit } = input
    if (edit.type === 'apiKeys') {
      started.resolve()
      await firstSave.promise
    }
    const override = (stored as Record<string, any>)[processorId] ?? {}
    let next: Record<string, any>
    if (edit.type === 'apiKeys') {
      next = { ...override, apiKeys: edit.apiKeys }
    } else if (edit.type === 'langs') {
      next = { ...override, options: { ...override.options, langs: edit.langs } }
    } else {
      next = {
        ...override,
        capabilities: {
          ...override.capabilities,
          [edit.feature]: { ...override.capabilities?.[edit.feature], [edit.field]: edit.value }
        }
      }
    }
    stored = { ...(stored as Record<string, any>), [processorId]: next }
    return stored
  })

  vi.stubGlobal('api', {
    preference: {
      get: async () => stored,
      getMultipleRaw: async () => ({}),
      onChanged: () => () => {},
      subscribe: async () => {},
      set: async (_key: string, value: FileProcessorOverrides) => {
        stored = value
        return value
      }
    }
  })
  vi.doMock('@renderer/ipc', () => ({
    ipcApi: {
      request: async (route: string, input: { processorId: string; edit: Record<string, any> }) => {
        if (route !== 'file_processing.edit_processor_option') return undefined
        return editFileProcessorOption(input)
      }
    }
  }))
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })

  const { preferenceService } = await import('@data/PreferenceService')
  const { useFileProcessingPreferences } = await import('../hooks/useFileProcessingPreferences')
  await preferenceService.get(key)
  const { result } = renderHook(() => useFileProcessingPreferences())
  const apiHost = 'http://localhost:11434/v1'
  const modelId = 'my-model'

  await act(async () => {
    const keys = result.current.setApiKeys('minicpm', ['key'])
    await started.promise
    const host = result.current.setCapabilityField('minicpm', 'image_to_text', 'apiHost', apiHost)
    const model = result.current.setCapabilityField('minicpm', 'image_to_text', 'modelId', modelId)
    firstSave.resolve()
    await Promise.all([keys, host, model])
  })

  expect(editFileProcessorOption).toHaveBeenCalledTimes(3)
  expect(editFileProcessorOption.mock.calls.map(([{ edit }]) => edit)).toEqual([
    { type: 'apiKeys', apiKeys: ['key'] },
    { type: 'capability', feature: 'image_to_text', field: 'apiHost', value: apiHost },
    { type: 'capability', feature: 'image_to_text', field: 'modelId', value: modelId }
  ])
  // Three overlapping edits each arrived as a field edit while the first was still in flight, which is
  // what keeps the production merge from being handed a snapshot taken before the previous write.
  expect((stored as Record<string, any>).minicpm?.apiKeys).toEqual(['key'])
})
