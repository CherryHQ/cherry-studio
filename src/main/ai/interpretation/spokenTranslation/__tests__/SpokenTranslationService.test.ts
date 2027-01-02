import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { TranslationSession } from '@main/ai/localModel'
import { startSpeech } from '@main/ai/voice/execution'
import { listLocalVoices, resolveSpeechConfiguration } from '@main/ai/voice/localAdapters'
import { VoiceRuntimeError } from '@main/ai/voice/VoiceRuntimeError'
import { BaseService } from '@main/core/lifecycle'
import type { CaptionSegment } from '@shared/ai/interpretation'
import { APPLE_TTS_MODEL_ID, KOKORO_TTS_MODEL_ID } from '@shared/ai/localVoice'

import { EN_ZH, installRuntime, ManualEngine, switchPlugin, ZH_EN } from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'
import { FakeStream } from '../../localEngine/__tests__/localEngineHarness'
import { LocalEngineRun } from '../../localEngine/LocalEngineRun'
import { InterpretationMicrophoneService } from '../../microphone/InterpretationMicrophoneService'
import { SpokenTranslationService } from '../SpokenTranslationService'
import { CAPTION_WINDOW, FakeVoices, installWindows } from './spokenHarness'

vi.mock('@main/ai/voice/execution', () => ({ startSpeech: vi.fn() }))
vi.mock('@main/ai/voice/localAdapters', () => ({ listLocalVoices: vi.fn(), resolveSpeechConfiguration: vi.fn() }))

const setPreference = MockMainPreferenceServiceUtils.simulateExternalPreferenceChange

