import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { systemPreferences } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { startSpeech } from '@main/ai/voice/execution'
import { listLocalVoices, resolveSpeechConfiguration } from '@main/ai/voice/localAdapters'
import { VoiceRuntimeError } from '@main/ai/voice/VoiceRuntimeError'
import { BaseService } from '@main/core/lifecycle'
import type { InterpretationSessionEvent } from '@shared/ai/interpretation'
import { CAPTURE_CHUNK_FRAMES } from '@shared/ipc/schemas/interpretation'

import { EN_ZH, installRuntime, ManualEngine, segment, ZH_EN } from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'
import { InterpretationMicrophoneService } from '../../microphone/InterpretationMicrophoneService'
import type { ListeningSource } from '../../microphone/ownVoice'
import { ownVoiceRule } from '../ownVoiceRule'
import { SpokenTranslationService } from '../SpokenTranslationService'
import { CAPTION_WINDOW, FakeVoices, installWindows } from './spokenHarness'

vi.mock('@main/ai/voice/execution', () => ({ startSpeech: vi.fn() }))
vi.mock('@main/ai/voice/localAdapters', () => ({ listLocalVoices: vi.fn(), resolveSpeechConfiguration: vi.fn() }))

const setPreference = MockMainPreferenceServiceUtils.simulateExternalPreferenceChange
const CHUNK_MS = CAPTURE_CHUNK_FRAMES / 16
/** What the microphone picks up all the time. Any of it in the engine means that the microphone was open. */
const ROOM = 0.25

const MICROPHONE: ListeningSource = { kind: 'microphone' }
const systemSound = (ownSoundLeftOut: boolean): ListeningSource => ({ kind: 'system-sound', ownSoundLeftOut })

describe('ownVoiceRule', () => {
  it.each([
    ['a microphone and loudspeakers', [MICROPHONE], false, 'silence-microphone'],
    ['a microphone and headphones', [MICROPHONE], true, 'keep-listening'],
    ['system sound without the voice', [systemSound(true)], false, 'keep-listening'],
    ['system sound with the voice', [systemSound(false)], false, 'do-not-read'],
    ['system sound with the voice, and headphones', [systemSound(false)], true, 'do-not-read'],
    ['both, without the voice, and loudspeakers', [MICROPHONE, systemSound(true)], false, 'silence-microphone'],
    ['both, with the voice, and headphones', [MICROPHONE, systemSound(false)], true, 'do-not-read'],
    ['an engine that hears nothing', [], false, 'keep-listening']
  ] as const)('with %s', (_name, sources, headphones, rule) => {
    expect(ownVoiceRule(sources, headphones)).toBe(rule)
  })
})

