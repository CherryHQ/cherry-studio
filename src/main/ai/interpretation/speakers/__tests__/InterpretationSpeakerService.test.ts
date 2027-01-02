import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import type { InterpretationSessionEvent } from '@shared/ai/interpretation'

import { EN_ZH, installRuntime, ManualEngine, segment } from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'
import { InterpretationSpeakerService } from '../InterpretationSpeakerService'
import { ANNA, BEN, FakeVoiceStream, speak } from './voiceStreamFake'

describe('InterpretationSpeakerService', () => {
  let sessions: InterpretationSessionService
  let speakers: InterpretationSpeakerService
  let engine: ManualEngine
  let stream: FakeVoiceStream
  let installed: boolean
  let events: InterpretationSessionEvent[]

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    switchTo(true)
    installed = true
    stream = new FakeVoiceStream()
    ;({ events } = installRuntime({
      VoiceSessionService: () => ({ reserveAudio: async () => ({ dispose: () => {} }) }),
      InterpretationSessionService: () => sessions,
      LocalModelService: () => ({ isModelReady: () => installed }),
      DiarizationInferenceService: () => ({ openVoiceStream: stream.open })
    }))
    sessions = new InterpretationSessionService()
    await sessions._doInit()
    speakers = new InterpretationSpeakerService()
    await speakers._doInit()
    engine = new ManualEngine('engine')
    sessions.registerEngine(engine)
  })
  afterEach(async () => {
    await speakers._doStop()
    await sessions._doStop()
  })

  const switchTo = (enabled: boolean) =>
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.speakers.enabled', enabled)

  async function running() {
    const state = await sessions.start({ engineId: 'engine', directions: [EN_ZH] })
    if (state.phase === 'idle') throw new Error('Expected an active session')
    await vi.waitFor(() => expect(sessions.getSnapshot().state.phase).toBe('running'))
    return state.sessionId
  }
  const say = (sessionId: string, ...chunks: ReturnType<typeof speak>) => {
    for (const chunk of chunks) sessions.writeAudio(sessionId, chunk)
  }
  const numbers = () => sessions.getSnapshot().segments.map(({ speaker }) => speaker?.number)
  const caption = (id: string, startMs: number, endMs: number) =>
    engine.emit({ type: 'segment', segment: segment(id, 1, [id], { startMs, endMs }) })

  it('numbers the speakers of an engine that does not tell them apart, without touching its captions', async () => {
    const id = await running()
    caption('question', 0, 1_500)
    caption('answer', 2_000, 3_500)
    caption('thanks', 4_000, 5_500)
    say(id, ...speak(0, [ANNA, 1_900], [BEN, 1_900], [ANNA, 2_000], [0, 1_000]))

    await vi.waitFor(() => expect(numbers()).toEqual([1, 2, 1]))
    expect(sessions.getSnapshot().segments.map(({ revision }) => revision)).toEqual([1, 1, 1])
    await sessions.stop(id)
    await vi.waitFor(() => expect(stream.ended).toBe(true))
  })

  it('labels what was said before a pause while the session rests', async () => {
    const id = await running()
    say(id, ...speak(0, [ANNA, 900]))
    caption('before', 0, 850)
    sessions.pause(id)

    await vi.waitFor(() => expect(numbers()).toEqual([1]))
    expect(stream.ended).toBe(false)
  })

  it('labels the last caption during the stop window and confirms exit before publishing stopped', async () => {
    const id = await running()
    say(id, ...speak(0, [ANNA, 900]))
    engine.run.stop.mockImplementation(async () => caption('last', 0, 800))
    await sessions.stop(id)

    expect(numbers()).toEqual([1])
    const stopped = events.findIndex((event) => event.type === 'state' && event.state.phase === 'stopped')
    const labelled = events.findIndex((event) => event.type === 'speaker' && event.speaker?.number === 1)
    expect(labelled).toBeGreaterThan(0)
    expect(stopped).toBeGreaterThan(labelled)
    expect(stream.exited).toBe(true)
  })

  it('shares stop and blocks a new session while a speaker process is still starting', async () => {
    stream.ready = new Promise(() => {})
    const exit = Promise.withResolvers<void>()
    stream.exit = exit.promise
    engine.ready = new Promise(() => {})
    const state = await sessions.start({ engineId: 'engine', directions: [EN_ZH] })
    if (state.phase === 'idle') throw new Error('Expected a starting session')
    const id = state.sessionId
    const observedExits: boolean[] = []
    sessions.onSessionEvent((event) => {
      if (event.type === 'state' && event.state.phase === 'stopped') observedExits.push(stream.exited)
    })

    const first = sessions.stop(id)
    const second = sessions.stop(id)
    try {
      await vi.waitFor(() => expect(stream.ended).toBe(true))
      expect(observedExits).toEqual([])
      expect(sessions.getSnapshot().state.phase).toBe('stopping')
      await expect(sessions.start({ engineId: 'engine', directions: [EN_ZH] })).rejects.toMatchObject({
        reason: 'busy'
      })
      expect(sessions.writeAudio(id, speak(0, [ANNA, 100])[0])).toBe(false)
    } finally {
      exit.resolve()
    }
    expect(await first).toEqual(await second)
    expect(observedExits).toEqual([true])
    expect(stream.open).toHaveBeenCalledOnce()

    stream.ready = Promise.resolve()
    engine.ready = Promise.resolve()
    await sessions.stop(await running())
    expect(stream.open).toHaveBeenCalledTimes(2)
  })

  it('cancels audio when the shared five-second stop window closes', async () => {
    const id = await running()
    const writeGate = Promise.withResolvers<void>()
    stream.stuck = writeGate.promise
    const write = vi.spyOn(stream, 'write')
    say(id, ...speak(0, [ANNA, 900]))
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    const exit = Promise.withResolvers<void>()
    stream.exit = exit.promise
    vi.useFakeTimers()
    engine.run.stop.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 4_000)))

    const stopping = sessions.stop(id)
    try {
      await vi.advanceTimersByTimeAsync(4_999)
      expect(stream.ended).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(stream.ended).toBe(true)
      expect(sessions.getSnapshot().state.phase).toBe('stopping')
    } finally {
      writeGate.resolve()
      exit.resolve()
      vi.useRealTimers()
    }

    await stopping
    expect(stream.exited).toBe(true)
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('withdraws tentative labels and cancels queued audio as soon as the engine fails', async () => {
    const id = await running()
    engine.emit({ type: 'segment', segment: segment('early', 1, ['partial']) })
    say(id, ...speak(0, [ANNA, 2_500]))
    await vi.waitFor(() => expect(numbers()).toEqual([1]))
    const writeGate = Promise.withResolvers<void>()
    const exit = Promise.withResolvers<void>()
    stream.stuck = writeGate.promise
    stream.exit = exit.promise
    const write = vi.spyOn(stream, 'write')
    const flush = vi.spyOn(stream, 'flush')
    say(id, ...speak(2_500, [BEN, 900]))
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce())
    const exits: boolean[] = []
    sessions.onSessionEvent((event) => {
      if (event.type === 'state' && event.state.phase === 'failed') exits.push(stream.exited)
    })

    engine.emit({ type: 'failed', reason: 'engine_failed' })
    try {
      expect(stream.ended).toBe(true)
      expect(exits).toEqual([])
      expect(numbers()).toEqual([undefined])
      expect(sessions.writeAudio(id, speak(3_400, [BEN, 100])[0])).toBe(false)
      await expect(sessions.start({ engineId: 'engine', directions: [EN_ZH] })).rejects.toMatchObject({
        reason: 'busy'
      })
    } finally {
      writeGate.resolve()
      exit.resolve()
    }
    await vi.waitFor(() => expect(exits).toEqual([true]))
    expect(write).toHaveBeenCalledOnce()
    expect(flush).not.toHaveBeenCalled()
  })

  it('waits for speaker exit before clearing the transcript when interpretation is disabled', async () => {
    const id = await running()
    caption('before', 0, 800)
    const exit = Promise.withResolvers<void>()
    stream.exit = exit.promise
    const closedEvents: Array<{ type: string; exited: boolean }> = []
    sessions.onSessionEvent((event) => {
      if (
        event.sessionId === id &&
        (event.type === 'cleared' || (event.type === 'state' && event.state.phase === 'stopped'))
      ) {
        closedEvents.push({ type: event.type, exited: stream.exited })
      }
    })

    try {
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.enabled', false)
      expect(stream.ended).toBe(true)
      expect(closedEvents).toEqual([])
    } finally {
      exit.resolve()
    }

    await vi.waitFor(() =>
      expect(closedEvents).toEqual([
        { type: 'state', exited: true },
        { type: 'cleared', exited: true }
      ])
    )
    expect(sessions.getSnapshot().segments).toEqual([])
  })

  it('does not listen when the engine names speakers itself, without the model, or when it is switched off', async () => {
    engine.info = { ...engine.info, speakers: true }
    await sessions.stop(await running())
    engine.info = { ...engine.info, speakers: false }
    installed = false
    await sessions.stop(await running())
    installed = true
    switchTo(false)
    await sessions.stop(await running())

    expect(stream.open).not.toHaveBeenCalled()
  })

  it('forgets the voices at once when it is switched off, and keeps the labels', async () => {
    const id = await running()
    caption('a', 0, 1_500)
    say(id, ...speak(0, [ANNA, 1_900], [0, 1_000]))
    await vi.waitFor(() => expect(numbers()).toEqual([1]))

    switchTo(false)
    expect(stream.ended).toBe(true)
    switchTo(true)
    caption('b', 3_000, 4_500)
    say(id, ...speak(2_900, [ANNA, 1_900], [0, 1_000]))
    await sessions.stop(id)
    expect(numbers()).toEqual([1, undefined])
    expect(stream.open).toHaveBeenCalledOnce()
  })

  it('leaves the session alone when the model cannot be loaded or fails', async () => {
    stream.open.mockImplementationOnce(() =>
      Object.assign(Promise.reject(new Error('no memory')), { closed: Promise.resolve() })
    )
    const first = await running()
    say(first, ...speak(0, [ANNA, 1_000]))
    caption('a', 0, 800)
    await sessions.stop(first)
    expect(sessions.getSnapshot()).toMatchObject({ state: { phase: 'stopped' }, segments: [{ id: 'a' }] })

    const second = await running()
    stream.fail(new Error('device lost'))
    await vi.waitFor(() => expect(stream.ended).toBe(true))
    say(second, ...speak(0, [ANNA, 1_000]))
    caption('b', 0, 800)
    expect(engine.run.write).toHaveBeenCalledTimes(20)
    expect(sessions.getSnapshot()).toMatchObject({ state: { phase: 'running' }, segments: [{ id: 'b' }] })
  })

  it('ends the model when the application stops', async () => {
    await running()
    await vi.waitFor(() => expect(stream.open).toHaveBeenCalled())
    await speakers._doStop()

    expect(stream.ended).toBe(true)
  })

  it('tells the engine where someone else begins to speak, if it wants to know', async () => {
    engine.run.beginTurn = vi.fn()
    const first = await running()
    say(first, ...speak(0, [ANNA, 2_000], [BEN, 2_000], [0, 1_000]))
    await vi.waitFor(() => expect(engine.run.beginTurn).toHaveBeenCalledExactlyOnceWith(2_000))
    sessions.reportTurn('another-session', 3_000)
    expect(engine.run.beginTurn).toHaveBeenCalledOnce()

    delete engine.run.beginTurn
    expect(() => sessions.reportTurn(first, 3_000)).not.toThrow()
  })
})
