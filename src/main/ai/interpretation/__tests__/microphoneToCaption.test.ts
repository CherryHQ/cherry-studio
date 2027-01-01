import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { systemPreferences } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { TranslationSession } from '@main/ai/localModel'
import { BaseService } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import type {
  CaptionSegment,
  InterpretationCaptureRequest,
  InterpretationSessionEvent
} from '@shared/ai/interpretation'
import { CAPTURE_CHUNK_FRAMES } from '@shared/ipc/schemas/interpretation'

import { InterpretationSessionService } from '../InterpretationSessionService'
import { FakeStream, settleTasks, translated } from '../localEngine/__tests__/localEngineHarness'
import { InterpretationMicrophoneService } from '../microphone/InterpretationMicrophoneService'
import { EN_ZH, installRuntime, ZH_EN } from './interpretationHarness'

const WINDOW_ID = 'caption-window'
const CHUNK_MS = CAPTURE_CHUNK_FRAMES / 16

let sessions: InterpretationSessionService
let microphone: InterpretationMicrophoneService
let stream: FakeStream | undefined
let translationSignal: AbortSignal | undefined
let microphoneOpen: boolean
let capture: InterpretationCaptureRequest | undefined
/** What the caption window receives. */
let received: InterpretationSessionEvent[]

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
  BaseService.resetInstances()
  MockMainPreferenceServiceUtils.resetMocks()
  // Gain changes samples, and this test recognises them by their value.
  MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.microphone.auto_gain', false)
  vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue('granted')
  received = []
  stream = translationSignal = capture = undefined
  microphoneOpen = false
  installRuntime({
    InterpretationSessionService: () => sessions,
    VoiceSessionService: () => ({
      reserveAudio: async () => ({ dispose: () => {} }),
      grantReservedMicrophone: () => {
        microphoneOpen = true
        return { dispose: () => (microphoneOpen = false) }
      }
    }),
    WindowManager: () => ({
      getWindowType: () => WindowType.InterpretationCaption,
      getWindow: () => ({ webContents: { isDestroyed: () => false }, isDestroyed: () => false }),
      onWindowDestroyedByType: () => ({ dispose: () => {} })
    }),
    IpcApiService: () => ({
      send: (_id: string, name: string, payload: InterpretationCaptureRequest[]) => {
        if (name === 'ai.interpretation.capture.requested') [capture] = payload
      },
      broadcastToType: vi.fn(),
      broadcast: (name: string, payload: InterpretationSessionEvent) => {
        if (name === 'ai.interpretation.session_event') received.push(payload)
      }
    }),
    LocalModelService: () => ({ refreshStatus: () => ({ status: 'ready' }) }),
    AsrInferenceService: () => ({
      recognize: async (_model: string, signal: AbortSignal) => (stream = new FakeStream(signal))
    }),
    TranslationInferenceService: () => ({
      checkModel: () => ({ suitable: true, measured: true }),
      openSession: async (_model: string, signal: AbortSignal): Promise<TranslationSession> => {
        translationSignal = signal
        return { translate: async ({ text }) => translated(text), close: async () => {} }
      }
    })
  })
  sessions = new InterpretationSessionService()
  await sessions._doInit()
  microphone = new InterpretationMicrophoneService()
  await microphone._doInit()
})

afterEach(async () => {
  await microphone._doStop()
  await sessions._doStop()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** The latest revision of every caption, as the window shows it. */
function captions() {
  const latest = new Map<string, CaptionSegment>()
  for (const event of received) if (event.type === 'segment') latest.set(event.segment.id, event.segment)
  return [...latest.values()].map(({ source, translation, startMs, final }) => ({
    original: source.settled + source.tentative,
    translation: translation.settled,
    startMs,
    final
  }))
}

it('turns sound from the microphone into captions and says which sound was lost on the way', async () => {
  microphone.attach(WINDOW_ID)
  const started = await sessions.start({ engineId: 'local', directions: [ZH_EN, EN_ZH] })
  if (started.phase === 'idle') throw new Error('Expected an active session')
  await vi.advanceTimersByTimeAsync(0)
  await settleTasks()
  expect(sessions.getSnapshot().state.phase).toBe('running')
  const { captureId } = capture!
  microphone.report(WINDOW_ID, { captureId, event: { type: 'opened', device: 'Mic' } })

  let startFrame = 0
  const spoken: number[] = []
  const speak = async (chunks: number) => {
    for (let i = 0; i < chunks; i++) {
      await vi.advanceTimersByTimeAsync(CHUNK_MS)
      const value = Math.fround((spoken.length + 1) / 1_000)
      spoken.push(value)
      const samples = new Float32Array(CAPTURE_CHUNK_FRAMES).fill(value)
      expect(microphone.write(WINDOW_ID, { captureId, startFrame, capturedAt: Date.now(), samples })).toBe(true)
      startFrame += CAPTURE_CHUNK_FRAMES
      await settleTasks()
    }
  }

  await speak(10)
  stream!.hear('We go to the')
  await settleTasks()
  expect(captions()).toEqual([{ original: 'We go to the', translation: '', startMs: 1_000, final: false }])

  // The window drops two seconds, but goes on counting.
  await vi.advanceTimersByTimeAsync(2_000)
  startFrame += 2_000 * 16
  await speak(5)
  stream!.hear('It is late.')
  await settleTasks()
  expect(captions()).toEqual([
    { original: 'We go to the', translation: translated('We go to the'), startMs: 1_000, final: true },
    { original: 'It is late.', translation: translated('It is late.'), startMs: 3_500, final: true }
  ])
  expect(sessions.getSnapshot().gaps).toEqual([{ fromMs: 1_000, toMs: 3_000, reason: 'audio-lost' }])
  expect(stream!.audio.map(({ value }) => value)).toEqual(spoken)

  await sessions.stop(started.sessionId)
  expect(microphoneOpen).toBe(false)
  expect([stream!.signal.aborted, translationSignal!.aborted]).toEqual([true, true])
})
