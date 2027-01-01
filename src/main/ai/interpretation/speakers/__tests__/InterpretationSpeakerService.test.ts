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

  it('labels the last caption after the session has ended', async () => {
    const id = await running()
    say(id, ...speak(0, [ANNA, 900]))
    engine.run.stop.mockImplementation(async () => caption('last', 0, 800))
    await sessions.stop(id)

    await vi.waitFor(() => expect(numbers()).toEqual([1]))
    const stopped = events.findIndex((event) => event.type === 'state' && event.state.phase === 'stopped')
    expect(stopped).toBeGreaterThan(0)
    await vi.waitFor(() => expect(stream.ended).toBe(true))
  })

  it('says when the last label has come, and lets nobody wait who gets none', async () => {
    const id = await running()
    caption('last', 0, 800)
    let answer = () => {}
    stream.stuck = new Promise<void>((resolve) => (answer = resolve))
    say(id, ...speak(0, [ANNA, 900]))
    await speakers.whenLabelled('another-session')
    await sessions.stop(id)
    const atTheEnd = speakers.whenLabelled(id).then(numbers)
    expect(numbers()).toEqual([undefined])
    answer()
    expect(await atTheEnd).toEqual([1])
    await speakers.whenLabelled(id)

    switchTo(false)
    await speakers.whenLabelled(await running())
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
    stream.open.mockRejectedValueOnce(new Error('no memory'))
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
