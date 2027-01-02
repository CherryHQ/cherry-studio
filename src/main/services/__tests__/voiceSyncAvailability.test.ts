import { afterEach, expect, it, vi } from 'vitest'

import { voiceLanguageKeys } from '@data/preferenceSyncReferences'
import { resolveSpeechConfiguration, resolveTranscriptionConfiguration } from '@main/ai/voice/localAdapters'
import { APPLE_ASR_MODEL_ID, APPLE_TTS_MODEL_ID } from '@shared/ai/localVoice'

import { probeVoiceSyncAvailability } from '../voiceSyncAvailability'

vi.mock('@main/ai/voice/localAdapters', () => ({
  resolveSpeechConfiguration: vi.fn(),
  resolveTranscriptionConfiguration: vi.fn()
}))

afterEach(() => vi.restoreAllMocks())

it('returns the ready speech language when a stalled recognizer reaches the probe deadline', async () => {
  const deadline = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  vi.mocked(resolveTranscriptionConfiguration).mockReturnValue(new Promise(() => {}))
  vi.mocked(resolveSpeechConfiguration).mockResolvedValue({
    modelId: APPLE_TTS_MODEL_ID,
    language: 'de-DE',
    voice: 'local-voice',
    speed: 1,
    status: { status: 'ready' }
  })
  const result = probeVoiceSyncAvailability(
    { recognitionModel: APPLE_ASR_MODEL_ID, speechModel: APPLE_TTS_MODEL_ID, speechVoice: 'local-voice' },
    { [voiceLanguageKeys.recognition]: 'fr-FR', [voiceLanguageKeys.speech]: 'de-DE' },
    new AbortController().signal
  )
  await new Promise<void>((resolve) => setImmediate(resolve))
  deadline.abort()
  await expect(result).resolves.toEqual({ [voiceLanguageKeys.speech]: 'de-DE' })
}, 1_000)
