import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getLocalVoiceStatus,
  listLocalVoices,
  listVoiceModels,
  resolveSpeechConfiguration
} from '@main/ai/voice/localAdapters'
import { VoiceRuntimeError } from '@main/ai/voice/VoiceRuntimeError'
import {
  APPLE_ASR_MODEL_ID,
  APPLE_TTS_MODEL_ID,
  KOKORO_TTS_MODEL_ID,
  VoiceResourceOperation
} from '@shared/ai/localVoice'

import { listSpokenVoices } from '../spokenVoices'
import { FakeVoices } from './spokenHarness'

vi.mock('@main/ai/voice/localAdapters', () => ({
  getLocalVoiceStatus: vi.fn(),
  listLocalVoices: vi.fn(),
  listVoiceModels: vi.fn(),
  resolveSpeechConfiguration: vi.fn()
}))

describe('listSpokenVoices', () => {
  let voices: FakeVoices
  let kokoro: 'ready' | 'not_installed'

  beforeEach(() => {
    voices = new FakeVoices()
    kokoro = 'ready'
    vi.mocked(listVoiceModels).mockReturnValue({
      defaultSpeechModelId: APPLE_TTS_MODEL_ID,
      models: [
        { id: APPLE_ASR_MODEL_ID, resourceOperations: [VoiceResourceOperation.InstallLocale] },
        { id: APPLE_TTS_MODEL_ID, resourceOperations: [] },
        { id: KOKORO_TTS_MODEL_ID, resourceOperations: [VoiceResourceOperation.Download] }
      ]
    } as unknown as ReturnType<typeof listVoiceModels>)
    vi.mocked(getLocalVoiceStatus).mockImplementation(async () => ({ status: kokoro }))
    vi.mocked(listLocalVoices).mockImplementation(voices.list)
    vi.mocked(resolveSpeechConfiguration).mockImplementation(voices.resolve as typeof resolveSpeechConfiguration)
  })

  const SYSTEM = { modelId: APPLE_TTS_MODEL_ID, voice: 'system-zh', name: 'Zh', locale: 'zh-CN' }

  it('lists the voices of every model that reads the language, and the one that is used without a choice', async () => {
    expect(await listSpokenVoices('zh')).toEqual({
      defaultSpeechModelId: APPLE_TTS_MODEL_ID,
      standard: SYSTEM,
      voices: [SYSTEM, { modelId: KOKORO_TTS_MODEL_ID, voice: 'kokoro-zh', name: 'Zh', locale: 'zh-CN' }]
    })
  })

  it('leaves out a model that has to be downloaded first', async () => {
    kokoro = 'not_installed'
    expect((await listSpokenVoices('zh')).voices).toEqual([SYSTEM])
  })

  it('keeps the platform default model when it still has to be downloaded', async () => {
    kokoro = 'not_installed'
    const catalog = listVoiceModels()
    vi.mocked(listVoiceModels).mockReturnValue({
      ...catalog,
      defaultSpeechModelId: KOKORO_TTS_MODEL_ID,
      models: catalog.models.filter(({ id }) => id === KOKORO_TTS_MODEL_ID)
    })
    vi.mocked(resolveSpeechConfiguration).mockResolvedValue({
      modelId: KOKORO_TTS_MODEL_ID,
      voice: 'kokoro-zh',
      language: 'zh-CN',
      speed: 1,
      status: { status: 'not_installed', reason: 'model_required' }
    })
    expect(await listSpokenVoices('zh')).toEqual({ defaultSpeechModelId: KOKORO_TTS_MODEL_ID, voices: [] })
  })

  it('names no voice of the system where it has none, also if another model could read the language', async () => {
    voices.installed[APPLE_TTS_MODEL_ID] = []
    const list = await listSpokenVoices('zh')
    expect(list.standard).toBeUndefined()
    expect(list.voices.map(({ voice }) => voice)).toEqual(['kokoro-zh'])
  })

  it('offers no Cantonese voice for Mandarin', async () => {
    voices.installed[APPLE_TTS_MODEL_ID].push({ id: 'sinji', name: 'Sinji', locale: 'zh-HK' })
    expect((await listSpokenVoices('zh')).voices.map(({ voice }) => voice)).not.toContain('sinji')
  })

  it('fails instead of claiming that there are no voices', async () => {
    vi.mocked(listLocalVoices).mockRejectedValue(new VoiceRuntimeError('operation_failed'))
    await expect(listSpokenVoices('zh')).rejects.toThrow()
  })

  it('retries a default-voice lookup failure without reporting that the voice is missing', async () => {
    const failure = new VoiceRuntimeError('operation_failed')
    vi.mocked(resolveSpeechConfiguration).mockRejectedValueOnce(failure)
    await expect(listSpokenVoices('zh')).rejects.toBe(failure)
    await expect(listSpokenVoices('zh')).resolves.toMatchObject({ standard: SYSTEM })
  })

  it('reports a confirmed unavailable default while keeping other voices available', async () => {
    voices.installed[APPLE_TTS_MODEL_ID] = []
    vi.mocked(resolveSpeechConfiguration).mockRejectedValueOnce(new VoiceRuntimeError('voice_unavailable'))
    const list = await listSpokenVoices('zh')
    expect(list.standard).toBeUndefined()
    expect(list.voices.map(({ voice }) => voice)).toEqual(['kokoro-zh'])
  })
})
