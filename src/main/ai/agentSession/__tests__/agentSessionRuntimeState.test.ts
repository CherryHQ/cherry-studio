import { describe, expect, it } from 'vitest'

import type { AgentRuntimeConnection } from '../../runtime/types'
import {
  createAgentSessionRuntimeState,
  getAgentSessionRuntimeCurrentTurn,
  getAgentSessionRuntimeNativeTurn,
  getAgentSessionRuntimeOccupancy,
  getAgentSessionRuntimeReply,
  hasAgentSessionRuntimeBackgroundWork,
  isAgentSessionRuntimeAwaitingBackground,
  isAgentSessionRuntimeBusy,
  transitionAgentSessionRuntime,
  willAgentSessionRuntimeContinue,
  type AgentSessionRuntimeStateEvent
} from '../agentSessionRuntimeState'

type Turn = { id: string }
const first = { id: 'first' }
const second = { id: 'second' }
const connection: AgentRuntimeConnection = {
  events: { async *[Symbol.asyncIterator]() {} },
  reconcile: async () => 'current',
  send: async () => {},
  close: async () => {}
}

function machine(initial: Turn | undefined = first, options?: { holdForBackgroundResults?: boolean }) {
  let state = createAgentSessionRuntimeState<Turn, Turn>(initial, options)
  const send = (event: AgentSessionRuntimeStateEvent<Turn, Turn>) => {
    const next = transitionAgentSessionRuntime(state, event)
    state = next.state
    return next.effects
  }
  return {
    get state() {
      return state
    },
    send,
    open: (turn: Turn) => send({ type: 'turn-stream-opened', turn }),
    finish: (turn: Turn) => send({ type: 'runtime-terminal', turn, outcome: { status: 'success' } }),
    persist: (turn: Turn) => send({ type: 'turn-terminal', turn, status: 'success' }),
    connect: () => {
      send({ type: 'connection-started', attemptId: 'connection' })
      send({ type: 'connection-connected', attemptId: 'connection', connection })
    },
    completeLaunch: () => {
      if (state.launch.kind !== 'idle') send({ type: 'launch-finished', target: state.launch.target })
    }
  }
}

