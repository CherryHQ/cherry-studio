import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { systemPreferences } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { startSpeech } from '@main/ai/voice/execution'
import { listLocalVoices, resolveSpeechConfiguration } from '@main/ai/voice/localAdapters'
import { BaseService } from '@main/core/lifecycle'
import type {
  InterpretationCaptureRequest,
  InterpretationSessionEvent,
  InterpretationSoundSource,
  SpokenReadingRequest
} from '@shared/ai/interpretation'
import { CAPTURE_CHUNK_FRAMES } from '@shared/ipc/schemas/interpretation'

import { EN_ZH, installRuntime, ManualEngine, segment, ZH_EN } from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'
import { InterpretationMicrophoneService } from '../../microphone/InterpretationMicrophoneService'
import { SpokenTranslationService } from '../SpokenTranslationService'
import { CAPTION_WINDOW, FakeVoices, installWindows } from './spokenHarness'

vi.mock('@main/ai/voice/execution', () => ({ startSpeech: vi.fn() }))
vi.mock('@main/ai/voice/localAdapters', () => ({ listLocalVoices: vi.fn(), resolveSpeechConfiguration: vi.fn() }))

const CHUNK_MS = CAPTURE_CHUNK_FRAMES / 16
const ROOM_ECHO_MS = 300
/** What reaches a source, told apart by the value of its samples. */
const CALL = 0.25
const VOICE = 0.5
/** The soft limit of the mix. */
const mixed = (value: number) => Math.fround(Math.tanh(value * 0.9) / 0.9)

let sessions: InterpretationSessionService
let microphone: InterpretationMicrophoneService
let spoken: SpokenTranslationService
let engine: ManualEngine
let voices: FakeVoices
let requests: readonly InterpretationCaptureRequest[]
let listening: string[]
let check: string | undefined
let sent: Record<InterpretationSoundSource, number>
let playing: { readingId: string; endsAt: number } | undefined
let echoesUntil: number
let speaking: boolean
/** The hum that only the microphone hears. */
let hum: number

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
  vi.stubGlobal(
    'process',
    Object.defineProperties(Object.create(process), {
      platform: { value: 'darwin' },
      getSystemVersion: { value: () => '15.0' }
    })
  )
  BaseService.resetInstances()
  MockMainPreferenceServiceUtils.resetMocks()
  for (const [key, value] of [
    ['feature.interpretation.microphone.auto_gain', false],
    ['feature.interpretation.audio_source', 'both'],
    ['feature.interpretation.spoken.enabled', true]
  ] as const)
    MockMainPreferenceServiceUtils.setPreferenceValue(key, value)
  vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue('granted')
  voices = new FakeVoices()
  voices.durationMs = 3_000
  vi.mocked(startSpeech).mockImplementation(voices.start)
  vi.mocked(listLocalVoices).mockImplementation(voices.list)
  vi.mocked(resolveSpeechConfiguration).mockImplementation(voices.resolve as typeof resolveSpeechConfiguration)
  requests = []
  listening = []
  check = playing = undefined
  sent = { microphone: 0, system: 0 }
  echoesUntil = 0
  speaking = false
  hum = 0
  const grant = () => ({ dispose: () => {} })
  installRuntime({
    InterpretationSessionService: () => sessions,
    InterpretationMicrophoneService: () => microphone,
    VoiceSessionService: () => ({
      reserveAudio: async () => grant(),
      grantReservedMicrophone: grant,
      grantReservedSystemSound: grant
    }),
    WindowManager: installWindows().services.WindowManager,
    IpcApiService: () => ({
      send: (_id: string, name: string, payload: unknown) => {
        if (name === 'ai.interpretation.capture.requested') requests = payload as InterpretationCaptureRequest[]
        if (name === 'ai.interpretation.system_sound.check_requested') check = (payload as { checkId: string }).checkId
        if (name !== 'ai.interpretation.spoken.requested') return
        const request = payload as SpokenReadingRequest | null
        playing = request ? { readingId: request.readingId, endsAt: Date.now() + voices.durationMs } : undefined
      },
      broadcastToType: vi.fn(),
      broadcast: (name: string, event: InterpretationSessionEvent) => {
        if (name === 'ai.interpretation.session_event' && event.type === 'listening') listening.push(event.listening)
      }
    })
  })
  sessions = new InterpretationSessionService()
  await sessions._doInit()
  microphone = new InterpretationMicrophoneService()
  await microphone._doInit()
  spoken = new SpokenTranslationService()
  await spoken._doInit()
  engine = new ManualEngine('engine')
  sessions.registerEngine(engine)
  microphone.connectSpeechDetector({
    push: ({ samples }) => (speaking = samples.some((sample) => sample >= 0.1)),
    get reading() {
      return { speaking }
    }
  })
})

