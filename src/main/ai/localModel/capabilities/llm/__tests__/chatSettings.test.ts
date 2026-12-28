import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, expect, it } from 'vitest'

import { localChatSettingsPatchSchema } from '@shared/data/presets/localLlm'

import { getLocalChatSettings, setLocalChatSettings, setChatRecommendations } from '../chatSettings'

beforeEach(() => MockMainPreferenceServiceUtils.resetMocks())

it('preserves older preferences and applies independent token limits only to the selected model', async () => {
  const id = 'lfm2.5-1.2b-q4_k_m'
  const legacy = { contextSize: 8192, temperature: 0.4, topK: 16, topP: 0.8 }
  MockMainPreferenceServiceUtils.setMultiplePreferenceValues({ 'feature.local_model.chat_settings': { [id]: legacy } })
  expect(getLocalChatSettings(id).settings).toEqual({
    ...legacy,
    maxInputTokens: 0,
    maxOutputTokens: 0,
    memoryMode: 'balanced',
    idleUnloadMinutes: 5
  })
  const settings = {
    ...legacy,
    memoryMode: 'performance' as const,
    maxInputTokens: 1024,
    maxOutputTokens: 64,
    idleUnloadMinutes: 0
  }
  await setLocalChatSettings(id, settings)
  expect(getLocalChatSettings(id).settings).toEqual(settings)
  await setLocalChatSettings(id, localChatSettingsPatchSchema.parse({ temperature: 0.7 }))
  expect(getLocalChatSettings(id).settings).toEqual({ ...settings, temperature: 0.7 })
  for (const field of ['maxInputTokens', 'maxOutputTokens']) {
    await expect(setLocalChatSettings(id, { ...settings, [field]: 32769 })).rejects.toThrow(RangeError)
  }
  await setLocalChatSettings(id, { idleUnloadMinutes: 35_791 })
  expect(getLocalChatSettings(id).settings.idleUnloadMinutes).toBe(35_791)
  for (const value of [-1, 0.5, 35_792]) {
    await expect(setLocalChatSettings(id, { idleUnloadMinutes: value })).rejects.toThrow()
  }
  expect(getLocalChatSettings('qwen3.5-4b-q4_k_m').settings).toMatchObject({
    maxInputTokens: 0,
    maxOutputTokens: 0,
    memoryMode: 'balanced',
    idleUnloadMinutes: 5
  })
})

it.each([
  ['qwen3.5-4b-q4_k_m', 262_144],
  ['qwen3.5-9b-q4_k_m', 262_144],
  ['qwen3.5-4b-q4_0', 262_144],
  ['qwen3.5-9b-q4_0', 262_144],
  ['qwen3.6-35b-a3b-iq4_xs', 262_144],
  ['qwen3.8-flash-next-iq4_nl', 262_144],
  ['gemma-4-e4b-it-q4_0', 131_072],
  ['gpt-oss-20b-mxfp4', 131_072],
  ['lfm2.5-1.2b-q4_k_m', 32_768]
] as const)('accepts the native context window for %s and rejects one token more', async (id, limit) => {
  const settings = { ...getLocalChatSettings(id).defaults, contextSize: limit }
  await setLocalChatSettings(id, settings)
  expect(getLocalChatSettings(id).settings.contextSize).toBe(limit)
  await expect(setLocalChatSettings(id, { ...settings, contextSize: limit + 1 })).rejects.toThrow(RangeError)
  expect(getLocalChatSettings(id).settings.contextSize).toBe(limit)
})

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

it('uses cached cloud contextSize as default within native window while keeping explicit user overrides', async () => {
  const id = 'qwen3.5-4b-q4_k_m'
  setChatRecommendations(new Map([[id, { contextSize: 32_768 }]]))
  try {
    expect(getLocalChatSettings(id).defaults.contextSize).toBe(32_768)
    expect(getLocalChatSettings(id).settings.contextSize).toBe(32_768)

    await setLocalChatSettings(id, { contextSize: 16_384 })
    expect(getLocalChatSettings(id).settings.contextSize).toBe(16_384)
  } finally {
    setChatRecommendations(new Map())
  }
})

it('clamps undersized cloud contextSize defaults up to 32k while allowing smaller explicit user overrides', async () => {
  const id = 'qwen3.5-4b-q4_k_m'
  setChatRecommendations(new Map([[id, { contextSize: 4096 }]]))
  try {
    expect(getLocalChatSettings(id).defaults.contextSize).toBe(32_768)
    expect(getLocalChatSettings(id).settings.contextSize).toBe(32_768)

    await setLocalChatSettings(id, { contextSize: 8192 })
    expect(getLocalChatSettings(id).settings.contextSize).toBe(8192)
  } finally {
    setChatRecommendations(new Map())
  }
})

it('does not freeze global idleUnloadMinutes when editing unrelated per-model fields', async () => {
  const id = 'qwen3.5-4b-q4_k_m'
  await setLocalChatSettings(id, { temperature: 0.3 })
  MockMainPreferenceServiceUtils.setMultiplePreferenceValues({ 'feature.local_model.idle_unload_minutes': 0 })
  expect(getLocalChatSettings(id).settings.idleUnloadMinutes).toBe(0)
  expect(getLocalChatSettings(id).settings.temperature).toBe(0.3)
})
