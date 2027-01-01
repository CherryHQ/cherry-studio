import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { systemPreferences } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { TranslationSession } from '@main/ai/localModel'
import { startSpeech } from '@main/ai/voice/execution'
import { listLocalVoices, resolveSpeechConfiguration } from '@main/ai/voice/localAdapters'
import { BaseService } from '@main/core/lifecycle'
import type { InterpretationCaptureRequest, SpokenReadingRequest } from '@shared/ai/interpretation'
import { CAPTURE_CHUNK_FRAMES } from '@shared/ipc/schemas/interpretation'

import { EN_ZH, installRuntime, ZH_EN } from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'
import { FakeStream, settleTasks, translated } from '../../localEngine/__tests__/localEngineHarness'
import { InterpretationMicrophoneService } from '../../microphone/InterpretationMicrophoneService'
import { SpokenTranslationService } from '../SpokenTranslationService'
import { CAPTION_WINDOW, FakeVoices, installWindows } from './spokenHarness'

vi.mock('@main/ai/voice/execution', () => ({ startSpeech: vi.fn() }))
vi.mock('@main/ai/voice/localAdapters', async (original) => ({
  ...(await original<object>()),
  listLocalVoices: vi.fn(),
  resolveSpeechConfiguration: vi.fn()
}))

const CHUNK_MS = CAPTURE_CHUNK_FRAMES / 16
const ROOM_ECHO_MS = 300
const setPreference = MockMainPreferenceServiceUtils.simulateExternalPreferenceChange

/** What someone says, told apart by the value of its samples. */
const SCHOOL = { value: 0.25, text: 'We go to the school.' }
const LATE = { value: 0.5, text: 'It is late.' }
const VOICE = { value: 0.75, text: 'The voice.' }

let sessions: InterpretationSessionService
let microphone: InterpretationMicrophoneService
let spoken: SpokenTranslationService
let voices: FakeVoices
let stream: FakeStream | undefined
let capture: InterpretationCaptureRequest | undefined
let startFrame: number
/** The sentence that the window plays, and until when a room gives it back. */
let playing: { readingId: string; endsAt: number } | undefined
let echoesUntil: number
let recognised: number

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
  BaseService.resetInstances()
  MockMainPreferenceServiceUtils.resetMocks()
  // Gain changes samples, and this test recognises them by their value.
  MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.microphone.auto_gain', false)
  vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue('granted')
  voices = new FakeVoices()
  vi.mocked(startSpeech).mockImplementation(voices.start)
  vi.mocked(listLocalVoices).mockImplementation(voices.list)
  vi.mocked(resolveSpeechConfiguration).mockImplementation(voices.resolve as typeof resolveSpeechConfiguration)
  stream = capture = playing = undefined
  startFrame = echoesUntil = recognised = 0
  installRuntime({
    InterpretationSessionService: () => sessions,
    InterpretationMicrophoneService: () => microphone,
    VoiceSessionService: () => ({
      reserveAudio: async () => ({ dispose: () => {} }),
      grantReservedMicrophone: () => ({ dispose: () => {} })
    }),
    WindowManager: installWindows().services.WindowManager,
    IpcApiService: () => ({
      send: (_id: string, name: string, payload: unknown) => {
        if (name === 'ai.interpretation.capture.requested') [capture] = payload as InterpretationCaptureRequest[]
        if (name === 'ai.interpretation.spoken.requested') play(payload as SpokenReadingRequest | null)
      },
      broadcastToType: vi.fn(),
      broadcast: vi.fn()
    }),
    LocalModelService: () => ({ refreshStatus: () => ({ status: 'ready' }) }),
    AsrInferenceService: () => ({
      recognize: async (_model: string, signal: AbortSignal) => (stream = new FakeStream(signal))
    }),
    TranslationInferenceService: () => ({
      checkModel: () => ({ suitable: true, measured: true }),
      openSession: async (): Promise<TranslationSession> => ({
        translate: async ({ text }) => translated(text),
        close: async () => {}
      })
    })
  })
  sessions = new InterpretationSessionService()
  await sessions._doInit()
  microphone = new InterpretationMicrophoneService()
  await microphone._doInit()
  spoken = new SpokenTranslationService()
  await spoken._doInit()
  setPreference('feature.interpretation.spoken.enabled', true)
  setPreference('feature.interpretation.spoken.headphones', ['headset'])
})

