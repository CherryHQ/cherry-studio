import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'

import { mockMainLoggerService as logger } from '@test-mocks/MainLoggerService'
import { afterEach, expect, it, vi } from 'vitest'

import type * as RelayClient from '@cherrystudio/relay-client'
import {
  accessGrantProtocols,
  defaultRelayLimits,
  encodeAccessGrant,
  encodeAccessGrantPayload,
  relaySubprotocol,
  targetKeyDomain
} from '@cherrystudio/relay-protocol'

const state = vi.hoisted(() => ({ sockets: [] as any[], attach: vi.fn() }))
vi.mock('@cherrystudio/relay-client', async (importOriginal) => ({
  ...(await importOriginal<typeof RelayClient>()),
  attachRelayStream: state.attach
}))
vi.mock('ws', () => ({
  default: class extends EventEmitter {
    static OPEN = 1
    readyState = 1
    bufferedAmount = 0
    sent: any[] = []
    terminate = vi.fn(() => {
      this.readyState = 3
      this.emit('close')
    })
    ping = vi.fn()
    constructor(
      readonly url: string,
      readonly protocols: string[]
    ) {
      super()
      state.sockets.push(this)
    }
    get protocol() {
      return this.protocols.includes(relaySubprotocol) ? relaySubprotocol : ''
    }
    send(value: string) {
      this.sent.push(JSON.parse(value))
    }
  }
}))

import { type OfficialRelayRoute, RelayAdmissionError } from '../relayAdmission'
import { maintainRelayConnection } from '../relayConnection'

const hostKey = 'a'.repeat(64)
const targetId = createHash('sha256')
  .update(targetKeyDomain + hostKey)
  .digest('hex')
const offer = (sessionId: string) => ({
  v: 1,
  type: 'offer',
  sessionId,
  ownerEpoch: 'epoch',
  limits: defaultRelayLimits,
  ticket: 'b'.repeat(64),
  expiresInMs: 10_000
})
const deliver = (socket: any, value: unknown) => socket.emit('message', Buffer.from(JSON.stringify(value)), false)
const log = Object.assign(() => {}, { enabled: false, trace() {}, error() {}, newScope: () => log })
const operations: { abort: AbortController; promise: Promise<void> }[] = []
function start() {
  const abort = new AbortController()
  const onStatus = vi.fn()
  const onStream = vi.fn()
  const promise = maintainRelayConnection({
    origin: 'https://relay.example.com',
    hostKey,
    signal: abort.signal,
    log,
    onStatus,
    onStream
  })
  operations.push({ abort, promise })
  const socket = state.sockets.at(-1)
  socket.emit('open')
  deliver(socket, { v: 1, type: 'probe', nonce: 'a'.repeat(32) })
  expect(socket.sent.at(-1)).toEqual({ v: 1, type: 'probe_ack', nonce: 'a'.repeat(32) })
  socket.sent.pop()
  deliver(socket, { v: 1, type: 'listening', targetId, ownerEpoch: 'epoch' })
  return { abort, promise, socket, onStatus, onStream }
}
afterEach(async () => {
  for (const operation of operations) operation.abort.abort()
  await Promise.all(operations.splice(0).map((operation) => operation.promise))
  state.sockets.length = 0
  state.attach.mockReset()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('reports a silent close and recovery without logging the peer reason', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(0)
  logger.warn.mockClear()
  logger.info.mockClear()
  const run = start()
  now.mockReturnValue(12_000)
  run.socket.emit('close', 1012, Buffer.from('private peer text'))
  await vi.waitFor(() =>
    expect(logger.warn).toHaveBeenCalledWith(
      'Relay listener disconnected',
      expect.objectContaining({ reason: 'socket_closed', closeCode: 1012, connectedMs: 12000, retryAfterMs: 1000 })
    )
  )
  expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('private peer text')
  now.mockReturnValue(13_500)
  await vi.waitFor(() => expect(state.sockets).toHaveLength(2), { timeout: 2500 })
  const next = state.sockets[1]
  next.emit('open')
  deliver(next, { v: 1, type: 'listening', targetId, ownerEpoch: 'new' })
  expect(logger.info).toHaveBeenCalledWith('Relay listener recovered', { retries: 1, downtimeMs: 1500 })
  run.abort.abort()
  await run.promise
  expect(logger.info).toHaveBeenCalledWith('Relay listener stopped', { reason: 'cancelled' })
  expect(logger.warn).toHaveBeenCalledTimes(1)
})

it.each(['RESOURCE_EXHAUSTED', 'TARGET_BUSY', 'RELAY_UNAVAILABLE', 'CANCELLED', 'STALLED'])(
  'retains the known server close reason %s in diagnostics',
  async (closeReason) => {
    logger.warn.mockClear()
    const run = start()
    run.socket.emit('close', 1008, Buffer.from(closeReason))
    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ closeCode: 1008, closeReason })
      )
    )
    expect(run.onStatus).toHaveBeenLastCalledWith('unavailable', expect.anything())
  }
)