afterEach(async () => {
  await spoken._doStop()
  await microphone._doStop()
  await sessions._doStop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function start(ownSoundExcluded: boolean) {
  microphone.attach(CAPTION_WINDOW)
  spoken.report(CAPTION_WINDOW, { type: 'output', deviceId: 'speakers' })
  await sessions.start({ engineId: 'engine', directions: [EN_ZH, ZH_EN] })
  await vi.advanceTimersByTimeAsync(0)
  microphone.finishSystemSoundCheck(CAPTION_WINDOW, { checkId: check!, allowed: true, ownSoundExcluded })
  await vi.advanceTimersByTimeAsync(0)
  for (const { captureId, source } of requests)
    microphone.report(CAPTION_WINDOW, {
      captureId,
      event: { type: 'opened', device: source, ...(source === 'system' && { ownSoundExcluded }) }
    })
}

/** The loudspeakers play the call and the voice, and the microphone hears both. System sound has the call only. */
async function pass(ms: number, call: number) {
  for (let passed = 0; passed < ms; passed += CHUNK_MS) {
    await vi.advanceTimersByTimeAsync(CHUNK_MS)
    if (playing) echoesUntil = Date.now() + ROOM_ECHO_MS
    for (const { captureId, source } of requests) {
      const value = source === 'system' ? call : call + hum + (Date.now() < echoesUntil ? VOICE : 0)
      microphone.write(CAPTION_WINDOW, {
        captureId,
        startFrame: sent[source],
        capturedAt: Date.now(),
        samples: new Float32Array(CAPTURE_CHUNK_FRAMES).fill(value)
      })
      sent[source] += CAPTURE_CHUNK_FRAMES
    }
    await vi.advanceTimersByTimeAsync(0)
    if (playing && Date.now() >= playing.endsAt) {
      const { readingId } = playing
      playing = undefined
      spoken.report(CAPTION_WINDOW, { type: 'ended', readingId })
      await vi.advanceTimersByTimeAsync(0)
    }
  }
}

async function finish(text: string, startMs: number) {
  const final = { final: true, startMs, translation: [text] as [string] }
  engine.emit({ type: 'segment', segment: segment(text, 1, [`original ${text}`], final) })
  await vi.advanceTimersByTimeAsync(0)
}

/** Each sentence once, even if its sound was made again for another speed. */
const read = () => [...new Set(voices.requests.map(({ input }) => (input.kind === 'text' ? input.text : '')))]
const engineHeard = () => new Set(engine.run.write.mock.calls.flatMap(([{ samples }]) => [...new Set(samples)]))

it('reads a call aloud that never pauses, loses none of it, and never hears the voice', async () => {
  await start(true)
  await pass(4_000, CALL)
  for (let sentence = 1; sentence <= 8; sentence++) {
    await finish(`${sentence}`, sentence * 4_000)
    await pass(4_000, CALL)
  }
  await pass(8_000, CALL)
  expect(read()).toEqual(['1', '2', '3', '4', '5', '6', '7', '8'])
  // The call alone during a reading, otherwise the call from both sources, and never anything louder.
  expect(Math.min(...engineHeard())).toBe(mixed(CALL))
  expect(Math.max(...engineHeard())).toBe(mixed(2 * CALL))
  expect(sessions.getSnapshot().gaps).toEqual([])
})

it('goes on with the newest sentence after eight seconds, although the call never pauses', async () => {
  voices.durationMs = 9_000
  await start(true)
  await pass(4_000, CALL)
  await finish('long', 1_000)
  await pass(4_500, CALL)
  expect(playing).toBeDefined()
  for (const [index, text] of ['old', 'older', 'newest'].entries()) {
    await finish(text, 2_000 + index)
    await pass(3_000, CALL)
  }
  await pass(8_000, CALL)
  expect(read()).toEqual(['long', 'newest'])
})

it('reads nothing while the computer may give the voice back, and captions go on', async () => {
  await start(false)
  await pass(4_000, CALL)
  await finish('one', 1_000)
  await pass(10_000, CALL)
  expect(voices.requests).toEqual([])
  expect(spoken.getState().problem).toEqual({ reason: 'hears-own-sound' })
  expect(sessions.getSnapshot().segments).toHaveLength(1)
})

it('does not call the microphone dead while it is silent for the voice', async () => {
  hum = 0.01
  await start(true)
  // Nobody speaks, and the computer is silent down to the last bit.
  await pass(1_000, 0)
  await finish('one', 1_000)
  expect(playing).toBeDefined()
  await pass(5_000, 0)
  expect(playing).toBeUndefined()
  expect(new Set(listening)).toEqual(new Set(['noise', 'silence']))
})
