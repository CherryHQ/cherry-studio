import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import type { FileProcessorOverrides } from '@shared/data/preference/preferenceTypes'
import { MASKED_VAULT_SECRET } from '@shared/utils/vault'

vi.unmock('@data/PreferenceService')
vi.unmock('@data/hooks/usePreference')

it('retains the server and model when both are edited during an API key save', async ({ onTestFinished }) => {
  const key = 'feature.file_processing.overrides'
  const firstSave = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const set = vi
    .fn(async (_key: string, value: FileProcessorOverrides) => value)
    .mockImplementationOnce(async () => {
      started.resolve()
      await firstSave.promise
      return { minicpm: { apiKeys: [MASKED_VAULT_SECRET] } }
    })
  vi.stubGlobal('api', {
    preference: {
      get: async () => ({}),
      getMultipleRaw: async () => ({}),
      onChanged: () => () => {},
      subscribe: async () => {},
      set
    }
  })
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

  expect(set).toHaveBeenNthCalledWith(1, key, { minicpm: { apiKeys: ['key'] } })
  const saved = { minicpm: { apiKeys: [MASKED_VAULT_SECRET], capabilities: { image_to_text: { apiHost, modelId } } } }
  expect(set).toHaveBeenLastCalledWith(key, saved)
  expect(result.current.overrides).toEqual(saved)
})