describe('reply ownership and delivery', () => {
  it('keeps the session busy until persistence, then schedules the queued input once', () => {
    const m = machine()
    m.open(first)
    m.send({ type: 'queue-turn', turn: second })
    expect(m.finish(first)).toEqual([{ type: 'settle-turn', turn: first, outcome: { status: 'success' } }])
    expect(isAgentSessionRuntimeBusy(m.state)).toBe(true)
    expect(m.state.launch.kind).toBe('idle')
    expect(m.persist(first)).toEqual([{ type: 'schedule-launch', target: { kind: 'queued-turn' } }])
    expect(m.persist(first)).toEqual([])
    expect(m.state.queue).toEqual([second])
  })

  it.each(['success', 'error', 'paused'] as const)(
    'retains early %s until the reply stream can receive it',
    (status) => {
      const m = machine()
      m.send({ type: 'runtime-terminal', turn: first, outcome: { status } })
      m.finish(first)
      expect(m.open(first)).toEqual([])
      expect(m.send({ type: 'flush-transition', turn: first })).toEqual([
        { type: 'settle-turn', turn: first, outcome: { status } }
      ])
      expect(m.send({ type: 'flush-transition', turn: first })).toEqual([])
    }
  )

  it('settles an interactive reply on foreground completion even with pending background results', () => {
    const m = machine()
    m.connect()
    m.open(first)
    m.send({ type: 'connection-occupancy', occupancy: 'background', active: true, responder: 'interactive' })
    m.send({ type: 'reply-results', turn: first, toolCallIds: ['spawn'] })
    expect(m.finish(first)).toEqual([{ type: 'settle-turn', turn: first, outcome: { status: 'success' } }])
    expect(isAgentSessionRuntimeAwaitingBackground(m.state)).toBe(false)
    m.persist(first)
    expect(m.state.execution.kind).toBe('idle')
    expect(isAgentSessionRuntimeBusy(m.state)).toBe(false)
    expect(hasAgentSessionRuntimeBackgroundWork(m.state)).toBe(true)

    const mUnknown = machine(first)
    mUnknown.connect()
    mUnknown.send({ type: 'connection-occupancy', occupancy: 'background', active: true, responder: 'interactive' })
    mUnknown.send({ type: 'reply-results', turn: first, toolCallIds: undefined })
    mUnknown.finish(first)
    mUnknown.open(first)
    expect(mUnknown.send({ type: 'flush-transition', turn: first })).toEqual([
      { type: 'settle-turn', turn: first, outcome: { status: 'success' } }
    ])
    expect(isAgentSessionRuntimeAwaitingBackground(mUnknown.state)).toBe(false)
  })

  it.each([false, true])('holds background output in the same reply (wake: %s)', (wake) => {
    const m = machine(first, { holdForBackgroundResults: true })
    m.connect()
    m.open(first)
    m.send({ type: 'connection-occupancy', occupancy: 'background', active: true })
    m.send({ type: 'reply-results', turn: first, toolCallIds: ['spawn'] })
    expect(m.finish(first)).toEqual([])
    expect(isAgentSessionRuntimeAwaitingBackground(m.state)).toBe(true)
    expect(
      m
        .send({ type: 'connection-occupancy', occupancy: 'background', active: false })
        .some((effect) => effect.type === 'settle-turn')
    ).toBe(false)
    expect(isAgentSessionRuntimeBusy(m.state)).toBe(true)
    if (wake) {
      m.send({ type: 'background-reply-resumed' })
      expect(getAgentSessionRuntimeNativeTurn(m.state)).toBe(first)
      expect(getAgentSessionRuntimeReply(m.state, first)?.terminal).toBeUndefined()
      m.finish(first)
    }
    expect(m.send({ type: 'reply-results', turn: first, toolCallIds: [] })).toContainEqual({
      type: 'settle-turn',
      turn: first,
      outcome: { status: 'success' }
    })
    m.persist(first)
    expect(isAgentSessionRuntimeBusy(m.state)).toBe(false)
  })

  it('finishes a reply while an unrelated resident command keeps its connection occupied', () => {
    const m = machine()
    m.connect()
    m.open(first)
    m.send({ type: 'connection-occupancy', occupancy: 'background', active: true })
    expect(m.finish(first)).toEqual([{ type: 'settle-turn', turn: first, outcome: { status: 'success' } }])
    m.persist(first)
    expect(isAgentSessionRuntimeBusy(m.state)).toBe(false)
    expect(getAgentSessionRuntimeOccupancy(m.state)?.background).toBeDefined()
  })

  it.each(['error', 'paused'] as const)('replaces held foreground success with %s before settlement', (status) => {
    const m = machine(first, { holdForBackgroundResults: true })
    m.connect()
    m.open(first)
    m.send({ type: 'reply-results', turn: first, toolCallIds: ['spawn'] })
    expect(m.finish(first)).toEqual([])
    expect(m.send({ type: 'runtime-terminal', turn: first, outcome: { status } })).toEqual([
      { type: 'settle-turn', turn: first, outcome: { status } }
    ])
    expect(m.send({ type: 'reply-results', turn: first, toolCallIds: [] })).toEqual([])
    expect(m.finish(first)).toEqual([])
  })

  it('does not treat unknown result attribution as success before the reply stream opens', () => {
    const m = machine(first, { holdForBackgroundResults: true })
    m.send({ type: 'reply-results', turn: first, toolCallIds: undefined })
    m.finish(first)
    m.open(first)
    expect(m.send({ type: 'flush-transition', turn: first })).toEqual([])
    expect(m.send({ type: 'reply-results', turn: first, toolCallIds: [] })).toEqual([
      { type: 'settle-turn', turn: first, outcome: { status: 'success' } }
    ])
  })

  it.each(['error', 'paused'] as const)('does not hold a %s result for background work', (status) => {
    const m = machine(first, { holdForBackgroundResults: true })
    m.connect()
    m.open(first)
    m.send({ type: 'connection-occupancy', occupancy: 'background', active: true })
    m.send({ type: 'reply-results', turn: first, toolCallIds: ['spawn'] })
    expect(m.send({ type: 'runtime-terminal', turn: first, outcome: { status } })).toEqual([
      { type: 'settle-turn', turn: first, outcome: { status } }
    ])
  })

  it.each([false, true])('accepts a steer after the native result (source persisted: %s)', (persisted) => {
    const m = machine()
    m.open(first)
    m.finish(first)
    if (persisted) m.persist(first)
    m.send({ type: 'run-placed', turn: second })
    expect(getAgentSessionRuntimeNativeTurn(m.state)).toBe(second)
    if (!persisted) {
      expect(m.state.launch.kind).toBe('idle')
      m.persist(first)
    }
    expect(m.state.launch).toEqual({ kind: 'scheduled', target: { kind: 'reply', turn: second } })
    expect(getAgentSessionRuntimeReply(m.state, second)?.admission).toBe('admitted')
  })

  it('buffers a newly placed run while the source is still persisting', () => {
    const m = machine()
    m.open(first)
    expect(getAgentSessionRuntimeNativeTurn(m.state)).toBe(first)
    m.send({ type: 'run-placed', turn: second })
    const chunk = { type: 'message-metadata', messageMetadata: { stats: { outputTokens: 1 } } } as const
    m.send({ type: 'buffer-chunk', turn: second, chunk })
    m.finish(second)
    expect(m.state.launch.kind).toBe('idle')
    m.persist(first)
    m.send({ type: 'turn-prepared', turn: second })
    m.open(second)
    expect(m.send({ type: 'flush-transition', turn: second })).toEqual([
      { type: 'deliver-buffer', turn: second, chunks: [chunk] },
      { type: 'settle-turn', turn: second, outcome: { status: 'success' } }
    ])
    expect(m.send({ type: 'flush-transition', turn: second })).toEqual([])
  })

  it.each([false, true])('waits for both native release and reply persistence (release first: %s)', (releaseFirst) => {
    const m = machine()
    m.open(first)
    m.send({ type: 'turn-admitted', turn: first })
    m.send({ type: 'autonomous-turn-started', turn: second, deferCurrentTurn: true })
    expect(m.state.launch.kind).toBe('idle')
    m.send({ type: 'turn-suspended', turn: first })
    m.send({ type: 'turn-prepared', turn: second })
    m.open(second)
    m.completeLaunch()
    m.finish(second)
    if (releaseFirst) m.send({ type: 'autonomous-turn-finished' })
    else m.persist(second)
    expect(getAgentSessionRuntimeCurrentTurn(m.state)).toBe(second)
    if (releaseFirst) m.persist(second)
    else m.send({ type: 'autonomous-turn-finished' })
    expect(getAgentSessionRuntimeCurrentTurn(m.state)).toBe(first)
    expect(getAgentSessionRuntimeReply(m.state, first)?.admission).toBe('admitted')
    expect(m.state.launch).toEqual({ kind: 'scheduled', target: { kind: 'reply', turn: first } })
  })

  // AC4: Durable places queued input inside native work it started on its own.
  it('starts the reply of an input placed during autonomous work after that work persists', () => {
    const third = { id: 'third' }
    const m = machine(undefined)
    m.send({ type: 'autonomous-turn-started', turn: second, deferCurrentTurn: false })
    m.send({ type: 'turn-prepared', turn: second })
    m.open(second)
    m.completeLaunch()

    expect(m.send({ type: 'run-placed', turn: third })).toEqual([
      { type: 'settle-turn', turn: second, outcome: { status: 'success' } }
    ])
    expect(getAgentSessionRuntimeNativeTurn(m.state)).toBe(third)
    m.persist(second)
    expect(m.state.launch).toEqual({ kind: 'scheduled', target: { kind: 'reply', turn: third } })
  })

  it('resumes the deferred user turn when native work places its input', () => {
    const m = machine()
    m.open(first)
    m.send({ type: 'turn-admitted', turn: first })
    m.send({ type: 'autonomous-turn-started', turn: second, deferCurrentTurn: true })
    m.send({ type: 'turn-suspended', turn: first })
    m.send({ type: 'turn-prepared', turn: second })
    m.open(second)
    m.completeLaunch()

    m.send({ type: 'run-placed', turn: first })
    expect(getAgentSessionRuntimeNativeTurn(m.state)).toBe(first)
    m.persist(second)
    expect(m.state.launch).toEqual({ kind: 'scheduled', target: { kind: 'reply', turn: first } })
    expect(getAgentSessionRuntimeReply(m.state, first)?.admission).toBe('admitted')
  })

  // Rolling away from a reply with no stream would leave it unpersisted and block the successor.
  it('keeps output on an autonomous reply that has not opened yet', () => {
    const m = machine(undefined)
    m.send({ type: 'autonomous-turn-started', turn: second, deferCurrentTurn: false })
    m.send({ type: 'run-placed', turn: { id: 'third' } })
    expect(getAgentSessionRuntimeNativeTurn(m.state)).toBe(second)
  })

  it('keeps a failed autonomous reply as fact owner until release and retries its own preparation', () => {
    const m = machine()
    m.send({ type: 'autonomous-turn-started', turn: second, deferCurrentTurn: true })
    m.send({ type: 'turn-suspended', turn: first })
    m.send({
      type: 'reply-delivery-failed',
      turn: second,
      error: { name: 'Error', message: 'disk unavailable', stack: null }
    })
    m.completeLaunch()
    m.finish(second)
    expect(getAgentSessionRuntimeNativeTurn(m.state)).toBe(second)
    expect(m.state.launch.kind).toBe('idle')
    const chunk = { type: 'message-metadata', messageMetadata: { stats: { outputTokens: 2 } } } as const
    m.send({ type: 'buffer-chunk', turn: second, chunk })
    m.send({ type: 'autonomous-turn-finished' })
    expect(m.state.launch).toEqual({ kind: 'scheduled', target: { kind: 'reply', turn: second } })
    expect(getAgentSessionRuntimeReply(m.state, second)?.buffer).toEqual([chunk])
    expect(getAgentSessionRuntimeReply(m.state, first)?.buffer).toEqual([])
  })

  it('retains a repeatedly failed reply without an automatic retry loop', () => {
    const m = machine()
    m.send({ type: 'autonomous-turn-started', turn: second, deferCurrentTurn: true })
    m.send({ type: 'turn-suspended', turn: first })
    m.send({
      type: 'reply-delivery-failed',
      turn: second,
      error: { name: 'Error', message: 'disk unavailable', stack: null }
    })
    m.completeLaunch()
    m.send({ type: 'autonomous-turn-finished' })
    m.send({
      type: 'reply-delivery-failed',
      turn: second,
      error: { name: 'Error', message: 'still unavailable', stack: null }
    })
    m.completeLaunch()
    expect(m.state.launch.kind).toBe('idle')
    expect(getAgentSessionRuntimeReply(m.state, second)).toMatchObject({
      delivery: { kind: 'failed' },
      deliveryFailure: { error: { name: 'Error', message: 'still unavailable', stack: null } }
    })
    expect(isAgentSessionRuntimeBusy(m.state)).toBe(true)
  })

  it('routes an admitted deferred reply after native release before its stream reopens', () => {
    const m = machine()
    m.send({ type: 'turn-admitted', turn: first })
    m.send({ type: 'autonomous-turn-started', turn: second, deferCurrentTurn: true })
    m.send({ type: 'turn-suspended', turn: first })
    m.finish(second)
    m.send({ type: 'autonomous-turn-finished' })
    expect(getAgentSessionRuntimeNativeTurn(m.state)).toBe(first)
    const chunk = { type: 'message-metadata', messageMetadata: { stats: { outputTokens: 3 } } } as const
    m.send({ type: 'buffer-chunk', turn: first, chunk })
    m.finish(first)
    m.persist(second)
    m.completeLaunch()
    m.open(first)
    expect(m.send({ type: 'flush-transition', turn: first })).toEqual([
      { type: 'deliver-buffer', turn: first, chunks: [chunk] },
      { type: 'settle-turn', turn: first, outcome: { status: 'success' } }
    ])
  })

  it('does not mistake preparation failure for native completion when release arrives first', () => {
    const m = machine()
    m.send({ type: 'turn-admitted', turn: first })
    m.send({ type: 'autonomous-turn-started', turn: second, deferCurrentTurn: true })
    m.send({ type: 'turn-suspended', turn: first })
    m.send({
      type: 'reply-delivery-failed',
      turn: second,
      error: { name: 'Error', message: 'disk unavailable', stack: null }
    })
    m.completeLaunch()
    m.send({ type: 'autonomous-turn-finished' })
    expect(getAgentSessionRuntimeNativeTurn(m.state)).toBe(second)
    m.finish(second)
    expect(getAgentSessionRuntimeNativeTurn(m.state)).toBe(first)
  })

  it('ignores stale preparation and terminal results after a new reply starts', () => {
    const m = machine()
    m.persist(first)
    m.send({ type: 'begin-turn', turn: second })
    m.send({ type: 'reply-delivery-failed', turn: first, error: { name: 'Error', message: 'late', stack: null } })
    m.persist(first)
    m.finish(first)
    expect(getAgentSessionRuntimeCurrentTurn(m.state)).toBe(second)
    expect(getAgentSessionRuntimeReply(m.state, second)?.delivery.kind).toBe('attaching')
    expect(getAgentSessionRuntimeReply(m.state, second)?.terminal).toBeUndefined()
  })

  it('preserves a running launch until its own completion even when another reply becomes ready', () => {
    const m = machine()
    m.send({ type: 'autonomous-turn-started', turn: second, deferCurrentTurn: true })
    m.send({ type: 'turn-suspended', turn: first })
    const launch = m.state.launch
    if (launch.kind !== 'scheduled') throw new Error('Expected scheduled launch')
    m.send({ type: 'launch-started', target: launch.target })
    m.send({ type: 'autonomous-turn-finished' })
    m.persist(second)
    expect(m.state.launch).toEqual({ kind: 'running', target: launch.target })
    m.completeLaunch()
    expect(m.state.launch).toEqual({ kind: 'scheduled', target: { kind: 'reply', turn: first } })
  })

  it('keeps suppressed launches represented and resumes exactly the same target', () => {
    const m = machine()
    m.send({ type: 'queue-turn', turn: second })
    m.persist(first)
    const launch = m.state.launch
    if (launch.kind !== 'scheduled') throw new Error('Expected scheduled launch')
    m.send({ type: 'launch-suppressed', target: launch.target })
    expect(isAgentSessionRuntimeBusy(m.state)).toBe(true)
    expect(m.send({ type: 'launch-resumed' })).toEqual([{ type: 'schedule-launch', target: launch.target }])
    expect(m.send({ type: 'launch-resumed' })).toEqual([])
  })

  it('releases occupancy with its connection and ignores stale detach callbacks', () => {
    const m = machine(undefined)
    m.connect()
    m.send({ type: 'connection-occupancy', occupancy: 'background', active: true })
    m.send({ type: 'connection-occupancy', occupancy: 'compaction', active: true })
    const newer = { ...connection }
    m.send({ type: 'connection-disconnected', connection: newer })
    expect(getAgentSessionRuntimeOccupancy(m.state)?.compaction).toBe(true)
    expect(m.send({ type: 'connection-disconnected', connection })).toContainEqual({ type: 'compaction-interrupted' })
    expect(getAgentSessionRuntimeOccupancy(m.state)).toBeUndefined()
  })

  it('does not hold a topic for an autonomous reply without a successor once launch is complete', () => {
    const m = machine(undefined)
    m.send({ type: 'autonomous-turn-started', turn: second, deferCurrentTurn: false })
    m.send({ type: 'turn-prepared', turn: second })
    m.open(second)
    m.completeLaunch()
    expect(willAgentSessionRuntimeContinue(m.state)).toBe(false)
  })
})
