import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import type { InterpretationSessionState } from '@shared/ai/interpretation'

import { InterpretationSessionService } from '../InterpretationSessionService'
import { EN_ZH, installRuntime, ManualEngine, segment, ZH_EN } from './interpretationHarness'

const FRAMES_PER_MS = 16
/** Ten milliseconds of audio. */
const audioAt = (ms: number) => ({ startFrame: ms * FRAMES_PER_MS, samples: new Float32Array(10 * FRAMES_PER_MS) })

describe('changing direction and keeping time', () => {
  let service: InterpretationSessionService
  let engine: ManualEngine
  let other: ManualEngine
  let runtime: ReturnType<typeof installRuntime>

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    BaseService.resetInstances()
    runtime = installRuntime({ VoiceSessionService: () => ({ reserveAudio: async () => ({ dispose: () => {} }) }) })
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
  })

  const settle = () => vi.advanceTimersByTimeAsync(0)
  const snapshot = () => service.getSnapshot()
  const phase = () => snapshot().state.phase
  const captions = () => snapshot().segments.map(({ source }) => source.settled + source.tentative)
  const canSwitchInPlace = () => (engine.run.setDirections = vi.fn(async () => {}))

  async function running() {
    const state = await service.start({ engineId: 'engine', directions: [EN_ZH] })
    if (state.phase === 'idle') throw new Error('Expected an active session')
    await settle()
    expect(phase()).toBe('running')
    return state.sessionId
  }

  /** Holds the engine's next start until the returned function is called. */
  function holdRestart() {
    const ready = Promise.withResolvers<void>()
    engine.ready = ready.promise
    return ready
  }

  it.each(['restarts the same engine', 'switches in place'])(
    'keeps the session and its captions when it %s',
    async (how) => {
      const inPlace = how === 'switches in place'
      if (inPlace) canSwitchInPlace()
      const id = await running()
      engine.emit({ type: 'segment', segment: segment('a', 1, ['Before'], { final: true }) })

      await expect(service.setDirections(id, [ZH_EN])).resolves.toMatchObject({
        phase: 'switching',
        sessionId: id,
        directions: [ZH_EN]
      })
      await settle()
      engine.emit({ type: 'segment', segment: segment('a', 1, ['After']) }, inPlace ? 0 : 1)

      expect(snapshot().state).toMatchObject({ phase: 'running', sessionId: id, directions: [ZH_EN] })
      expect(runtime.phases()).toEqual(['starting', 'running', 'switching', 'running'])
      expect(captions()).toEqual(inPlace ? ['Before'] : ['Before', 'After'])
      const sequences = runtime.events.map(({ sequence }) => sequence)
      expect(sequences).toEqual([...new Set(sequences)].sort((a, b) => a - b))
      expect(engine.requests).toHaveLength(inPlace ? 1 : 2)
      expect(engine.requests.at(-1)!.directions).toEqual(inPlace ? [EN_ZH] : [ZH_EN])
      if (inPlace) expect(engine.run.setDirections).toHaveBeenCalledExactlyOnceWith([ZH_EN])
      expect(other.requests).toHaveLength(0)
      expect(snapshot().gaps).toEqual([])
    }
  )

  it('finishes the open utterance first, and ignores the replaced run afterwards', async () => {
    const id = await running()
    engine.emit({ type: 'segment', segment: segment('a', 1, ['Good', 'by']) })
    const finished = Promise.withResolvers<void>()
    engine.run.stop.mockReturnValueOnce(finished.promise)
    await service.setDirections(id, [ZH_EN])
    await settle()
    expect(engine.requests).toHaveLength(1)

    engine.emit({ type: 'segment', segment: segment('a', 2, ['Goodbye.'], { final: true }) })
    finished.resolve()
    await settle()
    expect(engine.requests).toHaveLength(2)
    expect(engine.requests[0].signal.aborted).toBe(true)

    engine.emit({ type: 'segment', segment: segment('b', 1, ['Late']) }, 0)
    engine.emit({ type: 'failed', reason: 'connection_lost' }, 0)
    expect(captions()).toEqual(['Goodbye.'])
    expect(phase()).toBe('running')
  })

  it('replaces a run that never finishes its utterance', async () => {
    const id = await running()
    engine.run.stop.mockReturnValueOnce(new Promise(() => {}))
    await service.setDirections(id, [ZH_EN])
    await vi.advanceTimersByTimeAsync(4_900)
    expect(phase()).toBe('switching')
    await vi.advanceTimersByTimeAsync(200)
    expect(phase()).toBe('running')
    expect(engine.requests[0].signal.aborted).toBe(true)
  })

  it('restarts an engine that never finishes switching in place, and still controls the new run', async () => {
    canSwitchInPlace().mockReturnValueOnce(new Promise(() => {}))
    const id = await running()
    await service.setDirections(id, [ZH_EN])
    await vi.advanceTimersByTimeAsync(4_900)
    expect(phase()).toBe('switching')
    await vi.advanceTimersByTimeAsync(200)
    expect(snapshot().state).toMatchObject({ phase: 'running', directions: [ZH_EN] })
    expect(engine.requests.map(({ signal }) => signal.aborted)).toEqual([true, false])
    expect(engine.requests[1].directions).toEqual([ZH_EN])

    service.pause(id)
    await settle()
    expect(engine.run.pause).toHaveBeenCalledOnce()
  })

  it('sends nothing more to a replaced run whose pause ends late', async () => {
    canSwitchInPlace()
    const id = await running()
    const replaced = engine.run
    const pausing = Promise.withResolvers<void>()
    replaced.pause.mockReturnValueOnce(pausing.promise)
    service.pause(id)
    engine.run = new ManualEngine('engine').run
    await service.setDirections(id, [ZH_EN])
    await vi.advanceTimersByTimeAsync(5_100)
    expect(engine.requests.map(({ signal }) => signal.aborted)).toEqual([true, false])

    pausing.resolve()
    await settle()
    expect(replaced.setDirections).not.toHaveBeenCalled()
    expect(snapshot().state).toMatchObject({ phase: 'paused', directions: [ZH_EN] })
    expect(engine.run.pause).toHaveBeenCalledOnce()
  })

  it('sends nothing more to a stopped run whose pause ends late', async () => {
    const id = await running()
    const pausing = Promise.withResolvers<void>()
    engine.run.pause.mockReturnValueOnce(pausing.promise)
    service.pause(id)
    void service.stop(id)
    await vi.advanceTimersByTimeAsync(5_100)
    expect(phase()).toBe('stopped')

    pausing.resolve()
    await settle()
    expect(engine.run.stop).not.toHaveBeenCalled()
  })

  it.each([
    ['reports a failure', () => engine.emit({ type: 'failed', reason: 'connection_lost' }, 0)],
    ['rejects what it was still doing', (reject: () => void) => reject()]
  ])('is not disturbed by a replaced run that %s when it is aborted', async (_case, react) => {
    const pending = Promise.withResolvers<void>()
    canSwitchInPlace().mockReturnValueOnce(pending.promise)
    const id = await running()
    engine.requests[0].signal.addEventListener('abort', () => react(() => pending.reject(new Error('aborted'))))
    await service.setDirections(id, [ZH_EN])
    await vi.advanceTimersByTimeAsync(5_100)
    expect(phase()).toBe('running')
    expect(engine.requests.map(({ signal }) => signal.aborted)).toEqual([true, false])
  })

  it('leaves no engine running when a replaced run fails as it is aborted', async () => {
    const id = await running()
    engine.requests[0].signal.addEventListener('abort', () =>
      engine.emit({ type: 'failed', reason: 'connection_lost' }, 0)
    )
    await service.setDirections(id, [ZH_EN])
    await settle()
    expect(phase()).toBe('running')
    await service.stop(id)
    expect(engine.requests.map(({ signal }) => signal.aborted)).toEqual([true, true])
  })

  it.each([
    ['lacks the direction', () => (engine.info = { ...engine.info, languages: [EN_ZH] }), 'language_unsupported'],
    ['is no longer ready', () => (engine.info = { ...engine.info, status: 'needs-key' }), 'key_required']
  ])('carries on unchanged when the engine %s', async (_case, change, reason) => {
    const id = await running()
    change()
    const published = runtime.events.length
    await expect(service.setDirections(id, [ZH_EN])).rejects.toThrow(reason)
    expect(snapshot().state).toMatchObject({ phase: 'running', directions: [EN_ZH] })
    expect(runtime.events).toHaveLength(published)
    expect(service.writeAudio(id, audioAt(0))).toBe(true)
  })

  it('refuses a change while starting, switching or ended, and does nothing for the same directions', async () => {
    const ready = holdRestart()
    const starting = await service.start({ engineId: 'engine', directions: [EN_ZH] })
    if (starting.phase === 'idle') throw new Error('Expected an active session')
    const id = starting.sessionId
    await expect(service.setDirections(id, [ZH_EN])).rejects.toThrow('invalid_request')
    ready.resolve()
    await settle()

    await expect(service.setDirections(id, [EN_ZH])).resolves.toMatchObject({ phase: 'running' })
    expect(engine.requests).toHaveLength(1)

    const both = await Promise.allSettled([
      service.setDirections(id, [ZH_EN]),
      service.setDirections(id, [EN_ZH, ZH_EN])
    ])
    expect(both.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
    await settle()
    expect(snapshot().state).toMatchObject({ phase: 'running', directions: [ZH_EN] })

    await service.stop(id)
    await expect(service.setDirections(id, [EN_ZH])).rejects.toThrow('invalid_request')
  })

  it('marks the audio that arrived while the engine restarted as one gap', async () => {
    const id = await running()
    expect(service.writeAudio(id, audioAt(1_000))).toBe(true)
    const ready = holdRestart()
    await service.setDirections(id, [ZH_EN])
    expect(service.writeAudio(id, audioAt(1_010))).toBe(false)
    await settle()
    expect(service.writeAudio(id, audioAt(1_020))).toBe(false)
    expect(snapshot().gaps).toEqual([])
    ready.resolve()
    await settle()

    expect(service.writeAudio(id, audioAt(1_030))).toBe(true)
    const gap = { fromMs: 1_010, toMs: 1_030, reason: 'direction-change' }
    expect(snapshot().gaps).toEqual([gap])
    expect(runtime.events.slice(-2)).toMatchObject([
      { type: 'gap', gap },
      { type: 'state', state: { phase: 'running' } }
    ])
  })

  it('loses no audio when the engine switches in place', async () => {
    const switched = Promise.withResolvers<void>()
    canSwitchInPlace().mockReturnValueOnce(switched.promise)
    const id = await running()
    await service.setDirections(id, [ZH_EN])
    expect(service.writeAudio(id, audioAt(0))).toBe(true)
    switched.resolve()
    await settle()
    expect(engine.run.write).toHaveBeenCalledOnce()
    expect(snapshot().gaps).toEqual([])
  })

  it.each([true, false])('stays paused without taking audio (in place: %s)', async (inPlace) => {
    if (inPlace) canSwitchInPlace()
    const id = await running()
    service.pause(id)
    await service.setDirections(id, [ZH_EN])
    expect(snapshot().clock.running).toBe(false)
    expect(service.writeAudio(id, audioAt(0))).toBe(false)
    await settle()

    expect(runtime.phases()).toEqual(['starting', 'running', 'paused', 'switching', 'paused'])
    expect(snapshot().state).toMatchObject({ phase: 'paused', reason: 'user', directions: [ZH_EN] })
    expect(snapshot().gaps).toEqual([])
    service.resume(id)
    expect(service.writeAudio(id, audioAt(0))).toBe(true)
  })

  it.each([true, false])('takes no more audio once the screen locks, then pauses (in place: %s)', async (inPlace) => {
    if (inPlace) canSwitchInPlace()
    const id = await running()
    await service.setDirections(id, [ZH_EN])
    runtime.power.emit('lock')
    // Windows count on by themselves until they hear that the clock stopped.
    expect(runtime.events.at(-1)).toMatchObject({ state: { phase: 'switching' }, clock: { running: false } })
    expect(service.writeAudio(id, audioAt(0))).toBe(false)
    await settle()
    expect(snapshot().state).toMatchObject({ phase: 'paused', reason: 'screen-locked' })
    expect(runtime.phases()).toEqual(['starting', 'running', 'switching', 'switching', 'paused'])
    expect(engine.run.write).not.toHaveBeenCalled()
    expect(snapshot().gaps).toEqual([])
  })

  it('stops for good when it is stopped before the old run has finished', async () => {
    const id = await running()
    const finished = Promise.withResolvers<void>()
    engine.run.stop.mockReturnValueOnce(finished.promise)
    await service.setDirections(id, [ZH_EN])
    const stopped = service.stop(id)
    finished.resolve()
    await expect(stopped).resolves.toMatchObject({ phase: 'stopped' })
    await settle()
    expect(engine.run.stop).toHaveBeenCalledOnce()
    expect(engine.requests).toHaveLength(1)
    expect(runtime.phases()).toEqual(['starting', 'running', 'switching', 'stopping', 'stopped'])
  })

  it('stops for good when it is stopped while the engine restarts, and still marks the lost audio', async () => {
    const id = await running()
    const ready = holdRestart()
    await service.setDirections(id, [ZH_EN])
    service.writeAudio(id, audioAt(500))
    await settle()
    expect(engine.requests).toHaveLength(2)
    await expect(service.stop(id)).resolves.toMatchObject({ phase: 'stopped' })
    expect(engine.requests[1].signal.aborted).toBe(true)
    ready.resolve()
    await settle()
    expect(phase()).toBe('stopped')
    expect(snapshot().gaps).toEqual([{ fromMs: 500, toMs: 510, reason: 'direction-change' }])
  })

  it.each([true, false])('fails with its captions when the engine cannot change (in place: %s)', async (inPlace) => {
    if (inPlace) canSwitchInPlace().mockRejectedValueOnce(new Error('private detail'))
    const id = await running()
    engine.emit({ type: 'segment', segment: segment('a', 1, ['Kept.'], { final: true }) })
    if (!inPlace) engine.start = () => Promise.reject(new Error('private detail'))
    await service.setDirections(id, [ZH_EN])
    await settle()
    expect(snapshot().state).toMatchObject({ phase: 'failed', reason: 'engine_failed', engine: { id: 'engine' } })
    expect(captions()).toEqual(['Kept.'])
    expect(other.requests).toHaveLength(0)
    expect(runtime.sleepHolds.size).toBe(0)
  })

  it('names the engine and who receives the audio', async () => {
    engine.info = { ...engine.info, name: 'Fast engine', kind: 'cloud', service: 'Example Cloud' }
    await running()
    const identity = { id: 'engine', name: 'Fast engine', kind: 'cloud', service: 'Example Cloud' }
    expect(snapshot().state).toMatchObject({ engine: identity })
    expect((await service.listEngines()).find(({ id }) => id === 'engine')).toMatchObject(identity)
  })

  it('counts only the time it listens, the same for a window that opens late', async () => {
    const id = await running()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(snapshot().clock).toEqual({ elapsedMs: 5_000, running: true })
    service.pause(id)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(snapshot().clock).toEqual({ elapsedMs: 5_000, running: false })

    service.resume(id)
    engine.emit({ type: 'connection', connected: false })
    await vi.advanceTimersByTimeAsync(2_000)
    const ready = holdRestart()
    await service.setDirections(id, [ZH_EN])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(engine.requests[1].startMs).toBe(7_000)
    ready.resolve()
    await vi.advanceTimersByTimeAsync(500)

    const last = runtime.events.findLast((event) => event.type === 'state')!
    expect(last.clock).toEqual({ elapsedMs: 8_000, running: true })
    expect(snapshot().clock).toEqual({ elapsedMs: last.clock.elapsedMs + 500, running: true })

    await service.stop(id)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(snapshot().clock).toEqual({ elapsedMs: 8_500, running: false })
    await running()
    expect(snapshot().clock).toEqual({ elapsedMs: 0, running: true })
  })

  it('tells the main process about the same states as the windows', async () => {
    const states: InterpretationSessionState[] = []
    service.onStateChanged((state) => states.push(state))
    const id = await running()
    service.pause(id)
    await service.stop(id)
    expect(states).toEqual(runtime.events.flatMap((event) => (event.type === 'state' ? [event.state] : [])))
    expect(states.map((state) => state.phase)).toEqual(['starting', 'running', 'paused', 'stopping', 'stopped'])
  })
})