describe('SpokenTranslationService', () => {
  let sessions: InterpretationSessionService
  let microphone: InterpretationMicrophoneService
  let spoken: SpokenTranslationService
  let engine: ManualEngine
  let voices: FakeVoices
  let windows: ReturnType<typeof installWindows>
  let sessionId: string

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    voices = new FakeVoices()
    vi.mocked(startSpeech).mockImplementation(voices.start)
    vi.mocked(listLocalVoices).mockImplementation(voices.list)
    vi.mocked(resolveSpeechConfiguration).mockImplementation(voices.resolve as typeof resolveSpeechConfiguration)
    windows = installWindows()
    installRuntime({
      InterpretationSessionService: () => sessions,
      InterpretationMicrophoneService: () => microphone,
      VoiceSessionService: () => ({
        reserveAudio: async () => ({ dispose: () => {} }),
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
    engine = new ManualEngine('engine')
    sessions.registerEngine(engine)
    setPreference('feature.interpretation.spoken.enabled', true)
    // Nothing has to wait for a pause then. The microphone has tests of its own.
    setPreference('feature.interpretation.spoken.headphones', ['headset', 'earbuds'])
    spoken.report(CAPTION_WINDOW, { type: 'output', deviceId: 'headset' })
    sessionId = await start()
  })

  afterEach(async () => {
    await spoken._doStop()
    await microphone._doStop()
    await sessions._doStop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function start(engineId = 'engine') {
    const state = await sessions.start({ engineId, directions: [EN_ZH, ZH_EN] })
    if (state.phase === 'idle') throw new Error('Expected an active session')
    await pass(0)
    return state.sessionId
  }

  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

  type Said = { revision?: number; startMs?: number; from?: string; to?: string; final?: boolean }
  /** One caption whose translation reads `text`. */
  async function say(text: string, { revision = 1, startMs = 0, from = 'en', to = 'zh', final = true }: Said = {}) {
    const id = text.split(' ')[0]
    const segment: CaptionSegment = {
      id,
      revision,
      final,
      startMs,
      source: { lang: from, settled: `original ${id}`, tentative: '' },
      translation: { lang: to, settled: text, tentative: '' }
    }
    engine.emit({ type: 'segment', segment })
    await pass(0)
  }

  /** The texts that were turned into sound. */
  const made = () => voices.requests.map(({ input }) => (input.kind === 'text' ? input.text : ''))
  const playing = () => windows.sent.at(-1)
  const reading = () => spoken.getState().reading
  async function finishReading() {
    spoken.report(CAPTION_WINDOW, { type: 'ended', readingId: playing()!.readingId })
    await pass(0)
  }

  describe('what is read', () => {
    it('reads finished translations one after another, and never two at a time', async () => {
      await say('one', { startMs: 0 })
      await say('two', { startMs: 1_000 })
      await say('three', { startMs: 2_000 })
      expect(windows.sent).toHaveLength(1)
      await finishReading()
      await finishReading()
      await finishReading()
      expect(made()).toEqual(['one', 'two', 'three'])
      expect(windows.sent).toHaveLength(3)
    })

    it('reads a sentence once it is finished, and not again after a correction', async () => {
      await say('one is', { revision: 1, final: false })
      expect(made()).toEqual([])
      await say('one is done', { revision: 2 })
      await finishReading()
      await say('one is corrected', { revision: 3 })
      expect(made()).toEqual(['one is done'])
    })

    it('leaves out empty translations, speech that was not translated, and a language set to unread', async () => {
      setPreference('feature.interpretation.spoken.voices', { en: null })
      await say('  ')
      await say('same', { from: 'zh', to: 'zh' })
      await say('unread', { from: 'zh', to: 'en' })
      await say('read', { from: 'en', to: 'zh' })
      expect(made()).toEqual(['read'])
    })

    it('reads nothing while it is off, and only what follows once it is on', async () => {
      setPreference('feature.interpretation.spoken.enabled', false)
      await say('before')
      setPreference('feature.interpretation.spoken.enabled', true)
      await say('before corrected', { revision: 2 })
      await say('after')
      expect(made()).toEqual(['after'])
    })

    it('still reads what was translated before the engine lost its connection', async () => {
      await say('one')
      await say('two', { startMs: 1_000 })
      engine.emit({ type: 'connection', connected: false })
      await finishReading()
      expect(made()).toEqual(['one', 'two'])
    })
  })

  describe('falling behind', () => {
    it('reads faster the longer a sentence waited, on top of the chosen speed and up to twice as fast', async () => {
      const speeds = () => voices.requests.map(({ options }) => options.speed)
      await say('one')
      await say('two', { startMs: 1_000 })
      await pass(2_000)
      await finishReading()
      expect(speeds()).toEqual([1, 1.125])

      setPreference('feature.interpretation.spoken.speed', 1.9)
      await say('three', { startMs: 2_000 })
      await pass(4_000)
      await finishReading()
      expect(speeds().at(-1)).toBe(2)
    })

    it('never cuts a sentence short, and goes on with the newest one after eight seconds', async () => {
      voices.durationMs = 20_000
      await say('long')
      await say('old', { startMs: 1_000 })
      await pass(5_000)
      await say('newest', { startMs: 2_000 })
      await pass(4_000)
      expect(windows.sent).toHaveLength(1)
      await finishReading()
      await finishReading()
      expect(made()).toEqual(['long', 'newest'])
    })

    it('skips to the newest sentence if synthesis takes the oldest past eight seconds', async () => {
      voices.durationMs = 20_000
      await say('first')
      await say('old', { startMs: 1_000 })
      await pass(4_000)
      await say('newest', { startMs: 2_000 })
      await pass(2_600)
      voices.preparationMs = 1_800
      await finishReading()
      expect(made()).toEqual(['first', 'old'])

      await pass(1_800)
      expect(windows.sent).toHaveLength(1)
      expect(made()).toEqual(['first', 'old', 'newest'])
      await pass(1_800)
      expect(reading()?.segmentId).toBe('newest')
      expect(windows.sent).toHaveLength(2)
      expect(sessions.getSnapshot().segments.map(({ id }) => id)).toEqual(['first', 'old', 'newest'])
    })

    it('reads every sentence at the chosen speed when catching up is switched off', async () => {
      setPreference('feature.interpretation.spoken.catch_up', false)
      voices.durationMs = 20_000
      await say('one')
      await say('two', { startMs: 1_000 })
      await say('three', { startMs: 2_000 })
      await pass(12_000)
      await finishReading()
      await finishReading()
      expect(made()).toEqual(['one', 'two', 'three'])
      expect(voices.requests.map(({ options }) => options.speed)).toEqual([1, 1, 1])
    })
  })

  describe('silence', () => {
    const endings: [string, () => unknown][] = [
      ['pausing', () => sessions.pause(sessionId)],
      ['stopping', () => void sessions.stop(sessionId)],
      ['a failure', () => engine.emit({ type: 'failed', reason: 'engine_failed' })],
      ['a change of language', () => sessions.setDirections(sessionId, [EN_ZH])],
      ['turning reading off', () => setPreference('feature.interpretation.spoken.enabled', false)],
      ['turning the plugin off', () => switchPlugin(false)]
    ]

    it.each(endings)('comes at once with %s, and nothing that waited is read later', async (_name, end) => {
      await say('one')
      await say('two', { startMs: 1_000 })
      expect(playing()).not.toBeNull()
      await end()
      expect(playing()).toBeNull()
      expect(reading()?.toMs).toBeDefined()

      await pass(0)
      if (sessions.getSnapshot().state.phase === 'paused') sessions.resume(sessionId)
      setPreference('feature.interpretation.spoken.enabled', true)
      await say('new', { startMs: 2_000 })
      const goesOn = sessions.getSnapshot().state.phase === 'running'
      expect(made()).toEqual(goesOn ? ['one', 'new'] : ['one'])
    })

    it.each(endings)('also covers a sentence whose sound is still being made at %s', async (_name, end) => {
      voices.preparationMs = 1_000
      await say('one')
      await end()
      await pass(5_000)
      expect(windows.sent.filter(Boolean)).toEqual([])
    })

    it('ends the reading when the window closes', async () => {
      await say('one')
      windows.destroyCaptionWindow()
      expect(reading()?.toMs).toBeDefined()
      await say('two', { startMs: 1_000 })
      expect(made()).toEqual(['one'])
    })

    it('does not read what the engine finishes because of a pause, even after it goes on', async () => {
      sessions.pause(sessionId)
      await say('cut')
      sessions.resume(sessionId)
      await say('cut corrected', { revision: 2 })
      await say('next', { startMs: 1_000 })
      expect(made()).toEqual(['next'])
    })

    it('keeps a late local translation of a removed direction in the captions only', async () => {
      await sessions.stop(sessionId)
      const late = Promise.withResolvers<string>()
      const translate = vi
        .fn<TranslationSession['translate']>()
        .mockReturnValueOnce(late.promise)
        .mockResolvedValue('See you tomorrow.')
      let stream!: FakeStream
      sessions.registerEngine({
        id: 'test-local',
        getInfo: () => engine.getInfo(),
        async start(request) {
          const run = new LocalEngineRun(
            request,
            async (signal) => (stream = new FakeStream(signal)),
            Promise.resolve({ translate, close: async () => {} })
          )
          await run.start()
          return run
        }
      })
      sessionId = await start('test-local')

      async function hear(startFrame: number, text: string) {
        expect(sessions.writeAudio(sessionId, { startFrame, samples: new Float32Array(1_600) })).toBe(true)
        await pass(0)
        stream.hear(text)
        stream.endStretch()
        await pass(0)
      }

      await hear(0, 'The first sentence waits.')
      expect(translate).toHaveBeenCalledWith(expect.objectContaining({ from: 'en', to: 'zh' }))
      await sessions.setDirections(sessionId, [ZH_EN])
      await pass(0)
      expect(sessions.getSnapshot().state).toMatchObject({ phase: 'running', directions: [ZH_EN] })
      late.resolve('第一句在等待。')
      await pass(0)

      expect(sessions.getSnapshot().segments).toMatchObject([
        { final: true, translation: { settled: '第一句在等待。' } }
      ])
      expect(windows.sent).toHaveLength(0)
      await hear(1_600, '大家明天见。')
      expect(made()).toEqual(['See you tomorrow.'])
      expect(windows.sent).toHaveLength(1)
    })
  })

  describe('the span of a reading', () => {
    it('starts with the sound and ends half a second after it, in session time', async () => {
      await pass(3_000)
      await say('one')
      expect(reading()).toEqual({ sessionId, segmentId: 'one', fromMs: 3_000 })
      await pass(2_000)
      await finishReading()
      expect(reading()).toEqual({ sessionId, segmentId: 'one', fromMs: 3_000, toMs: 5_500 })
      expect(windows.states.at(-1)?.reading).toEqual(reading())
    })

    it('takes nothing from the time after a pause', async () => {
      await say('one')
      await pass(1_000)
      sessions.pause(sessionId)
      expect(reading()?.toMs).toBe(1_000)
    })
  })

  describe('the output', () => {
    it('stops the sentence that is being read when the device changes, and reads the next one there', async () => {
      await say('one')
      await say('two', { startMs: 1_000 })
      spoken.report(CAPTION_WINDOW, { type: 'output', deviceId: 'earbuds' })
      await pass(0)
      expect(windows.sent.map((request) => request !== null)).toEqual([true, false, true])
      expect(made()).toEqual(['one', 'two'])
    })

    it('goes on after the page was loaded again, and reads nothing twice', async () => {
      await say('one')
      await say('two', { startMs: 1_000 })
      // The new page knows nothing of the old one and starts with its device.
      spoken.report(CAPTION_WINDOW, { type: 'output', deviceId: 'headset' })
      await pass(0)
      await finishReading()
      await say('one corrected', { revision: 2 })
      expect(made()).toEqual(['one', 'two'])
      expect(reading()).toMatchObject({ segmentId: 'two' })
    })

    it('ends the reading when the page fails, and waits for one that plays again', async () => {
      await say('one')
      spoken.report(CAPTION_WINDOW, { type: 'closed' })
      expect(reading()?.toMs).toBeDefined()
      expect(spoken.getState().problem).toBeUndefined()
      await say('two', { startMs: 1_000 })
      spoken.report(CAPTION_WINDOW, { type: 'output', deviceId: 'headset' })
      await say('three', { startMs: 2_000 })
      expect(made()).toEqual(['one', 'three'])
    })

    it('reads nothing while the chosen device is missing, says so, and goes on once it is back', async () => {
      spoken.report(CAPTION_WINDOW, { type: 'output', deviceId: null })
      expect(spoken.getState().problem).toEqual({ reason: 'output-unavailable' })
      await say('missed')
      spoken.report(CAPTION_WINDOW, { type: 'output', deviceId: 'headset' })
      expect(spoken.getState().problem).toBeUndefined()
      await say('heard')
      expect(made()).toEqual(['heard'])
    })

    it('gives up three seconds after a window should have finished, until it is heard from again', async () => {
      await say('one')
      await pass(4_999)
      expect(reading()?.toMs).toBeUndefined()
      await pass(1)
      expect(reading()?.toMs).toBe(5_500)
      expect(spoken.getState().problem).toEqual({ reason: 'not-played' })
      await say('two', { startMs: 1_000 })
      expect(made()).toEqual(['one'])

      spoken.report(CAPTION_WINDOW, { type: 'output', deviceId: 'headset' })
      await say('three', { startMs: 2_000 })
      expect(made()).toEqual(['one', 'three'])
    })

    it('tries again in the next session after a window did not finish', async () => {
      await say('one')
      await pass(5_000)
      await sessions.stop(sessionId)
      sessionId = await start()
      expect(spoken.getState()).toEqual({})
      await say('two')
      expect(made()).toEqual(['one', 'two'])
    })

    it('listens to the caption window only, and only about the sentence that is being read', async () => {
      await say('one')
      const { readingId } = playing()!
      spoken.report('main-window', { type: 'ended', readingId })
      spoken.report('main-window', { type: 'output', deviceId: 'other' })
      expect(reading()?.toMs).toBeUndefined()
      await finishReading()
      await say('two', { startMs: 1_000 })
      spoken.report(CAPTION_WINDOW, { type: 'ended', readingId })
      expect(reading()).toMatchObject({ segmentId: 'two' })
      expect(reading()?.toMs).toBeUndefined()
    })
  })

  describe('voices', () => {
    const used = () => voices.requests.map(({ modelId, options }) => [modelId, options.voice, options.language])

    it("takes the system's voice for each language, and the chosen one from the next sentence on", async () => {
      await say('one', { to: 'zh' })
      await finishReading()
      await say('two', { from: 'zh', to: 'en' })
      await finishReading()
      setPreference('feature.interpretation.spoken.voices', {
        en: { modelId: KOKORO_TTS_MODEL_ID, voice: 'kokoro-zh' }
      })
      await say('three', { from: 'zh', to: 'en' })
      expect(used()).toEqual([
        [APPLE_TTS_MODEL_ID, 'system-zh', 'zh-CN'],
        [APPLE_TTS_MODEL_ID, 'system-en', 'en-US'],
        [KOKORO_TTS_MODEL_ID, 'kokoro-zh', 'en-US']
      ])
    })

    it('takes a voice that is chosen while the sentence is being prepared', async () => {
      voices.preparationMs = 1_000
      await say('one', { to: 'zh' })
      setPreference('feature.interpretation.spoken.voices', {
        zh: { modelId: KOKORO_TTS_MODEL_ID, voice: 'kokoro-zh' }
      })
      await pass(1_000)
      expect(used().at(-1)).toEqual([KOKORO_TTS_MODEL_ID, 'kokoro-zh', 'zh-CN'])
      expect(windows.sent.filter(Boolean)).toHaveLength(1)
    })

    it('names the language of a missing voice and takes no other one', async () => {
      setPreference('feature.interpretation.spoken.voices', { zh: { modelId: APPLE_TTS_MODEL_ID, voice: 'deleted' } })
      await say('one', { to: 'zh' })
      expect(spoken.getState().problem).toEqual({ reason: 'voice-unavailable', language: 'zh' })
      // Another language that can be read does not hide it.
      await say('two', { from: 'zh', to: 'en' })
      await finishReading()
      expect(spoken.getState().problem).toEqual({ reason: 'voice-unavailable', language: 'zh' })
      expect(made()).toEqual(['two'])

      setPreference('feature.interpretation.spoken.voices', {})
      await say('three', { to: 'zh' })
      expect(spoken.getState().problem).toBeUndefined()
      expect(made()).toEqual(['two', 'three'])
    })

    it('goes on with the next sentence after a voice failed', async () => {
      voices.failure = new VoiceRuntimeError('worker_crashed')
      await say('one')
      expect(spoken.getState().problem).toEqual({ reason: 'voice-failed', language: 'zh' })
      voices.failure = undefined
      await say('two', { startMs: 1_000 })
      expect(playing()).not.toBeNull()
      expect(spoken.getState().problem).toBeUndefined()
    })

    it('stops a sentence when its language is set to unread, and keeps those of the other language', async () => {
      await say('one', { to: 'zh' })
      await say('two', { startMs: 1_000, to: 'zh' })
      await say('three', { startMs: 2_000, from: 'zh', to: 'en' })
      setPreference('feature.interpretation.spoken.voices', { zh: null })
      await pass(0)
      expect(made()).toEqual(['one', 'three'])
    })
  })
})
