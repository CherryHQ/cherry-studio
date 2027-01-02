import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import { openRouteInMainWindow } from '@main/services/mainWindowNavigation'

import { InterpretationRuntimeError } from '../InterpretationRuntimeError'
import { InterpretationSessionService } from '../InterpretationSessionService'
import { EN_ZH, installRuntime, ManualEngine, segment, switchPlugin, ZH_EN } from './interpretationHarness'

vi.mock('@main/services/mainWindowNavigation', () => ({ openRouteInMainWindow: vi.fn() }))

describe('InterpretationSessionService', () => {
  let service: InterpretationSessionService
  let engine: ManualEngine
  let other: ManualEngine
  let runtime: ReturnType<typeof installRuntime>
  let audioHeld: boolean

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    vi.mocked(openRouteInMainWindow).mockClear()
    audioHeld = false
    runtime = installRuntime({
      VoiceSessionService: () => ({
        reserveAudio: async () => {
          audioHeld = true
          return { dispose: () => (audioHeld = false) }
        }
      })
    })
    service = new InterpretationSessionService()
    await service._doInit()
    engine = new ManualEngine('engine')
    other = new ManualEngine('other')
    service.registerEngine(engine)
    service.registerEngine(other)
  })

  afterEach(async () => {
    await service._doStop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const phase = () => service.getSnapshot().state.phase
  const captions = () => service.getSnapshot().segments.map(({ source }) => source.settled + source.tentative)

  async function start(directions = [EN_ZH]) {
    const state = await service.start({ engineId: 'engine', directions })
    if (state.phase === 'idle') throw new Error('Expected an active session')
    return state.sessionId
  }

  async function running(directions?: (typeof EN_ZH)[]) {
    const sessionId = await start(directions)
    await vi.waitFor(() => expect(phase()).toBe('running'))
    return sessionId
  }

  it('names each session once whose text is gone, whatever deleted it', async () => {
    const dropped: string[] = []
    service.onTextDropped((sessionId) => dropped.push(`${sessionId}: ${captions().length}`))
    const spoken = async () => {
      const id = await running()
      engine.emit({ type: 'segment', segment: segment('s1', 1, ['Hello.'], { final: true }) })
      await service.stop(id)
      return id
    }
    const replaced = await spoken()
    expect(dropped).toEqual([])
    const cleared = await spoken()
    service.clearTranscript(cleared)
    service.clearTranscript(cleared)
    const switchedOff = await spoken()
    switchPlugin(false)
    expect(dropped).toEqual([replaced, cleared, switchedOff].map((id) => `${id}: 0`))
  })

  it('takes a gap of the session before for a few seconds, without showing it in the next one', async () => {
    const late: object[] = []
    service.onLateGap((gap) => late.push(gap))
    const gap = { fromMs: 1_000, toMs: 2_000, reason: 'audio-lost' } as const
    const now = vi.spyOn(performance, 'now')
    const before = await running()
    expect(service.reportGap(before, gap)).toBe(true)
    expect(late).toEqual([])
    now.mockReturnValue(100_000)
    await service.stop(before)
    const next = await running()
    const { sequence } = service.getSnapshot()

    now.mockReturnValue(104_000)
    expect(service.reportGap(before, gap)).toBe(true)
    expect(late).toEqual([{ sessionId: before, gap }])
    expect(service.getSnapshot()).toMatchObject({ sequence, gaps: [] })

    now.mockReturnValue(106_000)
    expect(service.reportGap(before, gap)).toBe(false)
    expect(service.reportGap(next, gap)).toBe(true)
    expect(late).toHaveLength(1)
  })

  it('publishes every phase of a session in order, under rising sequence numbers', async () => {
    const id = await running([EN_ZH, ZH_EN])
    service.pause(id)
    service.resume(id)
    engine.emit({ type: 'connection', connected: false })
    engine.emit({ type: 'gap', gap: { fromMs: 100, toMs: 900, reason: 'connection-lost' } })
    engine.emit({ type: 'connection', connected: true })
    await service.stop(id)

    expect(runtime.phases()).toEqual([
      'starting',
      'running',
      'paused',
      'running',
      'reconnecting',
      'running',
      'stopping',
      'stopped'
    ])
    expect(engine.requests[0].directions).toEqual([EN_ZH, ZH_EN])
    expect(service.getSnapshot().gaps).toEqual([{ fromMs: 100, toMs: 900, reason: 'connection-lost' }])
    const sequences = runtime.events.map(({ sequence }) => sequence)
    expect(sequences).toEqual([...new Set(sequences)].sort((a, b) => a - b))
    expect(service.getSnapshot().sequence).toBe(sequences.at(-1))
  })

  it('refuses commands that do not fit the session and leaves its state alone', async () => {
    const ready = Promise.withResolvers<void>()
    engine.ready = ready.promise
    const id = await start()
    expect(() => service.pause(id)).toThrow('invalid_request')
    expect(() => service.resume(id)).toThrow('invalid_request')
    ready.resolve()
    await vi.waitFor(() => expect(phase()).toBe('running'))
    const published = runtime.events.length

    await expect(service.start({ engineId: 'other', directions: [EN_ZH] })).rejects.toThrow('busy')
    expect(() => service.pause('another-session')).toThrow('invalid_request')
    await expect(service.stop('another-session')).rejects.toThrow('invalid_request')
    service.resume(id)

    expect(phase()).toBe('running')
    expect(runtime.events).toHaveLength(published)
    expect(other.requests).toHaveLength(0)

    await service.stop(id)
    await expect(service.stop(id)).resolves.toMatchObject({ phase: 'stopped' })
    expect(() => service.resume(id)).toThrow('invalid_request')
  })

  describe('while the plugin is switched off', () => {
    it.each(['running', 'stopped'])('deletes what was said in a session that is %s', async (from) => {
      const id = await running()
      engine.emit({ type: 'segment', segment: segment('a', 1, ['Secret']) })
      engine.emit({ type: 'gap', gap: { fromMs: 100, toMs: 9_000, reason: 'connection-lost' } })
      if (from === 'stopped') await service.stop(id)
      expect(captions()).toEqual(['Secret'])

      switchPlugin(false)
      expect(service.getSnapshot()).toMatchObject({ state: { phase: 'stopped' }, segments: [], gaps: [] })
      switchPlugin(true)
      expect(captions()).toEqual([])
    })

    it('starts nothing and takes no audio', async () => {
      switchPlugin(false)
      await expect(start()).rejects.toThrow('plugin_disabled')
      expect(engine.requests).toHaveLength(0)
      expect(audioHeld).toBe(false)

      switchPlugin(true)
      await running()
    })

    it('gives the audio back when the switch moves while a session is being admitted', async () => {
      const starting = start()
      switchPlugin(false)
      await expect(starting).rejects.toThrow('plugin_disabled')
      expect(engine.requests).toHaveLength(0)
      expect(audioHeld).toBe(false)
      expect(phase()).toBe('idle')
    })

    it.each(['starting', 'running', 'paused'])('ends a session that is %s', async (from) => {
      if (from === 'starting') {
        engine.ready = new Promise(() => {})
        await start()
      } else {
        const id = await running()
        if (from === 'paused') service.pause(id)
      }
      expect(phase()).toBe(from)

      switchPlugin(false)
      await vi.waitFor(() => expect(phase()).toBe('stopped'))
      expect(audioHeld).toBe(false)
      expect(runtime.sleepHolds.size).toBe(0)
    })
  })

  describe('from a shortcut', () => {
    const choose = MockMainPreferenceServiceUtils.setPreferenceValue

    it('starts with the saved engine and languages, pauses, resumes and stops', async () => {
      choose('feature.interpretation.engine', 'other')
      choose('feature.interpretation.languages', { first: 'zh', second: 'en', twoWay: false })
      service.togglePause()
      expect(phase()).toBe('idle')

      await service.toggle()
      await vi.waitFor(() => expect(phase()).toBe('running'))
      expect(service.getSnapshot().state).toMatchObject({ engine: { id: 'other' }, directions: [ZH_EN] })
      service.togglePause()
      expect(phase()).toBe('paused')
      service.togglePause()
      expect(phase()).toBe('running')
      await service.toggle()
      expect(phase()).toBe('stopped')
      expect(openRouteInMainWindow).not.toHaveBeenCalled()
    })

    it('opens the page of the plugin when no session can start', async () => {
      choose('feature.interpretation.engine', 'gone')
      await service.toggle()
      expect(phase()).toBe('idle')
      expect(openRouteInMainWindow).toHaveBeenCalledExactlyOnceWith('/app/marketplace/plugins/cherry.live-interpreter')
    })
  })

  it('resumes into reconnecting when the connection dropped during a pause', async () => {
    const id = await running()
    service.pause(id)
    engine.emit({ type: 'connection', connected: false })
    expect(phase()).toBe('paused')
    expect(service.resume(id).phase).toBe('reconnecting')
    engine.emit({ type: 'connection', connected: true })
    expect(phase()).toBe('running')
  })

  it('publishes only revisions that move a segment forward, and lets a final one correct it', async () => {
    await running()
    const updates = [
      segment('a', 1, ['We should', ' sheep']),
      segment('b', 1, ['', 'Yes'], { startMs: 900 }),
      segment('a', 3, ['We should ship'], { translation: ['我们', '应该'] }),
      segment('a', 2, ['We should ship', ' late'], { translation: ['我们'] }),
      segment('a', 3, ['We should ship', ' again'], { translation: ['我们'] }),
      segment('a', 4, ['We could ship']),
      segment('a', 5, ['We should ship it.'], { translation: ['你们应该'] }),
      segment('a', 6, ['We should ship it.'], { translation: ['我们该发货了。'], final: true }),
      segment('a', 7, ['We should ship it.', ' Now'], { translation: ['我们该发货了。'] }),
      segment('a', 8, ['We should ship them.'], { translation: ['我们该把它们发出去。'], final: true })
    ]
    for (const update of updates) engine.emit({ type: 'segment', segment: update })

    const published = runtime.events.flatMap((event) => (event.type === 'segment' ? [event.segment] : []))
    expect(published).toEqual([updates[0], updates[1], updates[2], updates[7], updates[9]])
    expect(service.getSnapshot().segments).toEqual([updates[9], updates[1]])
  })

  it.each([
    ['needs-download', 'model_required'],
    ['installing', 'model_installing'],
    ['needs-key', 'key_required'],
    ['unsupported-provider', 'provider_unsupported'],
    ['unsupported', 'unsupported']
  ] as const)('refuses an engine that is %s without starting another one', async (status, reason) => {
    const id = await running()
    engine.emit({ type: 'segment', segment: segment('a', 1, ['Kept.'], { final: true }) })
    await service.stop(id)
    engine.info = { ...engine.info, status }

    await expect(service.start({ engineId: 'engine', directions: [EN_ZH] })).rejects.toThrow(reason)
    expect(phase()).toBe('stopped')
    expect(captions()).toEqual(['Kept.'])
    expect(engine.requests).toHaveLength(1)
    expect(other.requests).toHaveLength(0)
    expect(audioHeld).toBe(false)
  })

  it('refuses a direction the engine lacks, even when it supports the other one', async () => {
    engine.info = { ...engine.info, languages: [EN_ZH] }
    await expect(service.start({ engineId: 'engine', directions: [EN_ZH, ZH_EN] })).rejects.toThrow(
      'language_unsupported'
    )
    await expect(service.start({ engineId: 'missing', directions: [EN_ZH] })).rejects.toThrow('engine_not_found')
    expect(runtime.events).toEqual([])
  })

  it.each([
    ['gives up', 'connection_lost', () => engine.emit({ type: 'failed', reason: 'connection_lost' })],
    [
      'cannot take audio',
      'engine_failed',
      (id: string) => {
        engine.run.write.mockImplementationOnce(() => {
          throw new Error('private detail')
        })
        expect(service.writeAudio(id, { startFrame: 0, samples: new Float32Array(160) })).toBe(false)
      }
    ],
    [
      'cannot pause',
      'model_required',
      (id: string) => {
        engine.run.pause.mockRejectedValueOnce(new InterpretationRuntimeError('model_required'))
        service.pause(id)
      }
    ]
  ])('ends as failed on the same engine when it %s', async (_case, reason, breakEngine) => {
    const id = await running()
    engine.emit({ type: 'segment', segment: segment('a', 1, ['Kept', ' text']) })
    breakEngine(id)
    await vi.waitFor(() => expect(phase()).toBe('failed'))
    expect(captions()).toEqual(['Kept text'])
    await expectFailedOnSameEngine(reason)
  })

  it('ends as failed on the same engine when it cannot start', async () => {
    const ready = Promise.withResolvers<void>()
    engine.ready = ready.promise
    await start()
    ready.reject(new Error('private detail'))
    await vi.waitFor(() => expect(phase()).toBe('failed'))
    await expectFailedOnSameEngine('engine_failed')
  })

  async function expectFailedOnSameEngine(reason: string) {
    expect(service.getSnapshot().state).toMatchObject({ engine: { id: 'engine' }, reason })
    expect(engine.requests[0].signal.aborted).toBe(true)
    expect(other.requests).toHaveLength(0)
    expect(audioHeld).toBe(false)
    expect(runtime.sleepHolds.size).toBe(0)
    await expect(service.start({ engineId: 'other', directions: [EN_ZH] })).resolves.toMatchObject({
      phase: 'starting',
      engine: { id: 'other' }
    })
  }

  it('records the last segment before it reports stopped', async () => {
    const id = await running()
    engine.emit({ type: 'segment', segment: segment('a', 1, ['Good', 'by']) })
    engine.run.stop.mockImplementation(async () => {
      engine.emit({ type: 'segment', segment: segment('a', 2, ['Goodbye.'], { final: true }) })
    })
    await service.stop(id)

    expect(runtime.events.slice(-2)).toMatchObject([
      { type: 'segment', segment: { revision: 2, final: true } },
      { type: 'state', state: { phase: 'stopped' } }
    ])
    expect(captions()).toEqual(['Goodbye.'])
  })

  describe('speakers', () => {
    const say = (id: string, revision: number, text: string, rest: Parameters<typeof segment>[3] = {}) =>
      engine.emit({ type: 'segment', segment: segment(id, revision, [text], rest) })
    const speakers = () =>
      service.getSnapshot().segments.map(({ id, speaker }) => [id, speaker?.number, speaker?.name, speaker?.match])

    it('labels a caption that was already shown, and keeps the label when the engine corrects the text', async () => {
      const id = await running()
      say('a', 4, 'Done.', { final: true })
      service.labelSpeaker(id, 'a', 'voice-1')
      const speaker = { id: 'voice-1', number: 1, match: 'none' }
      expect(runtime.events.at(-1)).toMatchObject({ type: 'speaker', sessionId: id, speaker, segmentIds: ['a'] })

      say('a', 5, 'Done!', { final: true })
      expect(runtime.events.at(-1)).toMatchObject({ type: 'segment', segment: { revision: 5, speaker } })

      service.labelSpeaker(id, 'a', 'voice-2')
      expect(service.getSnapshot().segments).toMatchObject([{ revision: 5, speaker: { id: 'voice-2', number: 2 } }])
    })

    it('takes a label back, which leaves what the engine says, and keeps the number for that voice', async () => {
      const id = await running()
      say('a', 1, 'Hi')
      say('b', 1, 'Yes', { speaker: { id: 'from-engine', name: 'Lin', match: 'matched' } })
      service.labelSpeaker(id, 'a', 'voice-1')
      service.labelSpeaker(id, 'b', 'voice-1')

      service.labelSpeaker(id, 'a', undefined)
      expect(runtime.events.at(-1)).toMatchObject({ type: 'speaker', segmentIds: ['a'] })
      expect(runtime.events.at(-1)).not.toHaveProperty('speaker.id')
      say('a', 2, 'Hi there')
      service.labelSpeaker(id, 'b', undefined)
      expect(speakers()).toEqual([
        ['a', undefined, undefined, undefined],
        ['b', 1, 'Lin', 'matched']
      ])

      service.labelSpeaker(id, 'a', 'voice-1')
      expect(speakers()[0]).toEqual(['a', 2, undefined, 'none'])
    })

    it('publishes nothing for a label that changes nothing or has no caption', async () => {
      const id = await running()
      say('a', 1, 'Hi')
      service.labelSpeaker(id, 'a', 'voice-1')
      const published = runtime.events.length
      service.labelSpeaker(id, 'a', 'voice-1')
      service.labelSpeaker(id, 'missing', 'voice-1')
      say('b', 1, 'Yes')
      const afterSecond = runtime.events.length
      service.labelSpeaker(id, 'b', undefined)
      service.labelSpeaker('another-session', 'a', 'voice-2')
      expect(afterSecond).toBe(published + 1)
      expect(runtime.events).toHaveLength(afterSecond)
    })

    it('numbers speakers as they are told apart, also when an earlier caption gets its label later', async () => {
      const id = await running()
      say('a', 1, 'First')
      say('b', 1, 'Second')
      service.labelSpeaker(id, 'b', 'voice-7')
      service.labelSpeaker(id, 'a', 'voice-3')
      say('c', 1, 'Third', { speaker: { id: 'from-engine', name: 'Lin', match: 'matched' } })
      expect(speakers()).toEqual([
        ['a', 2, undefined, 'none'],
        ['b', 1, undefined, 'none'],
        ['c', 3, 'Lin', 'matched']
      ])
    })

    it('names a speaker in all captions, also in later ones and after the end, and takes the name away', async () => {
      const id = await running()
      say('a', 1, 'Hi', { speaker: { id: 's', name: 'Ada', match: 'unsure' } })
      say('b', 1, 'Yes')
      service.renameSpeaker(id, 's', 'Anna')
      expect(runtime.events.at(-1)).toMatchObject({
        type: 'speaker',
        speaker: { id: 's', number: 1, name: 'Anna', match: 'manual' },
        segmentIds: ['a']
      })
      service.labelSpeaker(id, 'b', 's')
      say('c', 1, 'Bye', { speaker: { id: 's', name: 'Ada', match: 'matched' } })
      await service.stop(id)
      expect(speakers()).toEqual(['a', 'b', 'c'].map((caption) => [caption, 1, 'Anna', 'manual']))

      service.renameSpeaker(id, 's', '')
      expect(runtime.events.at(-1)).toMatchObject({ speaker: { name: 'Ada' }, segmentIds: ['a', 'b', 'c'] })
      expect(speakers()).toEqual(['a', 'b', 'c'].map((caption) => [caption, 1, 'Ada', 'matched']))
    })

    it('refuses a name for a speaker who is not in the transcript', async () => {
      const first = await running()
      say('a', 1, 'Hi')
      service.labelSpeaker(first, 'a', 'voice-1')
      expect(() => service.renameSpeaker(first, 'voice-2', 'Anna')).toThrow('invalid_request')
      await service.stop(first)
      service.clearTranscript(first)
      expect(() => service.renameSpeaker(first, 'voice-1', 'Anna')).toThrow('invalid_request')

      await running()
      say('a', 1, 'Hi')
      expect(() => service.renameSpeaker(first, 'voice-1', 'Anna')).toThrow('invalid_request')
      expect(speakers()).toEqual([['a', undefined, undefined, undefined]])
    })
  })

  describe('clearing the transcript', () => {
    const GAP = { fromMs: 100, toMs: 9_000, reason: 'connection-lost' } as const
    const say = (text: string) => {
      engine.emit({ type: 'segment', segment: segment('a', 1, [text]) })
      engine.emit({ type: 'gap', gap: GAP })
    }

    it('removes what was said in the session that ended last, and keeps how it ended', async () => {
      const id = await running()
      say('Secret')
      engine.emit({ type: 'failed', reason: 'engine_failed' })
      const { sequence, ...ended } = service.getSnapshot()
      expect(ended).toMatchObject({ state: { phase: 'failed', reason: 'engine_failed' }, gaps: [GAP] })
      expect(captions()).toEqual(['Secret'])

      service.clearTranscript(id)

      expect(service.getSnapshot()).toEqual({ ...ended, segments: [], gaps: [], sequence: sequence + 1 })
      expect(runtime.events.at(-1)).toEqual({ type: 'cleared', sessionId: id, sequence: sequence + 1 })
    })

    it('is refused until the session has ended', async () => {
      // The snapshot has the time of the session, which must not pass between two looks at it.
      vi.useFakeTimers()
      const refused = (sessionId: string) => {
        const before = [service.getSnapshot(), runtime.events.length]
        expect(() => service.clearTranscript(sessionId)).toThrow(new InterpretationRuntimeError('invalid_request'))
        expect([service.getSnapshot(), runtime.events.length]).toEqual(before)
      }
      const settled = Promise.withResolvers<void>()
      engine.run.stop.mockReturnValue(settled.promise)
      const id = await running()
      say('Still needed')
      refused(id)
      service.pause(id)
      refused(id)
      const stopped = service.stop(id)
      expect(phase()).toBe('stopping')
      refused(id)

      settled.resolve()
      await stopped
      expect(captions()).toEqual(['Still needed'])
    })

    it('never touches a session that began in the meantime', async () => {
      const first = await running()
      await service.stop(first)
      const second = await running()
      say('New')
      expect(() => service.clearTranscript(first)).toThrow(InterpretationRuntimeError)
      await service.stop(second)
      expect(() => service.clearTranscript(first)).toThrow(InterpretationRuntimeError)
      expect(captions()).toEqual(['New'])
    })
  })

  it('aborts an engine that never finishes, and ignores it from then on', async () => {
    vi.useFakeTimers()
    const id = await running()
    engine.emit({ type: 'segment', segment: segment('a', 1, ['Old']) })
    engine.run.stop.mockReturnValue(new Promise(() => {}))
    const stopped = service.stop(id)
    await vi.advanceTimersByTimeAsync(4_900)
    expect(phase()).toBe('stopping')
    await vi.advanceTimersByTimeAsync(200)
    expect(phase()).toBe('stopped')
    await expect(stopped).resolves.toMatchObject({ phase: 'stopped' })
    expect(engine.requests[0].signal.aborted).toBe(true)

    engine.emit({ type: 'segment', segment: segment('a', 2, ['Old and late']) }, 0)
    expect(captions()).toEqual(['Old'])

    await running()
    engine.emit({ type: 'segment', segment: segment('a', 3, ['Old and later']) }, 0)
    engine.emit({ type: 'failed', reason: 'engine_failed' }, 0)
    expect(captions()).toEqual([])
    expect(phase()).toBe('running')
  })

  it('stops an engine that is still starting', async () => {
    const ready = Promise.withResolvers<void>()
    engine.ready = ready.promise
    const id = await start()
    await expect(service.stop(id)).resolves.toMatchObject({ phase: 'stopped' })
    expect(engine.requests[0].signal.aborted).toBe(true)
    ready.resolve()
    await new Promise((resolve) => setImmediate(resolve))
    expect(runtime.phases()).toEqual(['starting', 'stopping', 'stopped'])
  })

  it.each([
    ['suspend', 'system-sleep'],
    ['lock', 'screen-locked']
  ])('pauses on %s until someone resumes', async (event, reason) => {
    const id = await running()
    expect(runtime.sleepHolds.size).toBe(1)
    runtime.power.emit(event)
    expect(service.getSnapshot().state).toMatchObject({ phase: 'paused', reason })
    expect(runtime.sleepHolds.size).toBe(0)
    await vi.waitFor(() => expect(engine.run.pause).toHaveBeenCalledOnce())

    runtime.power.emit('resume')
    expect(phase()).toBe('paused')
    service.resume(id)
    expect(phase()).toBe('running')
    expect(runtime.sleepHolds.size).toBe(1)
  })

  it('does not begin listening behind a screen that locked while the engine was starting', async () => {
    const ready = Promise.withResolvers<void>()
    engine.ready = ready.promise
    await start()
    runtime.power.emit('lock')
    runtime.power.emit('suspend')
    ready.resolve()
    await vi.waitFor(() => expect(engine.run.pause).toHaveBeenCalledOnce())
    expect(service.getSnapshot().state).toMatchObject({ phase: 'paused', reason: 'screen-locked' })
  })

  it('keeps the reason that paused it until someone resumes', async () => {
    const id = await running()
    service.pause(id)
    runtime.power.emit('lock')
    runtime.power.emit('suspend')
    expect(service.getSnapshot().state).toMatchObject({ phase: 'paused', reason: 'user' })

    expect(service.resume(id)).not.toHaveProperty('reason')
    runtime.power.emit('lock')
    service.pause(id)
    expect(service.getSnapshot().state).toMatchObject({ phase: 'paused', reason: 'screen-locked' })

    const published = runtime.events.flatMap((event) => (event.type === 'state' ? [event.state] : []))
    expect(published.filter((state) => state.phase === 'paused')).toMatchObject([
      { reason: 'user' },
      { reason: 'screen-locked' }
    ])
  })

  it('passes audio and voice detection on only while it is listening', async () => {
    const chunk = { startFrame: 0, samples: new Float32Array(160) }
    const id = await running()
    expect(service.writeAudio(id, chunk)).toBe(true)
    service.reportListening(id, 'speech')
    service.reportListening(id, 'speech')
    expect(service.getSnapshot().listening).toBe('speech')

    service.pause(id)
    expect(service.writeAudio(id, chunk)).toBe(false)
    service.reportListening(id, 'noise')
    expect(service.getSnapshot().listening).toBeUndefined()

    service.resume(id)
    expect(service.writeAudio('another-session', chunk)).toBe(false)
    expect(engine.run.write.mock.calls).toEqual([[chunk]])
    expect(runtime.events.filter(({ type }) => type === 'listening')).toHaveLength(1)
  })

  it('releases everything when the service stops and refuses new sessions', async () => {
    await running()
    await service._doStop()
    expect(phase()).toBe('stopped')
    expect(engine.requests[0].signal.aborted).toBe(true)
    expect(audioHeld).toBe(false)
    expect(runtime.sleepHolds.size).toBe(0)
    await expect(service.start({ engineId: 'engine', directions: [EN_ZH] })).rejects.toThrow('service_stopped')
  })

  it('still lists the other engines when one cannot describe itself', async () => {
    vi.spyOn(engine, 'getInfo').mockRejectedValue(new Error('private detail'))
    const ids = (await service.listEngines()).map(({ id }) => id)
    expect(ids).toContain('other')
    expect(ids).not.toContain('engine')
  })
})