describe('the own voice', () => {
  let sessions: InterpretationSessionService
  let microphone: InterpretationMicrophoneService
  let spoken: SpokenTranslationService
  let engine: ManualEngine
  let voices: FakeVoices
  let windows: ReturnType<typeof installWindows>
  let dictation: boolean
  let speaking: boolean
  let room: number
  let captureId: string
  let sessionId: string
  let startFrame: number
  let events: InterpretationSessionEvent[]

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue('granted')
    voices = new FakeVoices()
    vi.mocked(startSpeech).mockImplementation(voices.start)
    vi.mocked(listLocalVoices).mockImplementation(voices.list)
    vi.mocked(resolveSpeechConfiguration).mockImplementation(voices.resolve as typeof resolveSpeechConfiguration)
    windows = installWindows()
    dictation = speaking = false
    startFrame = 0
    room = ROOM
    events = []
    installRuntime({
      InterpretationSessionService: () => sessions,
      InterpretationMicrophoneService: () => microphone,
      VoiceSessionService: () => ({
        reserveAudio: async () => {
          if (dictation) throw new VoiceRuntimeError('busy')
          return { dispose: () => {} }
        },
        grantReservedMicrophone: () => ({ dispose: () => {} })
      }),
      ...windows.services
    })
    sessions = new InterpretationSessionService()
    await sessions._doInit()
    microphone = new InterpretationMicrophoneService()
    await microphone._doInit()
    spoken = new SpokenTranslationService()
    await spoken._doInit()
    sessions.onSessionEvent((event) => events.push(event))
    engine = new ManualEngine('engine')
    sessions.registerEngine(engine)
    setPreference('feature.interpretation.microphone.auto_gain', false)
    setPreference('feature.interpretation.spoken.enabled', true)
    microphone.connectSpeechDetector({
      get reading() {
        return { speaking }
      },
      push: () => {}
    })
    spoken.report(CAPTION_WINDOW, { type: 'output', deviceId: 'speakers' })
    microphone.attach(CAPTION_WINDOW)
  })

  afterEach(async () => {
    await spoken._doStop()
    await microphone._doStop()
    await sessions._doStop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function start() {
    const state = await sessions.start({ engineId: 'engine', directions: [EN_ZH, ZH_EN] })
    if (state.phase === 'idle') throw new Error('Expected an active session')
    sessionId = state.sessionId
    await vi.advanceTimersByTimeAsync(0)
    captureId = microphone.attach(CAPTION_WINDOW)!.captureId
    microphone.report(CAPTION_WINDOW, { captureId, event: { type: 'opened', device: 'Mic' } })
  }

  const deliver = () => {
    const samples = new Float32Array(CAPTURE_CHUNK_FRAMES).fill(room)
    microphone.write(CAPTION_WINDOW, { captureId, startFrame, samples })
    startFrame += CAPTURE_CHUNK_FRAMES
  }

  /** Time in which the microphone delivers. */
  async function listen(ms: number, { speech = false } = {}) {
    speaking = speech
    for (let passed = 0; passed < ms; passed += CHUNK_MS) {
      await vi.advanceTimersByTimeAsync(CHUNK_MS)
      deliver()
      await vi.advanceTimersByTimeAsync(0)
    }
  }

  async function say(text: string, startMs = 0) {
    const final = { final: true, startMs, translation: [text] as [string] }
    engine.emit({ type: 'segment', segment: segment(text, 1, [`original ${text}`], final) })
    await vi.advanceTimersByTimeAsync(0)
  }

  const made = () => voices.requests.map(({ input }) => (input.kind === 'text' ? input.text : ''))
  const playing = () => windows.sent.at(-1)
  async function finishReading() {
    spoken.report(CAPTION_WINDOW, { type: 'ended', readingId: playing()!.readingId })
    await vi.advanceTimersByTimeAsync(0)
  }

  /** The stretches of session time in which the engine got sound, in milliseconds. */
  function heardByEngine() {
    const chunks = engine.run.write.mock.calls.map(([chunk]) => chunk)
    const spans: [number, number][] = []
    for (const { startFrame, samples } of chunks) {
      for (const [index, sample] of samples.entries()) {
        if (sample === 0) continue
        const ms = Math.floor((startFrame + index) / 16)
        const last = spans.at(-1)
        if (last && ms <= last[1]) last[1] = ms + 1
        else spans.push([ms, ms + 1])
      }
    }
    return spans
  }

  it('never reaches the engine through loudspeakers, which gets continuous silence instead', async () => {
    await start()
    await listen(2_000)
    await say('one')
    await listen(2_000)
    await finishReading()
    await listen(1_500)

    const { fromMs, toMs, microphoneSilent } = spoken.getState().reading!
    expect([fromMs, toMs, microphoneSilent]).toEqual([2_000, 4_500, true])
    expect(heardByEngine()).toEqual([
      [0, 2_000],
      [4_500, 5_500]
    ])
    expect(engine.run.write).toHaveBeenCalledTimes(55)
    expect(sessions.getSnapshot().gaps).toEqual([])
  })

  it('keeps the microphone open with headphones', async () => {
    setPreference('feature.interpretation.spoken.headphones', ['speakers'])
    await start()
    await listen(500)
    await say('one')
    expect(playing()).toBeTruthy()
    await listen(1_000)
    expect(heardByEngine()).toEqual([[0, 1_500]])
    expect(spoken.getState().reading?.microphoneSilent).toBe(false)
  })

  it('is taken out of sound that the window delivers long after it was captured', async () => {
    await start()
    await listen(2_000)
    await say('one')
    // The window is busy and holds everything back until the reading is over.
    await vi.advanceTimersByTimeAsync(1_500)
    await finishReading()
    await vi.advanceTimersByTimeAsync(900)
    for (let chunk = 0; chunk < 24; chunk++) deliver()
    expect(heardByEngine()).toEqual([
      [0, 2_000],
      [4_000, 4_400]
    ])
  })

  it('waits until nobody has spoken for a second, and then reads what fits by then', async () => {
    await start()
    await listen(1_000, { speech: true })
    await say('old')
    await listen(7_000, { speech: true })
    await say('newest', 4_000)
    await listen(1_500, { speech: true })
    await listen(900)
    expect(windows.sent).toHaveLength(0)
    await listen(100)
    expect(windows.sent).toHaveLength(1)
    expect(made().at(-1)).toBe('newest')
    expect(spoken.getState().reading).toMatchObject({ segmentId: 'newest' })
  })

  it('says that it waits once nobody has paused for about four seconds, until it reads', async () => {
    await start()
    await listen(1_000, { speech: true })
    await say('old')
    await listen(3_500, { speech: true })
    expect(spoken.getState().waitingForPause).toBeUndefined()
    await listen(1_000, { speech: true })
    expect(spoken.getState().waitingForPause).toBe(true)
    await listen(5_000, { speech: true })
    await say('newest', 9_000)
    // Someone goes on while the newest sentence takes the place of the old one.
    voices.preparationMs = 500
    await listen(1_000)
    await listen(1_000, { speech: true })
    expect(spoken.getState().waitingForPause).toBe(true)
    await listen(2_000)
    expect(spoken.getState()).toEqual({ reading: expect.objectContaining({ segmentId: 'newest' }) })
    expect(windows.states.filter(({ waitingForPause }) => waitingForPause)).toHaveLength(1)
    await finishReading()
    await listen(5_000, { speech: true })
    expect(spoken.getState().waitingForPause).toBeUndefined()
    await say('next', 20_000)
    await listen(5_000, { speech: true })
    expect(spoken.getState().waitingForPause).toBe(true)
  })

  it('does not say that it waits while it reads to people who talk', async () => {
    voices.durationMs = 8_000
    await start()
    await listen(1_000, { speech: true })
    await say('one')
    await listen(1_000)
    expect(playing()).toBeTruthy()
    await listen(6_000, { speech: true })
    expect(spoken.getState().waitingForPause).toBeUndefined()
  })

  it.each([
    ['reading is turned off', () => setPreference('feature.interpretation.spoken.enabled', false)],
    [
      'the output is marked as headphones',
      () => setPreference('feature.interpretation.spoken.headphones', ['speakers'])
    ],
    ['the session is paused', () => sessions.pause(sessionId)]
  ])('no longer says that it waits when %s', async (_case, change) => {
    await start()
    await say('one')
    await listen(5_000, { speech: true })
    expect(spoken.getState().waitingForPause).toBe(true)
    change()
    await vi.advanceTimersByTimeAsync(0)
    expect(spoken.getState().waitingForPause).toBeUndefined()
  })

  it('listens for a second between two sentences, so that someone gets a word in', async () => {
    await start()
    await listen(2_000)
    await say('one')
    await say('two', 1_000)
    await listen(1_000)
    await finishReading()
    await listen(1_400)
    expect(spoken.getState().reading).toMatchObject({ segmentId: 'one' })
    await listen(100)
    expect(spoken.getState().reading).toMatchObject({ segmentId: 'two' })
  })

  it('also reads when speech cannot be told from noise', async () => {
    microphone.connectSpeechDetector({
      reading: { speaking: true },
      push: () => {
        throw new Error('broken')
      }
    })
    await start()
    await listen(1_000)
    await say('one')
    await listen(200)
    expect(playing()).toBeTruthy()
  })

  it('gives the microphone back when the window never answers', async () => {
    await start()
    await listen(1_000)
    await say('one')
    await listen(6_500)
    expect(spoken.getState().problem).toEqual({ reason: 'not-played' })
    expect(heardByEngine().at(-1)).toEqual([6_500, 7_500])
  })

  it('stops a sentence when its output is no longer marked as headphones', async () => {
    setPreference('feature.interpretation.spoken.headphones', ['speakers'])
    await start()
    await listen(500)
    await say('one')
    setPreference('feature.interpretation.spoken.headphones', [])
    expect(playing()).toBeNull()
  })

  it('does not raise the hum of a quiet room after a reading', async () => {
    setPreference('feature.interpretation.microphone.auto_gain', true)
    room = 0.001
    await start()
    await listen(3_000)
    // Begins and ends in the middle of a chunk.
    await vi.advanceTimersByTimeAsync(50)
    await say('one')
    await listen(2_000)
    await finishReading()
    await listen(3_000)
    const [chunk] = engine.run.write.mock.lastCall!
    expect(Math.max(...chunk.samples)).toBeLessThan(0.002)
  })

  it('does not make the window say that the microphone is dead', async () => {
    await start()
    await listen(2_000)
    await say('one')
    await listen(3_000)
    const reported = events.flatMap((event) => (event.type === 'listening' ? [event.listening] : []))
    expect(reported).toEqual(['noise'])
  })

  describe('with system sound', () => {
    beforeEach(() => vi.spyOn(microphone, 'getSources').mockReturnValue([systemSound(false)]))

    it('is not read at all if it would be captured, and the reason lasts as long as the session', async () => {
      await start()
      await listen(2_000)
      await say('one')
      await listen(2_000)
      expect(made()).toEqual([])
      expect(heardByEngine()).toEqual([[0, 4_000]])
      expect(spoken.getState().problem).toEqual({ reason: 'hears-own-sound' })
      sessions.pause(sessionId)
      expect(spoken.getState().problem).toEqual({ reason: 'hears-own-sound' })
      await sessions.stop(sessionId)
      expect(spoken.getState().problem).toBeUndefined()
    })

    it('gives no reason while reading is off', async () => {
      setPreference('feature.interpretation.spoken.enabled', false)
      await start()
      expect(spoken.getState().problem).toBeUndefined()
      setPreference('feature.interpretation.spoken.enabled', true)
      expect(spoken.getState().problem).toEqual({ reason: 'hears-own-sound' })
    })
  })

  describe('with the microphone and system sound without the voice', () => {
    let leftOut: boolean
    beforeEach(() => {
      leftOut = true
      vi.spyOn(microphone, 'getSources').mockImplementation(() => [MICROPHONE, systemSound(leftOut)])
    })

    /** A call in which nobody pauses. Detection hears it in the mix, so it never reports silence. */
    async function keepCalling(ms: number) {
      for (let passed = 0; passed < ms; passed += 500) {
        await listen(500, { speech: true })
        const reading = spoken.getState().reading
        const { elapsedMs } = sessions.getClock(sessionId)!
        if (reading && reading.toMs === undefined && elapsedMs - reading.fromMs >= voices.durationMs) {
          await finishReading()
        }
      }
    }
    const read = () => {
      const segments = windows.states.flatMap(({ reading }) => (reading ? [reading.segmentId] : []))
      return [...new Set(segments)]
    }

    it('reads every sentence of a call that never pauses, as long as the voice keeps up', async () => {
      await start()
      await keepCalling(2_000)
      for (let sentence = 1; sentence <= 5; sentence++) {
        await say(`${sentence}`, sentence * 6_000)
        await keepCalling(6_000)
      }
      await keepCalling(4_000)
      expect(read()).toEqual(['1', '2', '3', '4', '5'])
      expect(windows.states.filter(({ waitingForPause }) => waitingForPause)).toEqual([])
    })

    it('hears the room for three seconds between two sentences of such a call', async () => {
      await start()
      await keepCalling(2_000)
      await say('one', 1_000)
      await say('two', 1_500)
      await keepCalling(20_000)
      expect(read()).toEqual(['one', 'two'])
      const [, between] = heardByEngine()
      expect(between[1] - between[0]).toBeGreaterThanOrEqual(3_000)
      expect(between[1] - between[0]).toBeLessThanOrEqual(3_000 + 2 * CHUNK_MS)
    })

    it('goes on after a second between two sentences when nobody speaks', async () => {
      await start()
      await keepCalling(2_000)
      await say('one', 1_000)
      await say('two', 1_500)
      await keepCalling(6_000)
      await finishReading()
      await listen(1_400)
      expect(read()).toEqual(['one'])
      await listen(200)
      expect(read()).toEqual(['one', 'two'])
    })

    it('tells the windows that it hears both, until the session ends', async () => {
      await start()
      expect(spoken.getState().hearsRoomAndCall).toBe(true)
      await say('one')
      await listen(1_500)
      expect(spoken.getState()).toMatchObject({ reading: { segmentId: 'one' }, hearsRoomAndCall: true })
      await sessions.stop(sessionId)
      expect(windows.states.at(-1)).not.toHaveProperty('hearsRoomAndCall')
    })

    it('goes on with the newest sentence of such a call when the oldest waits for more than eight seconds', async () => {
      voices.durationMs = 10_000
      await start()
      await keepCalling(2_000)
      await say('long', 1_000)
      await keepCalling(5_000)
      expect(read()).toEqual(['long'])
      voices.durationMs = 2_000
      for (const [index, text] of ['old', 'older', 'newest'].entries()) {
        await say(text, 2_000 + index)
        await listen(3_500, { speech: true })
      }
      await finishReading()
      await keepCalling(5_000)
      expect(read()).toEqual(['long', 'newest'])
    })

    it('still waits for a pause at first, so that people in the room can finish', async () => {
      await start()
      await listen(1_000, { speech: true })
      await say('one')
      await listen(1_000, { speech: true })
      expect(windows.sent).toHaveLength(0)
      await listen(1_000)
      expect(windows.sent).toHaveLength(1)
    })

    it('stops when system sound turns out to contain the voice, and the reason goes when it does not', async () => {
      setPreference('feature.interpretation.spoken.headphones', ['speakers'])
      leftOut = false
      await start()
      expect(spoken.getState().problem).toEqual({ reason: 'hears-own-sound' })
      leftOut = true
      await listen(1_000)
      expect(spoken.getState().problem).toBeUndefined()
      await say('one')
      expect(playing()).toBeTruthy()
      await finishReading()
      await listen(2_000)
      await say('two', 1_000)
      expect(playing()).toBeTruthy()
      leftOut = false
      await listen(1_000)
      expect(playing()).toBeNull()
      expect(spoken.getState().problem).toEqual({ reason: 'hears-own-sound' })
    })
  })

  describe('a sample', () => {
    const sample = () => spoken.sample({ language: 'zh', text: 'sample' })

    it('uses the chosen voice and speed', async () => {
      setPreference('feature.interpretation.spoken.speed', 1.5)
      expect(await sample()).toHaveProperty('audio')
      expect(voices.requests[0].options).toMatchObject({ voice: 'system-zh', speed: 1.5 })
    })

    it('is refused while a session listens, and allowed while it is paused', async () => {
      await start()
      await expect(sample()).rejects.toMatchObject({ reason: 'busy' })
      sessions.pause(sessionId)
      expect(await sample()).toHaveProperty('audio')
    })

    it('is refused during a dictation, and when a session starts while it is being made', async () => {
      dictation = true
      await expect(sample()).rejects.toMatchObject({ reason: 'busy' })
      dictation = false
      voices.preparationMs = 1_000
      const refused = expect(sample()).rejects.toMatchObject({ reason: 'busy' })
      await vi.advanceTimersByTimeAsync(500)
      await start()
      await vi.advanceTimersByTimeAsync(500)
      await refused
    })

    it('says which language has no voice', async () => {
      voices.installed['local-voice::apple-system-tts'] = []
      expect(await sample()).toEqual({ problem: { reason: 'voice-unavailable', language: 'zh' } })
    })
  })
})
