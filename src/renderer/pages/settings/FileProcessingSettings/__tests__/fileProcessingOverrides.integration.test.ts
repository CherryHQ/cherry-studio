import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import type { FileProcessorOverrides } from '@shared/data/preference/preferenceTypes'

vi.unmock('@data/PreferenceService')
vi.unmock('@data/hooks/usePreference')

const requestMock = vi.hoisted(() => vi.fn())

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: requestMock }
}))

it('retains the server and model when both are edited during an API key save', async ({ onTestFinished }) => {
  const key = 'feature.file_processing.overrides'
  const firstSave = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  requestMock
    .mockImplementationOnce(async () => {
      started.resolve()
      await firstSave.promise
      return { applied: true }
    })
    .mockResolvedValue({ applied: true })
  vi.stubGlobal('api', {
    preference: {
      get: async () => ({}),
      getMultipleRaw: async () => ({}),
      onChanged: () => () => {},
      subscribe: async () => {},
      set: vi.fn(async (_key: string, value: FileProcessorOverrides) => value)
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

  // Each write carries only this processor's slice and the snapshot it was built from, so the
  // second and third edits merge onto the first instead of onto a stale whole map.
  expect(requestMock).toHaveBeenNthCalledWith(1, 'file_processing.set_processor_override', {
    processorId: 'minicpm',
    previous: null,
    next: { apiKeys: ['key'] }
  })
  expect(requestMock).toHaveBeenNthCalledWith(2, 'file_processing.set_processor_override', {
    processorId: 'minicpm',
    previous: { apiKeys: ['key'] },
    next: { apiKeys: ['key'], capabilities: { image_to_text: { apiHost } } }
  })
  expect(requestMock).toHaveBeenNthCalledWith(3, 'file_processing.set_processor_override', {
    processorId: 'minicpm',
    previous: { apiKeys: ['key'], capabilities: { image_to_text: { apiHost } } },
    next: {
      apiKeys: ['key'],
      capabilities: { image_to_text: { apiHost, modelId } }
    }
  })
})
