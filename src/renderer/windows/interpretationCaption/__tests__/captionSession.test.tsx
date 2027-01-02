import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { InterpretationSessionEvent, InterpretationSnapshot } from '@shared/ai/interpretation'

import { captionIpc, CLOCK, segment, SESSION, snapshot, stateOf } from './captionFixtures'

vi.mock('@renderer/ipc', async () => (await import('./captionFixtures')).captionIpc.module)

const { useCaptionSession } = await import('../captionSession')

const visible = (session: InterpretationSnapshot | undefined) =>
  session && {
    sequence: session.sequence,
    phase: session.state.phase,
    texts: session.segments.map(({ source }) => source.settled + source.tentative),
    speakers: session.segments.map(({ speaker }) => speaker?.number),
    gaps: session.gaps,
    listening: session.listening
  }

describe('useCaptionSession', () => {
  beforeEach(() => captionIpc.reset())

  const GAP = { fromMs: 1, toMs: 2, reason: 'connection-lost' } as const
  const SPEAKER = { id: 'voice-1', number: 1, match: 'none' } as const
  const EVENTS = (
    [
      { type: 'state', state: stateOf('starting'), clock: CLOCK },
      { type: 'state', state: stateOf('running'), clock: CLOCK },
      { type: 'segment', segment: segment('a', 1, 'Hel') },
      { type: 'gap', gap: GAP },
      { type: 'segment', segment: segment('b', 1, 'Second') },
      { type: 'segment', segment: segment('a', 2, 'Hello') },
      { type: 'speaker', speaker: SPEAKER, segmentIds: ['a'] },
      { type: 'listening', listening: 'speech' },
      { type: 'listening', listening: 'silence' }
    ] as const
  ).map((body, index) => ({ ...body, sequence: index + 1, sessionId: SESSION })) as InterpretationSessionEvent[]
  const END = {
    sequence: 9,
    phase: 'running',
    texts: ['Hello', 'Second'],
    speakers: [1, undefined],
    gaps: [GAP],
    listening: 'silence'
  }

  it('shows the same session to a window that opens late, whichever way snapshot and events overlap', async () => {
    const reply = Promise.withResolvers<InterpretationSnapshot>()
    captionIpc.answer('ai.interpretation.session.get_snapshot', () => reply.promise)
    const { result } = renderHook(() => useCaptionSession())
    // Events 3 to 6 arrive before the snapshot, which was taken after event 5 and so contains three of them.
    for (const event of EVENTS.slice(2, 6)) act(() => captionIpc.emit('ai.interpretation.session_event', event))
    await act(async () =>
      reply.resolve(
        snapshot('running', {
          sequence: 5,
          segments: [segment('a', 1, 'Hel'), segment('b', 1, 'Second')],
          gaps: [GAP]
        })
      )
    )
    await waitFor(() => expect(result.current).toBeDefined())
    for (const event of EVENTS.slice(6)) act(() => captionIpc.emit('ai.interpretation.session_event', event))

    expect(visible(result.current)).toEqual(END)
  })

  it('ignores an older revision and starts empty for the next session', async () => {
    captionIpc.answer('ai.interpretation.session.get_snapshot', async () =>
      snapshot('running', { sequence: 5, segments: [segment('a', 3, 'Newest')] })
    )
    const { result } = renderHook(() => useCaptionSession())
    await waitFor(() => expect(result.current).toBeDefined())

    const emit = (event: object) =>
      act(() => captionIpc.emit('ai.interpretation.session_event', { sessionId: SESSION, ...event }))
    emit({ sequence: 6, type: 'segment', segment: segment('a', 2, 'Older') })
    expect(visible(result.current)).toMatchObject({ sequence: 6, texts: ['Newest'] })

    emit({ sequence: 7, type: 'state', state: stateOf('switching'), clock: CLOCK })
    expect(visible(result.current)).toMatchObject({ phase: 'switching', texts: ['Newest'] })

    emit({ sequence: 8, type: 'state', state: stateOf('starting'), clock: CLOCK })
    expect(visible(result.current)).toMatchObject({ phase: 'starting', texts: [], gaps: [] })
  })

  it('forgets the text when it is cleared, and still knows how the session ended', async () => {
    captionIpc.answer('ai.interpretation.session.get_snapshot', async () =>
      snapshot('stopped', { sequence: 5, segments: [segment('a', 3, 'Secret', { final: true })], gaps: [GAP] })
    )
    const { result } = renderHook(() => useCaptionSession())
    await waitFor(() => expect(visible(result.current)).toMatchObject({ texts: ['Secret'], gaps: [GAP] }))

    act(() => captionIpc.emit('ai.interpretation.session_event', { sequence: 6, sessionId: SESSION, type: 'cleared' }))
    expect(visible(result.current)).toEqual({ sequence: 6, phase: 'stopped', texts: [], speakers: [], gaps: [] })
  })
})
