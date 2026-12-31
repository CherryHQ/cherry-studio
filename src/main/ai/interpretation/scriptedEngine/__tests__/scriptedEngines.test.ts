import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import type { CaptionSegment, InterpretationSessionEvent, InterpretationSnapshot } from '@shared/ai/interpretation'

import { EN_ZH, installRuntime, ZH_EN } from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'

/** What a caption window does: start from a snapshot and apply only newer events. */
function follow(snapshot: InterpretationSnapshot, events: readonly InterpretationSessionEvent[]) {
  const segments = new Map(snapshot.segments.map((item) => [item.id, item]))
  const gaps = [...snapshot.gaps]
  let { state } = snapshot
  for (const event of events.filter(({ sequence }) => sequence > snapshot.sequence)) {
    if (event.type === 'segment') segments.set(event.segment.id, event.segment)
    if (event.type === 'gap') gaps.push(event.gap)
    if (event.type === 'state') state = event.state
  }
  return { state, segments: [...segments.values()], gaps }
}

const text = ({ settled, tentative }: CaptionSegment['source']) => settled + tentative

describe('scripted engines through the session service', () => {
  let service: InterpretationSessionService
  let runtime: ReturnType<typeof installRuntime>

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    BaseService.resetInstances()
    runtime = installRuntime({ VoiceSessionService: () => ({ reserveAudio: async () => ({ dispose: () => {} }) }) })
    service = new InterpretationSessionService()
    await service._doInit()
  })

  afterEach(async () => {
    await service._doStop()
    vi.useRealTimers()
  })

  async function start(engineId: string, directions = [ZH_EN, EN_ZH]) {
    const state = await service.start({ engineId, directions })
    if (state.phase === 'idle') throw new Error('Expected an active session')
    await vi.advanceTimersByTimeAsync(1_000)
    return state.sessionId
  }

  const segmentEvents = () => runtime.events.flatMap((event) => (event.type === 'segment' ? [event.segment] : []))

  it('replays corrections, changes of speaker, noise and silence', async () => {
    await start('scripted-local')
    await vi.advanceTimersByTimeAsync(60_000)

    const updates = segmentEvents()
    const first = updates.filter(({ id }) => id === updates[0].id)
    expect(first.some(({ source }) => text(source).includes('画园'))).toBe(true)
    expect(first.at(-1)).toMatchObject({
      final: true,
      source: { settled: '大家好，今天我们聊聊社区花园的开放日。', tentative: '' },
      translation: { tentative: '' }
    })
    expect(new Set(updates.map(({ speaker }) => speaker?.id)).size).toBeGreaterThan(1)

    const next = updates.findIndex(({ id }) => id !== updates[0].id)
    expect(updates.slice(next).some(({ id }) => id === updates[0].id)).toBe(true)

    const heard = new Set(runtime.events.flatMap((event) => (event.type === 'listening' ? [event.listening] : [])))
    expect(heard).toEqual(new Set(['speech', 'silence', 'noise', 'no-signal']))
  })

  it('reports a connection gap that covers no captions, then carries on', async () => {
    await start('scripted-cloud')
    await vi.advanceTimersByTimeAsync(40_000)

    expect(runtime.phases().slice(0, 4)).toEqual(['starting', 'running', 'reconnecting', 'running'])
    const [gap] = service.getSnapshot().gaps
    expect(gap.toMs - gap.fromMs).toBe(5_000)
    const { segments } = service.getSnapshot()
    expect(segments.some(({ startMs }) => startMs >= gap.toMs)).toBe(true)
    expect(segments.every(({ startMs, endMs = startMs }) => endMs <= gap.fromMs || startMs >= gap.toMs)).toBe(true)
  })

  it('fails in the middle of a translation and keeps what was said', async () => {
    await start('scripted-failure')
    await vi.advanceTimersByTimeAsync(20_000)

    const { state, segments } = service.getSnapshot()
    expect(state).toMatchObject({ phase: 'failed', reason: 'engine_failed' })
    expect(segments.at(-1)).toMatchObject({ final: false, source: { settled: '大约三百人。' } })
  })

  it('reports a dead microphone again after a pause', async () => {
    const id = await start('scripted-local')
    const listening = () => service.getSnapshot().listening
    for (let step = 0; step < 120 && listening() !== 'no-signal'; step++) await vi.advanceTimersByTimeAsync(500)
    expect(listening()).toBe('no-signal')

    service.pause(id)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(listening()).toBeUndefined()
    service.resume(id)
    await vi.advanceTimersByTimeAsync(0)
    expect(listening()).toBe('no-signal')
  })

  it('keeps going past five minutes with every caption accepted', async () => {
    const id = await start('scripted-local')
    const chunk = { startFrame: 16_000 * 301, samples: new Float32Array(1_600) }
    await vi.advanceTimersByTimeAsync(11 * 60_000)

    expect(service.getSnapshot().state.phase).toBe('running')
    expect(service.writeAudio(id, chunk)).toBe(true)
    const { segments } = service.getSnapshot()
    expect(segments.at(-1)!.startMs).toBeGreaterThan(10 * 60_000)
    expect(segments.slice(0, -2).every(({ final }) => final)).toBe(true)
    const starts = segments.map(({ startMs }) => startMs)
    expect(starts).toEqual([...starts].sort((a, b) => a - b))
  })

  it.each(['scripted-local', 'scripted-cloud'])(
    'lets a window that opens at any moment of %s end with the same transcript as one that was there from the start',
    async (engineId) => {
      const content = ({ state, segments, gaps }: InterpretationSnapshot) => ({ state, segments, gaps })
      const early = service.getSnapshot()
      const id = await start(engineId)
      const snapshots: InterpretationSnapshot[] = []
      for (let elapsed = 0; elapsed < 40_000; elapsed += 500) {
        await vi.advanceTimersByTimeAsync(500)
        const snapshot = service.getSnapshot()
        expect(snapshot.sequence).toBe(runtime.events.at(-1)!.sequence)
        expect(content(snapshot)).toEqual(follow(early, runtime.events))
        snapshots.push(snapshot)
      }
      expect(snapshots.some(({ segments }) => segments.some(({ final }) => !final))).toBe(true)
      const stopped = service.stop(id)
      await vi.advanceTimersByTimeAsync(1_000)
      await stopped

      const complete = content(service.getSnapshot())
      expect(complete.state.phase).toBe('stopped')
      for (const snapshot of snapshots) expect(follow(snapshot, runtime.events)).toEqual(complete)
    }
  )

  it('settles the open sentence on pause and stop, and holds the clock while paused', async () => {
    const id = await start('scripted-local')
    await vi.advanceTimersByTimeAsync(1_500)
    service.pause(id)
    await vi.advanceTimersByTimeAsync(0)
    const [paused] = service.getSnapshot().segments
    expect(paused).toMatchObject({ final: true, source: { tentative: '' }, translation: { tentative: '' } })
    const published = runtime.events.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(runtime.events).toHaveLength(published)

    service.resume(id)
    await vi.advanceTimersByTimeAsync(4_000)
    const { segments } = service.getSnapshot()
    expect(segments[0]).toEqual(paused)
    expect(segments[1].startMs).toBeLessThan(10_000)

    const stopped = service.stop(id)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(stopped).resolves.toMatchObject({ phase: 'stopped' })
    expect(service.getSnapshot().segments.every(({ final }) => final)).toBe(true)
  })

  it.each(['scripted-local', 'scripted-cloud'])('carries on in the new direction with %s', async (engineId) => {
    const id = await start(engineId)
    await vi.advanceTimersByTimeAsync(3_000)
    const before = service.getSnapshot().segments
    await service.setDirections(id, [EN_ZH])
    await vi.advanceTimersByTimeAsync(20_000)

    const { state, segments } = service.getSnapshot()
    expect(state).toMatchObject({ phase: 'running', directions: [EN_ZH] })
    expect(segments.slice(0, before.length).map(({ id: segmentId }) => segmentId)).toEqual(
      before.map((item) => item.id)
    )
    expect(segments[before.length - 1].final).toBe(true)
    const after = segments.slice(before.length)
    expect(new Set(after.map(({ source }) => source.lang))).toEqual(new Set(['en']))
    expect(after[0].startMs).toBeGreaterThanOrEqual(before.at(-1)!.startMs)
  })

  it('reports the gap so far when it is stopped while disconnected', async () => {
    const id = await start('scripted-cloud')
    while (service.getSnapshot().state.phase !== 'reconnecting') await vi.advanceTimersByTimeAsync(100)
    await vi.advanceTimersByTimeAsync(2_000)
    const stopped = service.stop(id)
    await vi.advanceTimersByTimeAsync(1_000)
    await stopped
    const { gaps } = service.getSnapshot()
    expect(gaps).toMatchObject([{ reason: 'connection-lost' }])
    expect(gaps[0].toMs - gaps[0].fromMs).toBeGreaterThanOrEqual(2_000)
    expect(gaps[0].toMs - gaps[0].fromMs).toBeLessThan(2_500)
  })

  it('interprets one way when only one direction was requested', async () => {
    await start('scripted-local', [EN_ZH])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(new Set(segmentEvents().map(({ source }) => source.lang))).toEqual(new Set(['en']))
  })
})