it.each(['', 'RESOURCE_EXHAUSTED private-token', 'TARGET_BUSY\nprivate-path', 'UNKNOWN_REASON'])(
  'omits unrecognized peer close text from diagnostics (%j)',
  async (closeReason) => {
    logger.warn.mockClear()
    const run = start()
    run.socket.emit('close', 1008, Buffer.from(closeReason))
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalled())
    const diagnostics = logger.warn.mock.calls[0][1]
    expect(diagnostics).toMatchObject({ closeCode: 1008 })
    expect(diagnostics).not.toHaveProperty('closeReason')
    if (closeReason) expect(JSON.stringify(diagnostics)).not.toContain(closeReason)
  }
)

it('answers DO transport receipts after admission without opening a data session', () => {
  const run = start()
  expect(run.socket.protocols).toEqual([])
  deliver(run.socket, { v: 1, type: 'probe', nonce: 'b'.repeat(32) })
  expect(run.socket.sent.at(-1)).toEqual({ v: 1, type: 'probe_ack', nonce: 'b'.repeat(32) })
  expect(state.attach).not.toHaveBeenCalled()
  expect(run.socket.terminate).not.toHaveBeenCalled()
})

const origin = 'https://cherry-studio-relay.cherryai.com'
const makeGrant = (sub: string) =>
  encodeAccessGrant(encodeAccessGrantPayload({ v: 1, aud: origin, exp: 2_000_000_000, sub }), new Uint8Array(64))

function startOfficial(official: OfficialRelayRoute) {
  const abort = new AbortController()
  const onStatus = vi.fn()
  const promise = maintainRelayConnection({
    origin,
    official,
    hostKey,
    signal: abort.signal,
    log,
    onStatus,
    onStream: vi.fn()
  })
  operations.push({ abort, promise })
  return { onStatus, promise, abort }
}

it('reconnects with a new grant after both listener upgrades are refused', async () => {
  let generation = 0
  const { onStatus } = startOfficial({
    origin,
    getAccessGrant: async () => makeGrant(String(generation)),
    invalidateAccessGrant: () => {
      generation++
    }
  })
  for (const index of [0, 1]) {
    await vi.waitFor(() => expect(state.sockets).toHaveLength(index + 1))
    state.sockets[index].emit('unexpected-response', null, { statusCode: 401, resume: vi.fn() })
  }
  await vi.waitFor(() => expect(onStatus).toHaveBeenLastCalledWith('unavailable', { origin, targetId }))
  await vi.waitFor(() => expect(state.sockets).toHaveLength(3), { timeout: 2500 })
  const listener = state.sockets[2]
  expect(listener.protocols).toEqual(accessGrantProtocols(makeGrant('2')))
  listener.emit('open')
  deliver(listener, { v: 1, type: 'listening', targetId, ownerEpoch: 'epoch' })
  expect(onStatus).toHaveBeenLastCalledWith('connected', { origin, targetId })
})

it.each(['sign_in_required', 'entitlement_required'] as const)('stops retrying on %s', async (status) => {
  const { onStatus, promise } = startOfficial({
    origin,
    getAccessGrant: async () => {
      throw new RelayAdmissionError(status)
    },
    invalidateAccessGrant: vi.fn()
  })
  await promise
  expect(onStatus).toHaveBeenLastCalledWith(status, { origin, targetId })
})

