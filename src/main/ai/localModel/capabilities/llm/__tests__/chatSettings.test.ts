import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, expect, it } from 'vitest'

import { getLocalChatSettings, setLocalChatSettings } from '../chatSettings'

beforeEach(() => MockMainPreferenceServiceUtils.resetMocks())

it('keeps chat defaults separate across models and rejects context sizes beyond the selected model limit', async () => {
  const small = 'lfm2.5-1.2b-q4_k_m'
  const large = 'qwen3.5-4b-q4_k_m'
  const original = getLocalChatSettings(large)
  const settings = { ...getLocalChatSettings(small).defaults, contextSize: 4096, temperature: 0, topK: 0, topP: 0.8 }
  await setLocalChatSettings(small, settings)
  expect(getLocalChatSettings(small).settings).toEqual(settings)
  expect(getLocalChatSettings(large)).toEqual(original)
  await expect(
    setLocalChatSettings(small, { ...settings, contextSize: original.defaults.contextSize })
  ).rejects.toThrow()
  expect(getLocalChatSettings(small).settings).toEqual(settings)
})