afterEach(async () => {
  await spoken._doStop()
  await microphone._doStop()
  await sessions._doStop()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function play(request: SpokenReadingRequest | null) {
  playing = request ? { readingId: request.readingId, endsAt: Date.now() + voices.durationMs } : undefined
}

async function start(output: string) {
  microphone.attach(CAPTION_WINDOW)
  spoken.report(CAPTION_WINDOW, { type: 'output', deviceId: output })
  await sessions.start({ engineId: 'local', directions: [ZH_EN, EN_ZH] })
  await vi.advanceTimersByTimeAsync(0)
  await settleTasks()
  microphone.report(CAPTION_WINDOW, { captureId: capture!.captureId, event: { type: 'opened', device: 'Mic' } })
}

/** Time passes in a room with a microphone. Whoever speaks is louder than the voice from the loudspeakers. */
async function pass(ms: number, { said, loud }: { said?: typeof SCHOOL; loud: boolean }) {
  for (let passed = 0; passed < ms; passed += CHUNK_MS) {
    await vi.advanceTimersByTimeAsync(CHUNK_MS)
    if (playing) echoesUntil = Date.now() + ROOM_ECHO_MS
    const sounds = said ?? (loud && Date.now() < echoesUntil ? VOICE : undefined)
    const samples = new Float32Array(CAPTURE_CHUNK_FRAMES).fill(sounds?.value ?? 0)
    microphone.write(CAPTION_WINDOW, {
      captureId: capture!.captureId,
      startFrame,
      capturedAt: Date.now(),
      samples
    })
    startFrame += CAPTURE_CHUNK_FRAMES
    await settleTasks()
    recognise()
    await settleTasks()
    if (playing && Date.now() >= playing.endsAt) {
      const { readingId } = playing
      playing = undefined
      spoken.report(CAPTION_WINDOW, { type: 'ended', readingId })
      await settleTasks()
    }
  }
}

/** Writes down whatever reaches the engine, the voice as well. */
function recognise() {
  const { value } = stream!.audio.at(-1)!
  if (value === recognised) return
  recognised = value
  stream!.endStretch()
  const heard = [SCHOOL, LATE, VOICE].find((sound) => sound.value === value)
  if (heard) stream!.hear(heard.text)
}

const captions = () => sessions.getSnapshot().segments.map(({ source }) => source.settled)
const read = () => voices.requests.map(({ input }) => (input.kind === 'text' ? input.text : ''))

it('reads what people say through loudspeakers, in order, and never interprets its own voice', async () => {
  await start('speakers')
  await pass(1_000, { said: SCHOOL, loud: true })
  await pass(5_000, { loud: true })
  await pass(1_000, { said: LATE, loud: true })
  await pass(10_000, { loud: true })

  expect(captions()).toEqual([SCHOOL.text, LATE.text])
  expect(read()).toEqual([translated(SCHOOL.text), translated(LATE.text)])
  // The microphone did listen again after each reading.
  expect(stream!.audio).toHaveLength(startFrame / CAPTURE_CHUNK_FRAMES)
})

it('hears what people say during a reading through headphones, and reads it next', async () => {
  await start('headset')
  await pass(1_000, { said: SCHOOL, loud: false })
  await pass(500, { loud: false })
  expect(playing).toBeDefined()
  await pass(1_000, { said: LATE, loud: false })
  await pass(10_000, { loud: false })

  expect(captions()).toEqual([SCHOOL.text, LATE.text])
  expect(read()).toEqual([translated(SCHOOL.text), translated(LATE.text)])
})