it('refreshes a refused official listener once and forwards the fresh grant on attach', async () => {
  const firstGrant = makeGrant('first')
  const freshGrant = makeGrant('fresh')
  let grant = firstGrant
  const official: OfficialRelayRoute = {
    origin,
    getAccessGrant: async () => grant,
    invalidateAccessGrant: () => {
      grant = freshGrant
    }
  }
  const { onStatus } = startOfficial(official)
  await vi.waitFor(() => expect(state.sockets).toHaveLength(1))
  const first = state.sockets[0]
  expect(first.protocols).toEqual(accessGrantProtocols(firstGrant))
  first.emit('unexpected-response', null, { statusCode: 401, resume: vi.fn() })
  await vi.waitFor(() => expect(state.sockets).toHaveLength(2))
  const listener = state.sockets[1]
  expect(listener.protocols).toEqual(accessGrantProtocols(freshGrant))
  listener.emit('open')
  deliver(listener, { v: 1, type: 'listening', targetId, ownerEpoch: 'epoch' })
  state.attach.mockImplementation(async (_offer, options) => {
    options.createSocket(`${origin.replace('https:', 'wss:')}/v1/relay`, accessGrantProtocols(options.accessGrant))
    return { status: 'closed', abort: vi.fn() }
  })
  deliver(listener, offer('official'))
  await vi.waitFor(() => expect(state.sockets).toHaveLength(3))
  expect(state.sockets[2].url).toBe(listener.url)
  expect(state.sockets[2].protocols).toEqual(accessGrantProtocols(freshGrant))
  expect(onStatus).toHaveBeenLastCalledWith('connected', { origin, targetId })
})

it('cancels waiting attaches on listener loss while ready streams survive until configuration cancellation', async () => {
  const signals: AbortSignal[] = []
  const stream = new EventTarget() as EventTarget & { status: string; abort: ReturnType<typeof vi.fn> }
  stream.status = 'open'
  stream.abort = vi.fn()
  state.attach.mockImplementationOnce((_offer, options) => {
    signals.push(options.signal)
    return Promise.resolve(stream)
  })
  state.attach.mockImplementationOnce((_offer, options) => {
    signals.push(options.signal)
    return new Promise((_resolve, reject) =>
      options.signal.addEventListener('abort', () => reject(new Error('aborted')))
    )
  })
  const run = start()
  expect(run.socket.sent).toEqual([{ v: 1, type: 'listen', hostKey }])
  deliver(run.socket, offer('ready'))
  await vi.waitFor(() => expect(run.onStream).toHaveBeenCalledWith(stream))
  deliver(run.socket, offer('waiting'))
  run.socket.emit('close')
  expect(signals.map((signal) => signal.aborted)).toEqual([false, true])
  run.abort.abort()
  expect(signals.every((signal) => signal.aborted)).toBe(true)
})

it('rejects another owner epoch without opening a data connection', async () => {
  const run = start()
  deliver(run.socket, { ...offer('wrong'), ownerEpoch: 'other' })
  expect(state.attach).not.toHaveBeenCalled()
  expect(run.socket.terminate).toHaveBeenCalledTimes(1)
})

it('caps pending attaches and releases them on cancellation', async () => {
  const signals: AbortSignal[] = []
  state.attach.mockImplementation((_offer, options) => {
    signals.push(options.signal)
    return new Promise((_resolve, reject) =>
      options.signal.addEventListener('abort', () => reject(new Error('aborted')))
    )
  })
  const run = start()
  for (let index = 0; index < 33; index++) deliver(run.socket, offer(`session-${index}`))
  expect(state.attach).toHaveBeenCalledTimes(32)
  expect(run.socket.sent.at(-1)).toEqual({ v: 1, type: 'cancel', sessionId: 'session-32' })
  run.abort.abort()
  expect(signals.every((signal) => signal.aborted)).toBe(true)
})

it('does not hand a stream that closed immediately after ready to the session owner', async () => {
  const stream = { status: 'closed', abort: vi.fn() }
  state.attach.mockResolvedValue(stream)
  const run = start()
  deliver(run.socket, offer('closed'))
  await vi.waitFor(() => expect(stream.abort).toHaveBeenCalledTimes(1))
  expect(run.onStream).not.toHaveBeenCalled()
})
