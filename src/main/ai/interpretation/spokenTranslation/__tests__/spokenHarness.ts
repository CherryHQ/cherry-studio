import { vi } from 'vitest'

import type { SpeechExecution, SpeechRequest } from '@main/ai/voice/executionTypes'
import type { VoiceRuntimeError } from '@main/ai/voice/VoiceRuntimeError'
import { WindowType } from '@main/core/window/types'
import type { SpokenReadingRequest, SpokenTranslationState } from '@shared/ai/interpretation'
import { APPLE_TTS_MODEL_ID, KOKORO_TTS_MODEL_ID, type LocalSpeechVoice } from '@shared/ai/localVoice'
import { SpeechOutputKind } from '@shared/ai/voice'

export const CAPTION_WINDOW = 'caption-window'
const BYTES_PER_MS = 32

/** A 16 kHz mono WAV file of silence. */
export function silentWav(durationMs: number): Uint8Array {
  const data = Math.round(durationMs) * BYTES_PER_MS
  const file = Buffer.alloc(44 + data)
  file.write('RIFF', 0, 'latin1')
  file.writeUInt32LE(36 + data, 4)
  file.write('WAVEfmt ', 8, 'latin1')
  file.writeUInt32LE(16, 16)
  file.writeUInt16LE(1, 20)
  file.writeUInt16LE(1, 22)
  file.writeUInt32LE(16_000, 24)
  file.writeUInt32LE(BYTES_PER_MS * 1_000, 28)
  file.writeUInt16LE(2, 32)
  file.writeUInt16LE(16, 34)
  file.write('data', 36, 'latin1')
  file.writeUInt32LE(data, 40)
  return new Uint8Array(file)
}

/** The voices of a computer. Its system voices come first, as in the application. */
export class FakeVoices {
  readonly installed: Record<string, LocalSpeechVoice[]> = {
    [APPLE_TTS_MODEL_ID]: [
      { id: 'system-zh', name: 'Zh', locale: 'zh-CN' },
      { id: 'system-en', name: 'En', locale: 'en-US' }
    ],
    [KOKORO_TTS_MODEL_ID]: [{ id: 'kokoro-zh', name: 'Zh', locale: 'zh-CN', languages: ['zh-CN', 'en-US'] }]
  }
  readonly requests: SpeechRequest[] = []
  /** How long every sentence sounds, and how long it takes to make it. */
  durationMs = 2_000
  preparationMs = 0
  failure?: VoiceRuntimeError

  readonly list = async (modelId: string) => this.installed[modelId]

  readonly resolve = async ({ language }: { language?: string }) => {
    const voice = this.installed[APPLE_TTS_MODEL_ID].find(({ locale }) => locale === language)
    return voice
      ? { modelId: APPLE_TTS_MODEL_ID, voice: voice.id, language: voice.locale, status: { status: 'ready' as const } }
      : { modelId: APPLE_TTS_MODEL_ID, language, status: { status: 'not_installed' as const } }
  }

  /** Delivers even after it was cancelled, like a voice that finished just before. */
  readonly start = (request: SpeechRequest): SpeechExecution => {
    this.requests.push(request)
    const output = (async () => {
      if (this.preparationMs) await new Promise((resolve) => setTimeout(resolve, this.preparationMs))
      if (this.failure) throw this.failure
      const audio = silentWav(this.durationMs)
      return { kind: SpeechOutputKind.Audio, audio, mediaType: 'audio/wav' as const }
    })()
    void output.catch(() => undefined)
    return { output, completed: Promise.resolve(), closed: Promise.resolve(), cancel: async () => {} }
  }
}

/** What the caption window and every other window receive. */
export function installWindows() {
  const sent: (SpokenReadingRequest | null)[] = []
  const states: SpokenTranslationState[] = []
  let destroy = (_window: { id: string }) => {}
  return {
    sent,
    states,
    destroyCaptionWindow: () => destroy({ id: CAPTION_WINDOW }),
    services: {
      WindowManager: () => ({
        getWindowType: (id: string) => (id === CAPTION_WINDOW ? WindowType.InterpretationCaption : WindowType.Main),
        getWindow: () => ({ webContents: { isDestroyed: () => false }, isDestroyed: () => false }),
        onWindowDestroyedByType: (_type: WindowType, listener: typeof destroy) => {
          destroy = listener
          return { dispose: () => {} }
        }
      }),
      IpcApiService: () => ({
        send: (_id: string, name: string, payload: SpokenReadingRequest | null) => {
          if (name === 'ai.interpretation.spoken.requested') sent.push(payload)
        },
        broadcastToType: vi.fn(),
        broadcast: (name: string, payload: SpokenTranslationState) => {
          if (name === 'ai.interpretation.spoken.state_changed') states.push(payload)
        }
      })
    }
  }
}
