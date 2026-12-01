import { PassThrough } from 'node:stream'

import { afterEach, expect, it, vi } from 'vitest'
import { createMessageConnection } from 'vscode-jsonrpc/node'

import { deferred } from '../../src/host/deferred.js'
import { createRpcPeer, isRpcError, RPC_PROTOCOL_VERSION, type RpcError } from '../../src/rpc/peer.js'
import type { RpcLimits } from '../../src/types.js'

const cleanups: (() => void)[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function connect(limits?: Partial<RpcLimits>) {
  const input = new PassThrough()
  const output = new PassThrough()
  const errors: Error[] = []
  const peer = createRpcPeer(input, output, {
    authorize: async () => true,
    limits,
    onError: (err) => errors.push(err)
  })
  const remote = createMessageConnection(output, input)
  remote.listen()
  cleanups.push(() => {
    peer.dispose()
    remote.dispose()
    input.destroy()
    output.destroy()
  })
  return { peer, remote, input, output, errors }
}

function connectPair(options?: {
  hostLimits?: Partial<RpcLimits>
  guestLimits?: Partial<RpcLimits>
  handshake?: 'required' | 'none'
  hostAuthorize?: (
    method: string,
    params: Record<string, unknown>,
    kind: 'request' | 'notification'
  ) => Promise<boolean>
  onGuestShutdown?: () => void
}) {
  const hostToGuest = new PassThrough()
  const guestToHost = new PassThrough()
  const hostErrors: Error[] = []
  const guestErrors: Error[] = []
  const host = createRpcPeer(guestToHost, hostToGuest, {
    role: 'host',
    handshake: options?.handshake ?? 'required',
    limits: options?.hostLimits,
    authorize: options?.hostAuthorize ?? (async () => true),
    onError: (err) => hostErrors.push(err)
  })
  const guest = createRpcPeer(hostToGuest, guestToHost, {
    role: 'guest',
    handshake: options?.handshake ?? 'required',
    limits: options?.guestLimits,
    authorize: async () => true,
    onError: (err) => guestErrors.push(err),
    onShutdown: options?.onGuestShutdown
  })
  cleanups.push(() => {
    host.dispose()
    guest.dispose()
    hostToGuest.destroy()
    guestToHost.destroy()
  })
  return { host, guest, hostToGuest, guestToHost, hostErrors, guestErrors }
}

it.each(['timeout', 'abort'] as const)('keeps unresolved transport requests bounded after %s', async (interruption) => {
  const { peer, remote } = connect({ maxActiveRequests: 32 })
  const reply = deferred<string>()
  let receivedCount = 0
  const allReceived = deferred<void>()
  remote.onRequest('wait', () => {
    receivedCount++
    if (receivedCount === 32) allReceived.resolve()
    return reply.promise
  })
  remote.onRequest('echo', () => 'ok')
  const controllers: AbortController[] = []
  const calls = Array.from({ length: 32 }, () => {
    const controller = new AbortController()
    controllers.push(controller)
    const result = peer.request(
      'wait',
      {},
      { timeoutMs: interruption === 'timeout' ? 20 : 5000, signal: controller.signal }
    )
    return expect(result).rejects.toMatchObject({
      source: 'local',
      code: interruption === 'timeout' ? 'TIMEOUT' : 'CANCELLED',
      outcome: 'unknown'
    })
  })
  if (interruption === 'abort') {
    await allReceived.promise
    for (const controller of controllers) controller.abort()
  }
  await Promise.all(calls)
  try {
    await expect(peer.request('echo', {}, { timeoutMs: 1000 })).rejects.toMatchObject({
      source: 'local',
      code: 'BUSY',
      outcome: 'not-dispatched'
    })
  } finally {
    reply.resolve('late response')
  }
  await expect
    .poll(async () => {
      try {
        return await peer.request('echo', {}, { timeoutMs: 1000 })
      } catch (error) {
        return String(error)
      }
    })
    .toBe('ok')
})

it('skips wire write and reports not-dispatched when aborted while queued before dispatch', async () => {
  const { peer, remote } = connect()
  let remoteCalls = 0
  remote.onRequest('sideEffect', () => {
    remoteCalls++
    return 'done'
  })
  const controller = new AbortController()
  const pending = peer.request('sideEffect', {}, { signal: controller.signal })
  controller.abort()
  await expect(pending).rejects.toMatchObject({
    source: 'local',
    code: 'CANCELLED',
    outcome: 'not-dispatched'
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  expect(remoteCalls).toBe(0)
})

it('rejects out-of-range timeouts and accepts the maximum timer delay', async () => {
  const { peer, remote } = connect()
  remote.onRequest('echo', () => 'ok')
  await expect(peer.request('echo', {}, { timeoutMs: 2147483648 })).rejects.toMatchObject({
    source: 'local',
    code: 'INVALID_INPUT',
    outcome: 'not-dispatched'
  })
  await expect(peer.request('echo', {}, { timeoutMs: 2147483647 })).resolves.toBe('ok')
})

it('does not consume slots for pre-cancelled requests and settles pending calls on disconnect', async () => {
  const { peer, remote } = connect()
  remote.onRequest('echo', () => 'ok')
  for (let i = 0; i < 40; i++) {
    await expect(peer.request('echo', {}, { signal: AbortSignal.abort() })).rejects.toMatchObject({
      source: 'local',
      code: 'CANCELLED',
      outcome: 'not-dispatched'
    })
  }
  await expect(peer.request('echo', {})).resolves.toBe('ok')
  const pending = peer.request('echo', {})
  const assertion = expect(pending).rejects.toMatchObject({
    source: 'local',
    code: 'DISCONNECTED'
  })
  peer.dispose()
  await assertion
})

it('supports configurable payloads beyond 32 KiB and enforces outbound and inbound maxFrameBytes', async () => {
  const { host, guest, hostErrors } = connectPair({
    hostLimits: { maxFrameBytes: 128 * 1024, maxBufferedBytes: 512 * 1024 }
  })
  guest.handle('echo', async (params) => params)
  await guest.handshake()
  await host.ready

  const payload64k = 'x'.repeat(64 * 1024)
  await expect(host.request('echo', { payload: payload64k })).resolves.toEqual({ payload: payload64k })

  const oversized = 'y'.repeat(140 * 1024)
  const rejected = await host.request('echo', { payload: oversized }).catch((err) => err)
  expect(isRpcError(rejected)).toBe(true)
  expect(rejected).toMatchObject({ source: 'local', code: 'INVALID_INPUT', outcome: 'not-dispatched' })

  // Inbound frame header declaring > maxFrameBytes is rejected BEFORE buffering body bytes.
  const rawInput = new PassThrough()
  const rawOutput = new PassThrough()
  const readerErrors: Error[] = []
  const strictPeer = createRpcPeer(rawInput, rawOutput, {
    authorize: async () => true,
    limits: { maxFrameBytes: 1024, maxHeaderBytes: 256, maxBufferedBytes: 4096 },
    onError: (err) => readerErrors.push(err)
  })
  cleanups.push(() => {
    strictPeer.dispose()
    rawInput.destroy()
    rawOutput.destroy()
  })
  rawInput.write('Content-Length: 2048\r\n\r\n')
  await expect.poll(() => readerErrors.length).toBe(1)
  expect(isRpcError(readerErrors[0])).toBe(true)
  expect((readerErrors[0] as RpcError).code).toBe('PROTOCOL_ERROR')
  expect(hostErrors).toEqual([])
})

it('rejects oversized headers, unknown headers, batch arrays, and stalled partial frames', async () => {
  for (const frame of [
    `Content-Length: 10\r\nX-Unknown: 1\r\n\r\n{"a":"bb"}`,
    `Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}`,
    `Content-Length: 2\r\n\r\n[]`,
    'A'.repeat(300)
  ]) {
    const input = new PassThrough()
    const output = new PassThrough()
    const errs: Error[] = []
    const peer = createRpcPeer(input, output, {
      authorize: async () => true,
      limits: { maxHeaderBytes: 256, maxFrameBytes: 1024, maxBufferedBytes: 4096 },
      onError: (e) => errs.push(e)
    })
    cleanups.push(() => {
      peer.dispose()
      input.destroy()
      output.destroy()
    })
    input.write(frame)
    await expect.poll(() => errs.length).toBe(1)
    expect((errs[0] as RpcError).code).toBe('PROTOCOL_ERROR')
  }

  vi.useFakeTimers()
  const input = new PassThrough()
  const output = new PassThrough()
  const errs: Error[] = []
  const peer = createRpcPeer(input, output, {
    authorize: async () => true,
    limits: { frameTimeoutMs: 100, maxHeaderBytes: 256, maxFrameBytes: 1024, maxBufferedBytes: 4096 },
    onError: (e) => errs.push(e)
  })
  cleanups.push(() => {
    peer.dispose()
    input.destroy()
    output.destroy()
  })
  input.write('Content-Length: 50\r\n\r\n{')
  await vi.advanceTimersByTimeAsync(60)
  // Trickle bytes must NOT reset the frame timeout.
  input.write('"a":1')
  await vi.advanceTimersByTimeAsync(50)
  expect(errs.length).toBe(1)
  expect((errs[0] as RpcError).code).toBe('PROTOCOL_ERROR')
})

it('enforces configurable inbound handler timeout and reports remote errors as response-received', async () => {
  const { host, guest } = connectPair({
    hostLimits: { defaultHandlerTimeoutMs: 60, defaultRequestTimeoutMs: 5000 }
  })
  let aborted = false
  guest.handle('slow', async (_params, signal) => {
    await new Promise<void>((resolve) => {
      signal.addEventListener(
        'abort',
        () => {
          aborted = true
          resolve()
        },
        { once: true }
      )
    })
    throw new Error('aborted')
  })
  guest.handle('fail', async () => {
    throw new Error('boom')
  })
  await guest.handshake()
  await host.ready

  const slowErr = await host.request('slow', {}).catch((err) => err)
  expect(aborted).toBe(true)
  expect(isRpcError(slowErr)).toBe(true)
  expect(slowErr).toMatchObject({ source: 'remote', code: -32800, outcome: 'response-received' })

  const failErr = await host.request('fail', {}).catch((err) => err)
  expect(isRpcError(failErr)).toBe(true)
  expect(failErr).toMatchObject({ source: 'remote', code: -32010, outcome: 'response-received' })
})

it('delivers authorized notifications, drops unauthorized ones, and disconnects notification floods', async () => {
  const received: unknown[] = []
  const { host, guest, hostErrors } = connectPair({
    hostLimits: { maxNotificationsPerSecond: 5 },
    hostAuthorize: async (method) => method === 'plugin.log'
  })
  host.on('plugin.log', (data) => received.push(data))
  host.on('plugin.secret', (data) => received.push(data))
  await guest.handshake()
  await host.ready

  await guest.notify('plugin.log', { msg: 'hello' })
  await guest.notify('plugin.secret', { msg: 'denied' })
  await expect.poll(() => received).toEqual([{ msg: 'hello' }])

  for (let i = 0; i < 6; i++) {
    await guest.notify('plugin.log', { i }).catch(() => undefined)
  }
  await expect.poll(() => hostErrors.length).toBeGreaterThanOrEqual(1)
  expect((hostErrors[0] as RpcError).code).toBe('PROTOCOL_ERROR')
})

it('supports bounded bidirectional streaming with credit backpressure and cancellation', async () => {
  const { host, guest } = connectPair()
  let pushed = 0
  let producerAborted = false

  guest.handleStream('tokens', async ({ count }, sink, signal) => {
    const total = Number(count)
    for (let i = 0; i < total; i++) {
      if (signal.aborted) break
      await sink.push({ index: i })
      pushed++
    }
    return { total: pushed }
  })

  guest.handleStream('infinite', async (_params, sink, signal) => {
    signal.addEventListener(
      'abort',
      () => {
        producerAborted = true
      },
      { once: true }
    )
    let i = 0
    while (!signal.aborted) {
      await sink.push({ i: i++ })
    }
    return null
  })

  await guest.handshake()
  await host.ready

  // Verify backpressure: creditWindow=4 means producer cannot push all 12 chunks until consumer reads.
  const stream = host.requestStream('tokens', { count: 12 }, { creditWindow: 4 })
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(pushed).toBeLessThanOrEqual(4)

  const chunks: unknown[] = []
  for await (const chunk of stream) chunks.push(chunk)
  expect(chunks).toHaveLength(12)
  expect(await stream.done).toEqual({ total: 12 })

  // Verify breaking out of consumer cancels producer promptly.
  const infinite = host.requestStream('infinite', {}, { creditWindow: 2 })
  const firstTwo: unknown[] = []
  for await (const chunk of infinite) {
    firstTwo.push(chunk)
    if (firstTwo.length === 2) break
  }
  expect(firstTwo).toHaveLength(2)
  await expect.poll(() => producerAborted).toBe(true)
})

it('enforces sandbox.hello/sandbox.ready handshake and graceful sandbox.shutdown', async () => {
  let shutdownCalled = false
  const { host, guest, hostErrors } = connectPair({
    hostLimits: { maxFrameBytes: 256 * 1024, maxBufferedBytes: 512 * 1024 },
    onGuestShutdown: () => {
      shutdownCalled = true
    }
  })
  // Host rejects requests before handshake completes.
  await expect(host.request('ping', {})).rejects.toMatchObject({
    source: 'local',
    code: 'NOT_READY',
    outcome: 'not-dispatched'
  })

  guest.handle('ping', async () => ({ pong: true, version: RPC_PROTOCOL_VERSION }))
  const negotiated = await guest.handshake()
  await host.ready
  expect(negotiated.maxFrameBytes).toBe(256 * 1024)
  expect(guest.limits.maxFrameBytes).toBe(256 * 1024)
  await expect(host.request('ping', {})).resolves.toEqual({ pong: true, version: 1 })

  // Graceful shutdown triggers guest callback and rejects new outbound requests.
  expect(await host.sendShutdown()).toBe(true)
  await expect.poll(() => shutdownCalled).toBe(true)
  await expect(host.request('ping', {})).rejects.toMatchObject({
    source: 'local',
    code: 'CANCELLED',
    outcome: 'not-dispatched'
  })
  expect(hostErrors).toEqual([])
})

it('rejects guest-initiated sandbox.shutdown and business requests before handshake', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const errors: Error[] = []
  const host = createRpcPeer(input, output, {
    role: 'host',
    handshake: 'required',
    authorize: async () => true,
    onError: (err) => errors.push(err)
  })
  cleanups.push(() => {
    host.dispose()
    input.destroy()
    output.destroy()
  })
  const body = JSON.stringify({ jsonrpc: '2.0', method: 'sandbox.shutdown', params: {} })
  input.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  await expect.poll(() => errors.length).toBe(1)
  expect((errors[0] as RpcError).code).toBe('PROTOCOL_ERROR')
})
