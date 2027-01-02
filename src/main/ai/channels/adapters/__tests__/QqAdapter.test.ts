import { EventEmitter } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

const mockNetFetch = vi.fn()
vi.mock('electron', () => ({
  app: { getPath: () => '/mock/userData', getLocale: () => 'en-US' },
  net: { fetch: (...args: unknown[]) => mockNetFetch(...args) }
}))

vi.mock('ws', () => {
  const Ctor = vi.fn()
  Object.assign(Ctor, { OPEN: 1, CONNECTING: 0, CLOSED: 3, CLOSING: 2 })
  return { default: Ctor, WebSocket: Ctor }
})

import WebSocket from 'ws'

import { createQqAdapter } from '../qq/QqAdapter'
import { connectWithRuntime } from './connectWithRuntime'

function mockBinaryResponse(buf: Buffer, contentType = 'image/png'): Response {
  return new Response(new Uint8Array(buf), { status: 200, headers: { 'content-type': contentType } })
}

function mockOkJson(): Response {
  return {
    ok: true,
    status: 200,
    text: () => Promise.resolve('{}'),
    json: () => Promise.resolve({})
  } as unknown as Response
}

// PNG signature followed by an empty IDAT chunk: the smallest layout file-type sniffs as image/png.
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0x49, 0x44, 0x41, 0x54, 0, 0, 0, 0
])

function groupMessage(id: string, groupOpenid = 'g1', content = 'hi'): any {
  return {
    id,
    author: { member_openid: 'm1', id: 'a1', username: 'u' },
    content,
    timestamp: '',
    group_openid: groupOpenid
  }
}

function createAdapter(): any {
  return createQqAdapter({
    channelId: 'ch-qq-1',
    channelType: 'qq',
    agentId: 'agent-1',
    channelConfig: { app_id: 'app', client_secret: 'sec', allowed_chat_ids: [] }
  })
}

class FakeWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN
  send = vi.fn()
  close = vi.fn(() => {
    this.readyState = WebSocket.CLOSING
  })
}

function mockGatewayStartupFetch() {
  mockNetFetch.mockImplementation(async (url: string) => {
    if (url.includes('getAppAccessToken')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok', expires_in: 7200 })
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ url: 'wss://gateway.qq.test' })
    }
  })
}

describe('QqAdapter connection lifecycle', () => {
  beforeEach(() => {
    mockNetFetch.mockReset()
    vi.mocked(WebSocket).mockReset()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('replaces a stalled handshake even when the gateway sent HELLO', async () => {
    vi.useFakeTimers()
    mockGatewayStartupFetch()
    const stalled = new FakeWebSocket()
    vi.mocked(WebSocket)
      .mockImplementationOnce(function () {
        return stalled as unknown as WebSocket
      })
      .mockImplementation(function () {
        return new FakeWebSocket() as unknown as WebSocket
      })
    const adapter = createAdapter()
    await connectWithRuntime(adapter)
    stalled.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } })))
    await vi.advanceTimersByTimeAsync(31_000)
    expect(stalled.close).toHaveBeenCalledOnce()
    expect(WebSocket).toHaveBeenCalledTimes(2)
    expect(adapter.connected).toBe(false)
  })

  it('stops when the app credentials are rejected during token exchange', async () => {
    vi.useFakeTimers()
    mockNetFetch.mockResolvedValue(new Response(null, { status: 401 }))
    await connectWithRuntime(createAdapter())
    await vi.advanceTimersByTimeAsync(600_000)
    expect(mockNetFetch).toHaveBeenCalledOnce()
  })

  it('aborts a stalled startup request when disconnected', async () => {
    let startupSignal: AbortSignal | undefined
    let rejectStartup!: (error: Error) => void
    mockNetFetch.mockImplementation((_url: string, init?: RequestInit) => {
      startupSignal = init?.signal ?? undefined
      return new Promise((_resolve, reject) => {
        rejectStartup = reject
        startupSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    const adapter = createAdapter()

    const connecting = adapter.connect()
    await vi.waitFor(() => expect(mockNetFetch).toHaveBeenCalled())

    const observedSignal = startupSignal
    await adapter.disconnect()
    if (!observedSignal) rejectStartup(new Error('test cleanup'))
    await expect(connecting).resolves.toBeUndefined()
    expect(observedSignal).toBeInstanceOf(AbortSignal)
  })

  it('ignores late close events from a retired socket after OP_RECONNECT', async () => {
    vi.useFakeTimers()
    mockGatewayStartupFetch()
    const sockets: FakeWebSocket[] = []
    vi.mocked(WebSocket).mockImplementation(function WebSocketMock() {
      const ws = new FakeWebSocket()
      sockets.push(ws)
      return ws as unknown as WebSocket
    })

    const adapter = createAdapter()
    await connectWithRuntime(adapter)
    expect(sockets).toHaveLength(1)
    const ws1 = sockets[0]

    ws1.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } })))
    ws1.emit(
      'message',
      Buffer.from(
        JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-1', user: { id: '1', username: 'bot' } } })
      )
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.connected).toBe(true)

    ws1.emit('message', Buffer.from(JSON.stringify({ op: 7 })))
    await vi.advanceTimersByTimeAsync(1_000)

    expect(sockets).toHaveLength(2)
    const ws2 = sockets[1]
    ws2.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } })))
    ws2.emit('message', Buffer.from(JSON.stringify({ op: 0, s: 2, t: 'RESUMED', d: {} })))
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.connected).toBe(true)

    // Delayed TCP close from the retired first socket must not tear down ws2.
    ws1.readyState = WebSocket.CLOSED
    ws1.emit('close', 1000, Buffer.from('normal closure'))
    expect(adapter.connected).toBe(true)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(sockets).toHaveLength(2)
    expect(ws2.close).not.toHaveBeenCalled()

    await adapter.disconnect()
  })

  it('does not leak a duplicate reconnect timer when OP_INVALID_SESSION is followed by socket close', async () => {
    vi.useFakeTimers()
    mockGatewayStartupFetch()
    const sockets: FakeWebSocket[] = []
    vi.mocked(WebSocket).mockImplementation(function WebSocketMock() {
      const ws = new FakeWebSocket()
      sockets.push(ws)
      return ws as unknown as WebSocket
    })

    const adapter = createAdapter()
    await connectWithRuntime(adapter)
    const ws1 = sockets[0]

    ws1.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } })))
    ws1.emit(
      'message',
      Buffer.from(
        JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-1', user: { id: '1', username: 'bot' } } })
      )
    )
    await vi.advanceTimersByTimeAsync(0)

    ws1.emit('message', Buffer.from(JSON.stringify({ op: 9 })))
    ws1.readyState = WebSocket.CLOSED
    ws1.emit('close', 4009, Buffer.from('invalid session'))

    await vi.advanceTimersByTimeAsync(1_000)
    expect(sockets).toHaveLength(2)
    const ws2 = sockets[1]
    ws2.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } })))
    ws2.emit(
      'message',
      Buffer.from(
        JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-2', user: { id: '1', username: 'bot' } } })
      )
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.connected).toBe(true)

    // No leaked second reconnect timer should fire and replace ws2.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sockets).toHaveLength(2)
    expect(ws2.close).not.toHaveBeenCalled()

    await adapter.disconnect()
  })

  it.each([
    { rejection: 'INVALID_SESSION', outcome: 'rejected' },
    { rejection: 'INVALID_SESSION', outcome: 'silent' },
    { rejection: 'INVALID_SESSION', outcome: 'ready' },
    { rejection: 4006, outcome: 'ready' },
    { rejection: 4007, outcome: 'silent' }
  ])(
    'identifies once after RESUME fails with $rejection when the new socket is $outcome',
    async ({ rejection, outcome }) => {
      vi.useFakeTimers()
      mockGatewayStartupFetch()
      const sockets: FakeWebSocket[] = []
      vi.mocked(WebSocket).mockImplementation(function () {
        const ws = new FakeWebSocket()
        sockets.push(ws)
        return ws as unknown as WebSocket
      })
      const hello = Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
      const invalid = Buffer.from(JSON.stringify({ op: 9 }))
      const ready = (session: string) =>
        Buffer.from(
          JSON.stringify({
            op: 0,
            s: 1,
            t: 'READY',
            d: { session_id: session, user: { id: '1', username: 'bot' } }
          })
        )
      const adapter = createAdapter()
      await connectWithRuntime(adapter)
      sockets[0].emit('message', ready('old'))
      mockNetFetch.mockRejectedValue(new Error('offline'))
      sockets[0].emit('close', 4009, Buffer.from('connection expired'))
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      mockGatewayStartupFetch()
      await vi.advanceTimersToNextTimerAsync()
      const resume = sockets[1]
      resume.emit('message', hello)
      await vi.advanceTimersByTimeAsync(25_000)
      expect(JSON.parse(resume.send.mock.calls[0][0]).op).toBe(6)

      if (typeof rejection === 'number') {
        resume.emit('close', rejection, Buffer.from('session rejected'))
      } else {
        resume.emit('message', invalid)
        resume.emit('close', 4009, Buffer.from('stale close'))
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(sockets).toHaveLength(3)
      const fresh = sockets[2]
      fresh.emit('message', hello)
      await vi.advanceTimersByTimeAsync(0)
      expect(JSON.parse(fresh.send.mock.calls[0][0]).op).toBe(2)
      if (outcome === 'ready') {
        fresh.emit('message', ready('new'))
        await vi.advanceTimersByTimeAsync(30_000)
        expect(adapter.connected).toBe(true)
        expect(sockets).toHaveLength(3)
        fresh.emit('close', 1006, Buffer.from('dropped'))
        await vi.advanceTimersByTimeAsync(1_000)
        // No HELLO or RESUME on this socket. An unsolicited rejection must respect backoff.
        sockets[3].emit('message', invalid)
        await vi.advanceTimersByTimeAsync(1)
        expect(sockets).toHaveLength(4)
        return
      }
      if (outcome === 'rejected') fresh.emit('message', invalid)
      else await vi.advanceTimersByTimeAsync(5_000)
      expect(fresh.close).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1)
      expect(sockets).toHaveLength(3)
      await vi.advanceTimersToNextTimerAsync()
      expect(sockets).toHaveLength(4)
    }
  )

  it('replaces any existing heartbeat interval on repeated OP_HELLO frames', async () => {
    vi.useFakeTimers()
    mockGatewayStartupFetch()
    const sockets: FakeWebSocket[] = []
    vi.mocked(WebSocket).mockImplementation(function WebSocketMock() {
      const ws = new FakeWebSocket()
      sockets.push(ws)
      return ws as unknown as WebSocket
    })

    const adapter = createAdapter()
    await adapter.connect()
    const ws = sockets[0]

    ws.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 1_000 } })))
    ws.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 1_000 } })))
    await vi.advanceTimersByTimeAsync(0)
    ws.send.mockClear()

    await vi.advanceTimersByTimeAsync(1_000)
    const heartbeats = ws.send.mock.calls.map(([raw]) => JSON.parse(String(raw))).filter((payload) => payload.op === 1)
    expect(heartbeats).toHaveLength(1)

    await adapter.disconnect()
  })

  it('aborts an in-flight reconnect fetch on disconnect() and abortConnect()', async () => {
    vi.useFakeTimers()
    mockGatewayStartupFetch()
    const sockets: FakeWebSocket[] = []
    vi.mocked(WebSocket).mockImplementation(function WebSocketMock() {
      const ws = new FakeWebSocket()
      sockets.push(ws)
      return ws as unknown as WebSocket
    })

    const adapter1 = createAdapter()
    try {
      await connectWithRuntime(adapter1)
      const ws1 = sockets[0]
      ws1.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } })))
      ws1.emit(
        'message',
        Buffer.from(
          JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-1', user: { id: '1', username: 'bot' } } })
        )
      )
      await vi.advanceTimersByTimeAsync(0)

      let tokenSignal: AbortSignal | undefined
      let gatewaySignal: AbortSignal | undefined
      mockNetFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes('getAppAccessToken')) {
          tokenSignal = init?.signal ?? undefined
          return {
            ok: true,
            status: 200,
            json: async () => ({ access_token: 'tok-re', expires_in: 7200 })
          }
        }
        gatewaySignal = init?.signal ?? undefined
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true }
          )
        })
      })

      ws1.readyState = WebSocket.CLOSED
      ws1.emit('close', 1006, Buffer.from('drop'))
      await vi.advanceTimersByTimeAsync(1_000)

      expect(tokenSignal).toBeInstanceOf(AbortSignal)
      expect(gatewaySignal).toBeInstanceOf(AbortSignal)
      expect(gatewaySignal!.aborted).toBe(false)

      const logSpy = vi.fn()
      adapter1.on('log', logSpy)
      await adapter1.disconnect()
      await vi.advanceTimersByTimeAsync(0)

      expect(gatewaySignal!.aborted).toBe(true)
      expect(logSpy).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }))
      expect(vi.getTimerCount()).toBe(0)
      expect(sockets).toHaveLength(1)
    } finally {
      await adapter1.disconnect()
    }

    mockGatewayStartupFetch()
    const adapter2 = createAdapter()
    try {
      await connectWithRuntime(adapter2)
      const ws2 = sockets[1]
      ws2.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } })))
      ws2.emit(
        'message',
        Buffer.from(
          JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-2', user: { id: '1', username: 'bot' } } })
        )
      )
      await vi.advanceTimersByTimeAsync(0)

      let capturedSignal: AbortSignal | undefined
      mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
        if (url.includes('getAppAccessToken')) {
          capturedSignal = init?.signal ?? undefined
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
              { once: true }
            )
          })
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ url: 'wss://gateway.qq.test' })
        })
      })

      ws2.readyState = WebSocket.CLOSED
      ws2.emit('close', 1006, Buffer.from('drop'))
      await vi.advanceTimersByTimeAsync(1_000)

      expect(capturedSignal).toBeInstanceOf(AbortSignal)
      expect(capturedSignal!.aborted).toBe(false)

      const logSpy = vi.fn()
      adapter2.on('log', logSpy)
      adapter2.abortConnect()
      await vi.advanceTimersByTimeAsync(0)

      expect(capturedSignal!.aborted).toBe(true)
      expect(logSpy).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }))
      expect(vi.getTimerCount()).toBe(0)
      expect(sockets).toHaveLength(2)
    } finally {
      await adapter2.disconnect()
    }
  })

  it('allows a fresh connect() after disconnect() while an earlier reconnect fetch is still unsettled and keeps a newer reconnect abortable', async () => {
    vi.useFakeTimers()
    mockGatewayStartupFetch()
    const sockets: FakeWebSocket[] = []
    vi.mocked(WebSocket).mockImplementation(function WebSocketMock() {
      const ws = new FakeWebSocket()
      sockets.push(ws)
      return ws as unknown as WebSocket
    })

    const adapter = createAdapter()
    try {
      await adapter.connect()
      const ws1 = sockets[0]
      ws1.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } })))
      ws1.emit(
        'message',
        Buffer.from(
          JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-1', user: { id: '1', username: 'bot' } } })
        )
      )
      await vi.advanceTimersByTimeAsync(0)

      let staleSignal: AbortSignal | undefined
      let resolveStaleGateway!: (value: Response) => void
      mockNetFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes('getAppAccessToken')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ access_token: 'tok-stale', expires_in: 7200 })
          }
        }
        staleSignal = init?.signal ?? undefined
        return new Promise<Response>((resolve) => {
          resolveStaleGateway = resolve
        })
      })

      ws1.readyState = WebSocket.CLOSED
      ws1.emit('close', 1006, Buffer.from('drop'))
      void adapter.reconnect()
      await vi.advanceTimersByTimeAsync(0)

      expect(staleSignal).toBeInstanceOf(AbortSignal)
      expect(staleSignal!.aborted).toBe(false)

      await adapter.disconnect()
      expect(staleSignal!.aborted).toBe(true)

      mockGatewayStartupFetch()
      await adapter.connect()
      expect(sockets).toHaveLength(2)
      const ws2 = sockets[1]
      ws2.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } })))
      ws2.emit(
        'message',
        Buffer.from(
          JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-2', user: { id: '1', username: 'bot' } } })
        )
      )
      await vi.advanceTimersByTimeAsync(0)

      let signal2: AbortSignal | undefined
      mockNetFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes('getAppAccessToken')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ access_token: 'tok-2', expires_in: 7200 })
          }
        }
        signal2 = init?.signal ?? undefined
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true }
          )
        })
      })

      ws2.readyState = WebSocket.CLOSED
      ws2.emit('close', 1006, Buffer.from('drop-2'))
      void adapter.reconnect()
      await vi.advanceTimersByTimeAsync(0)

      expect(signal2).toBeInstanceOf(AbortSignal)
      expect(signal2!.aborted).toBe(false)

      const logSpy = vi.fn()
      adapter.on('log', logSpy)
      resolveStaleGateway({
        ok: true,
        status: 200,
        json: async () => ({ url: 'wss://stale.qq.test' })
      } as unknown as Response)
      await vi.advanceTimersByTimeAsync(0)

      expect(sockets).toHaveLength(2)

      await adapter.disconnect()
      await vi.advanceTimersByTimeAsync(0)

      expect(signal2!.aborted).toBe(true)
      expect(logSpy).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }))
      expect(vi.getTimerCount()).toBe(0)
      expect(sockets).toHaveLength(2)
    } finally {
      await adapter.disconnect()
    }
  })

  it('continues retrying unavailable gateways and resets after a stable RESUMED', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    mockGatewayStartupFetch()
    const sockets: FakeWebSocket[] = []
    vi.mocked(WebSocket).mockImplementation(function WebSocketMock() {
      const ws = new FakeWebSocket()
      sockets.push(ws)
      return ws as unknown as WebSocket
    })

    const adapter = createAdapter()
    const statusEvents: Array<{ connected: boolean; error?: string }> = []
    adapter.on('statusChange', (event: { connected: boolean; error?: string }) =>
      statusEvents.push({ connected: event.connected, error: event.error })
    )

    try {
      const runtime = await connectWithRuntime(adapter)
      const ws1 = sockets[0]
      ws1.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } })))
      ws1.emit(
        'message',
        Buffer.from(
          JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-1', user: { id: '1', username: 'bot' } } })
        )
      )
      await vi.advanceTimersByTimeAsync(0)

      await vi.advanceTimersByTimeAsync(35_000)

      let failCount = 0
      mockNetFetch.mockImplementation(() => {
        failCount++
        return Promise.reject(new Error('gateway unavailable'))
      })

      ws1.readyState = WebSocket.CLOSED
      ws1.emit('close', 1006, Buffer.from('drop'))

      await vi.advanceTimersByTimeAsync(1_000)
      expect(failCount).toBe(1)

      await vi.advanceTimersByTimeAsync(1_000)
      expect(failCount).toBe(1)

      await vi.advanceTimersByTimeAsync(1_000)
      expect(failCount).toBe(2)

      await vi.advanceTimersByTimeAsync(105 * 60_000)
      expect(failCount).toBeGreaterThan(9)
      expect(statusEvents.at(-1)).toEqual({ connected: false, error: 'gateway unavailable' })

      mockGatewayStartupFetch()
      runtime.retryNow()
      await runtime.flush()
      expect(sockets).toHaveLength(2)
      const ws2 = sockets[1]
      ws2.emit('message', Buffer.from(JSON.stringify({ op: 0, s: 2, t: 'RESUMED', d: {} })))
      await vi.advanceTimersByTimeAsync(30_000)
      expect(adapter.connected).toBe(true)
      ws2.readyState = WebSocket.CLOSED
      ws2.emit('close', 1006, Buffer.from('drop-after-resume'))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(sockets).toHaveLength(3)
    } finally {
      await adapter.disconnect()
    }
  })

  it('backs off across rapid resumes and identifies afresh after the third short connection', async () => {
    vi.useFakeTimers()
    mockGatewayStartupFetch()
    const sockets: FakeWebSocket[] = []
    vi.mocked(WebSocket).mockImplementation(function WebSocketMock() {
      const ws = new FakeWebSocket()
      sockets.push(ws)
      return ws as unknown as WebSocket
    })

    await connectWithRuntime(createAdapter())
    for (const [index, delay] of [1_000, 2_000, 4_000, 8_000].entries()) {
      const socket = sockets[index]
      socket.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            op: 0,
            s: index + 1,
            t: index === 0 || index === 3 ? 'READY' : 'RESUMED',
            d: { session_id: 'sess-1', user: { id: '1', username: 'bot' } }
          })
        )
      )
      socket.emit('close', 1006, Buffer.from('drop'))
      await vi.advanceTimersByTimeAsync(delay * 0.9 - 1)
      expect(sockets).toHaveLength(index + 1)
      await vi.advanceTimersByTimeAsync(delay * 0.1 + 1)
      const next = sockets[index + 1]
      next.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } })))
      await vi.advanceTimersByTimeAsync(0)
      expect(JSON.parse(next.send.mock.calls[0][0]).op).toBe(index === 2 ? 2 : 6)
    }
  })

  it('preserves sessionId across failed HTTP reconnect fetches after a single rapid disconnect', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    mockGatewayStartupFetch()
    const sockets: FakeWebSocket[] = []
    vi.mocked(WebSocket).mockImplementation(function WebSocketMock() {
      const ws = new FakeWebSocket()
      sockets.push(ws)
      return ws as unknown as WebSocket
    })

    const adapter = createAdapter()
    try {
      await connectWithRuntime(adapter)
      const ws1 = sockets[0]
      ws1.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } })))
      ws1.emit(
        'message',
        Buffer.from(
          JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-1', user: { id: '1', username: 'bot' } } })
        )
      )
      await vi.advanceTimersByTimeAsync(0)

      await vi.advanceTimersByTimeAsync(5_000)
      mockNetFetch.mockImplementation(() => Promise.reject(new Error('network error')))

      ws1.readyState = WebSocket.CLOSED
      ws1.emit('close', 1006, Buffer.from('drop'))

      await vi.advanceTimersByTimeAsync(1_000)
      await vi.advanceTimersByTimeAsync(2_000)
      await vi.advanceTimersByTimeAsync(5_000)

      mockGatewayStartupFetch()
      await vi.advanceTimersByTimeAsync(10_000)

      expect(sockets).toHaveLength(2)
      const ws2 = sockets[1]
      ws2.emit('message', Buffer.from(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } })))
      await vi.advanceTimersByTimeAsync(0)

      const firstSent = JSON.parse(String(ws2.send.mock.calls[0][0]))
      expect(firstSent).toEqual({
        op: 6,
        d: { token: 'QQBot tok', session_id: 'sess-1', seq: 1 }
      })
    } finally {
      await adapter.disconnect()
    }
  })
})

describe('QqAdapter.downloadAttachments', () => {
  beforeEach(() => mockNetFetch.mockReset())
  afterEach(() => vi.restoreAllMocks())

  it('rejects an SSRF target before any (token-bearing) fetch (C8)', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')

    const result = await adapter.downloadAttachments([
      { url: 'http://169.254.169.254/latest/meta-data/', content_type: 'image/png', filename: 'meta' }
    ])

    expect(result).toEqual({ hasDroppedAttachments: true })
    expect(mockNetFetch).not.toHaveBeenCalled()
  })

  it('downloads a public attachment URL', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    mockNetFetch.mockResolvedValue(mockBinaryResponse(PNG_BYTES, 'image/png'))

    const result = await adapter.downloadAttachments([
      { url: 'https://gchat.qpic.cn/a.png', content_type: 'image/png', filename: 'a.png' }
    ])

    expect(result.images).toHaveLength(1)
    expect(mockNetFetch).toHaveBeenCalled()
  })

  it.each([
    { kind: 'images', first: PNG_BYTES, second: Buffer.concat([PNG_BYTES, Buffer.from('second')]) },
    { kind: 'files', first: Buffer.from('first report'), second: Buffer.from('second report') }
  ])('preserves the order of $kind when the second download finishes first', async ({ kind, first, second }) => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    mockNetFetch
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve))
        return mockBinaryResponse(first)
      })
      .mockResolvedValueOnce(mockBinaryResponse(second))

    const result = await adapter.downloadAttachments([
      { url: 'https://gchat.qpic.cn/first', filename: 'report' },
      { url: 'https://gchat.qpic.cn/second', filename: 'report' }
    ])

    expect(result[kind]).toMatchObject([{ data: first.toString('base64') }, { data: second.toString('base64') }])
  })

  it('routes a ZIP declared as image/png to files under its sniffed type', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    const zipBytes = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64)])
    mockNetFetch.mockResolvedValue(mockBinaryResponse(zipBytes, 'image/png'))

    const result = await adapter.downloadAttachments([
      { url: 'https://gchat.qpic.cn/a.png', content_type: 'image/png', filename: 'a.png' }
    ])

    expect(result.images).toBeUndefined()
    expect(result.files).toEqual([expect.objectContaining({ filename: 'a.png', media_type: 'application/zip' })])
  })

  it('routes PNG bytes declared as application/octet-stream to images', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    mockNetFetch.mockResolvedValue(mockBinaryResponse(PNG_BYTES, 'application/octet-stream'))

    const result = await adapter.downloadAttachments([
      { url: 'https://gchat.qpic.cn/a.bin', content_type: 'application/octet-stream', filename: 'a.bin' }
    ])

    expect(result.files).toBeUndefined()
    expect(result.images).toEqual([expect.objectContaining({ media_type: 'image/png' })])
  })
})

describe('QqAdapter discarded attachment notices', () => {
  beforeEach(() => mockNetFetch.mockReset())
  afterEach(() => vi.restoreAllMocks())

  const failedAttachment = { url: 'https://gchat.qpic.cn/failed.png', filename: 'failed.png' }
  const imageAttachment = { url: 'https://gchat.qpic.cn/ok.png', filename: 'ok.png' }
  const fileAttachment = { url: 'https://gchat.qpic.cn/ok.txt', filename: 'ok.txt', content_type: 'text/plain' }
  const attachmentNotice = '⚠️ Some attachments could not be delivered. Please send them again.'

  it.each([
    { name: 'text with a failed attachment', text: 'keep this text', attachments: [failedAttachment] },
    { name: 'image with a failed attachment', text: '', attachments: [imageAttachment, failedAttachment] },
    { name: 'file with a failed attachment', text: '', attachments: [fileAttachment, failedAttachment] },
    { name: 'several failed attachments', text: 'keep this text', attachments: [failedAttachment, failedAttachment] },
    {
      name: 'oversized attachment',
      text: 'keep this text',
      attachments: [{ ...failedAttachment, size: 100 * 1024 * 1024 + 1 }]
    },
    {
      name: 'unsafe attachment URL',
      text: 'keep this text',
      attachments: [{ ...failedAttachment, url: 'http://169.254.169.254/latest/meta-data/' }]
    }
  ])(
    'warns once and delivers usable content for $name, including duplicate group events',
    async ({ text, attachments }) => {
      const adapter = createQqAdapter({
        channelId: 'ch-qq-1',
        channelType: 'qq',
        agentId: 'agent-1',
        channelConfig: { app_id: 'app', client_secret: 'sec', allowed_chat_ids: [], mention_only: false }
      }) as any
      vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
      const incoming: unknown[] = []
      adapter.on('message', (event: unknown) => incoming.push(event))
      const posts: unknown[] = []
      const failedRequests: Array<RequestInit | undefined> = []
      mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
        if (url === 'https://api.sgroup.qq.com/v2/groups/g1/messages') {
          posts.push(JSON.parse(String(init?.body)))
          return Promise.resolve(mockOkJson())
        }
        if (url === imageAttachment.url) return Promise.resolve(mockBinaryResponse(PNG_BYTES))
        if (url === fileAttachment.url)
          return Promise.resolve(mockBinaryResponse(Buffer.from('file contents'), 'text/plain'))
        failedRequests.push(init)
        return Promise.resolve(new Response(null, { status: 403 }))
      })
      const msg = { ...groupMessage('mixed-1', 'g1', text), attachments }

      await Promise.all([
        adapter.handleDispatch('GROUP_AT_MESSAGE_CREATE', msg),
        adapter.handleDispatch('GROUP_MESSAGE_CREATE', msg)
      ])

      expect(posts).toEqual([
        expect.objectContaining({ msg_id: 'mixed-1', msg_seq: 1, markdown: { content: attachmentNotice } })
      ])
      expect(incoming).toEqual([
        {
          chatId: 'group:g1',
          userId: 'm1',
          userName: 'u',
          text,
          messageId: 'mixed-1',
          images: attachments.some((attachment) => attachment === imageAttachment)
            ? [{ data: PNG_BYTES.toString('base64'), media_type: 'image/png' }]
            : undefined,
          files: attachments.some((attachment) => attachment === fileAttachment)
            ? [{ filename: 'ok.txt', data: 'ZmlsZSBjb250ZW50cw==', media_type: 'text/plain', size: 13 }]
            : undefined
        }
      ])
      if (attachments.some((attachment) => attachment === failedAttachment)) {
        expect(failedRequests).toHaveLength(attachments.filter((att) => att === failedAttachment).length * 2)
        expect(failedRequests.filter((init) => init?.headers)).toHaveLength(failedRequests.length / 2)
      } else {
        expect(failedRequests).toEqual([])
      }
    }
  )

  it('delivers text once even if sending the attachment notice fails', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    const incoming: unknown[] = []
    adapter.on('message', (event: unknown) => incoming.push(event))
    mockNetFetch.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return Promise.reject(new Error('notice unavailable'))
      return Promise.resolve(new Response(null, { status: 403 }))
    })
    const msg = { ...groupMessage('mixed-2', 'g1', 'keep this text'), attachments: [failedAttachment] }

    await adapter.handleDispatch('GROUP_AT_MESSAGE_CREATE', msg)
    await adapter.handleDispatch('GROUP_AT_MESSAGE_CREATE', msg)

    expect(incoming).toEqual([expect.objectContaining({ text: 'keep this text', messageId: 'mixed-2' })])
    expect(mockNetFetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })

  it('keeps inbound order across group messages without blocking another group', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    const download = Promise.withResolvers<Response>()
    mockNetFetch.mockReturnValueOnce(download.promise)
    const order: string[] = []
    adapter.on('message', ({ messageId }: { messageId: string }) => order.push(messageId))
    adapter.on('command', ({ command }: { command: string }) => order.push(command))

    const first = adapter.handleGroupMessage({ ...groupMessage('file'), attachments: [fileAttachment] })
    const next = adapter.handleGroupMessage(groupMessage('command', 'g1', '/compact'))
    await adapter.handleGroupMessage(groupMessage('other', 'g2'))
    download.resolve(mockBinaryResponse(Buffer.from('report'), 'text/plain'))
    await Promise.all([first, next])
    expect(order).toEqual(['other', 'file', 'compact'])
  })

  it('delivers an attachment recovered by the existing unauthenticated retry without warning', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    const incoming: unknown[] = []
    adapter.on('message', (event: unknown) => incoming.push(event))
    mockNetFetch
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(mockBinaryResponse(PNG_BYTES))

    await adapter.handleDispatch('GROUP_AT_MESSAGE_CREATE', {
      ...groupMessage('recovered', 'g1', ''),
      attachments: [imageAttachment]
    })

    expect(incoming).toEqual([
      expect.objectContaining({
        images: [{ data: PNG_BYTES.toString('base64'), media_type: 'image/png' }]
      })
    ])
    expect(mockNetFetch.mock.calls).toEqual([
      [imageAttachment.url, { headers: { Authorization: 'QQBot tok', 'X-Union-Appid': 'app' } }],
      [imageAttachment.url]
    ])
  })
})

describe('QqAdapter passive reply', () => {
  beforeEach(() => mockNetFetch.mockReset())
  afterEach(() => vi.restoreAllMocks())

  function capturePostBodies(): any[] {
    const bodies: any[] = []
    mockNetFetch.mockImplementation((_url: string, init?: any) => {
      if (init?.method === 'POST' && typeof init.body === 'string') bodies.push(JSON.parse(init.body))
      return Promise.resolve(mockOkJson())
    })
    return bodies
  }

  it('replies to the original message when its only attachment cannot be downloaded', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    const incoming = vi.fn()
    adapter.on('message', incoming)
    const posts: unknown[] = []
    mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === 'https://api.sgroup.qq.com/v2/groups/g1/messages' && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)))
        return Promise.resolve(mockOkJson())
      }
      return Promise.resolve(new Response(null, { status: 403 }))
    })

    await adapter.handleDispatch('GROUP_AT_MESSAGE_CREATE', {
      ...groupMessage('attachment-1', 'g1', ''),
      attachments: [{ url: 'https://gchat.qpic.cn/a.png', content_type: 'image/png', filename: 'a.png' }]
    })

    expect(posts).toEqual([
      expect.objectContaining({
        msg_id: 'attachment-1',
        markdown: { content: '⚠️ This message was not delivered. Please try again or check the channel configuration.' }
      })
    ])
    expect(incoming).not.toHaveBeenCalled()
  })

  it('replies to a group message passively with the inbound msg_id and msg_seq', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    const bodies = capturePostBodies()

    await adapter.handleGroupMessage(groupMessage('inbound-1'))
    await adapter.sendMessage('group:g1', 'reply', { replyToMessageId: 'inbound-1' })

    expect(bodies).toHaveLength(1)
    expect(bodies[0].msg_id).toBe('inbound-1')
    expect(bodies[0].msg_seq).toBe(1)
  })

  it('increments msg_seq across replies so chunks are not deduped', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    const bodies = capturePostBodies()

    await adapter.handleGroupMessage(groupMessage('inbound-1'))
    await adapter.sendMessage('group:g1', 'first', { replyToMessageId: 'inbound-1' })
    await adapter.sendMessage('group:g1', 'second', { replyToMessageId: 'inbound-1' })

    expect(bodies.map((b) => b.msg_seq)).toEqual([1, 2])
    expect(bodies.every((b) => b.msg_id === 'inbound-1')).toBe(true)
  })

  it('replies against the answered msg_id, not the latest inbound for the chat', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    const bodies = capturePostBodies()

    // Two inbound messages arrive; the reply to the first must not bind to the second.
    await adapter.handleGroupMessage(groupMessage('inbound-1'))
    await adapter.handleGroupMessage(groupMessage('inbound-2'))
    await adapter.sendMessage('group:g1', 'answer to first', { replyToMessageId: 'inbound-1' })

    expect(bodies).toHaveLength(1)
    expect(bodies[0].msg_id).toBe('inbound-1')
    expect(bodies[0].msg_seq).toBe(1)
    // inbound-2's slot is untouched.
    expect(adapter.passiveReplies.get('group:g1:inbound-2').seq).toBe(0)
  })

  it('emits the inbound messageId on the message event', async () => {
    const adapter = createAdapter()
    const events: any[] = []
    adapter.on('message', (e: any) => events.push(e))

    await adapter.handleGroupMessage(groupMessage('inbound-1'))

    expect(events).toHaveLength(1)
    expect(events[0].messageId).toBe('inbound-1')
  })

  it('keeps the C2C passive window open for 60 minutes (longer than group)', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    const bodies = capturePostBodies()

    await adapter.handleC2CMessage({
      id: 'inbound-c2c',
      author: { user_openid: 'u1', id: 'a1', username: 'u' },
      content: 'hi',
      timestamp: ''
    })
    // 10 min in: would be expired for a group, still valid for C2C.
    adapter.passiveReplies.get('c2c:u1:inbound-c2c').receivedAt = Date.now() - 10 * 60 * 1000

    await adapter.sendMessage('c2c:u1', 'reply', { replyToMessageId: 'inbound-c2c' })

    expect(bodies).toHaveLength(1)
    expect(bodies[0].msg_id).toBe('inbound-c2c')
    expect(bodies[0].msg_seq).toBe(1)
  })

  it('drops the passive context once the 5-minute group window lapses', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    const bodies = capturePostBodies()

    await adapter.handleGroupMessage(groupMessage('inbound-1'))
    adapter.passiveReplies.get('group:g1:inbound-1').receivedAt = Date.now() - 6 * 60 * 1000

    await adapter.sendMessage('group:g1', 'late reply', { replyToMessageId: 'inbound-1' })

    expect(bodies).toHaveLength(1)
    expect(bodies[0].msg_id).toBeUndefined()
    expect(bodies[0].msg_seq).toBeUndefined()
    expect(adapter.passiveReplies.has('group:g1:inbound-1')).toBe(false)
  })

  it('stops passive replies after the 5-per-msg_id cap and falls back to active push', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    const bodies = capturePostBodies()

    await adapter.handleGroupMessage(groupMessage('inbound-1'))
    // 6 separate passive sends against the same msg_id; QQ allows only 5.
    for (let i = 0; i < 6; i++) {
      await adapter.sendMessage('group:g1', `chunk ${i}`, { replyToMessageId: 'inbound-1' })
    }

    expect(bodies.map((b) => b.msg_seq)).toEqual([1, 2, 3, 4, 5, undefined])
    expect(bodies[5].msg_id).toBeUndefined()
    expect(adapter.passiveReplies.has('group:g1:inbound-1')).toBe(false)
  })

  it('keeps passive replies back from partial replies so the final answer stays passive', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    const bodies = capturePostBodies()
    const opts = { replyToMessageId: 'inbound-1' }
    await adapter.handleGroupMessage(groupMessage('inbound-1'))

    const sent: boolean[] = []
    for (const text of ['one', 'two', 'three']) sent.push(await adapter.sendPartialReply('group:g1', text, opts))
    expect(sent).toEqual([true, true, false])

    await adapter.sendMessage('group:g1', 'x'.repeat(6000), opts)
    expect(bodies.map((body) => body.msg_seq)).toEqual([1, 2, 3, 4, 5])
    expect(bodies.every((body) => body.msg_id === 'inbound-1')).toBe(true)
  })

  it('withholds a partial reply that would need active push or too many chunks', async () => {
    const adapter = createAdapter()
    vi.spyOn(adapter, 'getAccessToken').mockResolvedValue('tok')
    const bodies = capturePostBodies()
    await adapter.handleGroupMessage(groupMessage('inbound-1'))

    expect(await adapter.sendPartialReply('group:g1', 'no inbound id')).toBe(false)
    expect(await adapter.sendPartialReply('group:g1', 'x'.repeat(6000), { replyToMessageId: 'inbound-1' })).toBe(false)
    adapter.passiveReplies.get('group:g1:inbound-1').receivedAt = Date.now() - 6 * 60 * 1000
    expect(await adapter.sendPartialReply('group:g1', 'late', { replyToMessageId: 'inbound-1' })).toBe(false)
    expect(bodies).toEqual([])
  })
})

describe('ChannelAdapter.sendFile default', () => {
  afterEach(() => vi.restoreAllMocks())

  it('rejects with the channel type for adapters that inherit the base default (QQ)', async () => {
    const adapter = createAdapter()
    const file = { filename: 'a.txt', data: 'eA==', media_type: 'text/plain', size: 1 }

    await expect(adapter.sendFile('100', file)).rejects.toThrow('Channel type "qq" does not support sending files')
  })
})

describe('QqAdapter GROUP_MESSAGE_CREATE handling', () => {
  afterEach(() => vi.restoreAllMocks())

  function createAdapterWithConfig(config: Record<string, unknown>): any {
    return createQqAdapter({
      channelId: 'ch-qq-1',
      channelType: 'qq',
      agentId: 'agent-1',
      channelConfig: { app_id: 'app', client_secret: 'sec', allowed_chat_ids: [], ...config }
    } as any)
  }

  it('mention_only=true (default): discards all GROUP_MESSAGE_CREATE events', async () => {
    const adapter = createAdapter()
    const events: any[] = []
    adapter.on('message', (e: any) => events.push(e))

    await adapter.handleGroupFullMessage(groupMessage('full-1'))

    expect(events).toHaveLength(0)
  })

  it('mention_only=false: processes GROUP_MESSAGE_CREATE and emits message event', async () => {
    const adapter = createAdapterWithConfig({ mention_only: false })
    const events: any[] = []
    adapter.on('message', (e: any) => events.push(e))

    await adapter.handleGroupFullMessage(groupMessage('full-1', 'g1', 'hey everyone'))

    expect(events).toHaveLength(1)
    expect(events[0].messageId).toBe('full-1')
    expect(events[0].text).toBe('hey everyone')
  })

  it('mention_only=false: dedup—AT event then FULL event with same msg.id emits once', async () => {
    const adapter = createAdapterWithConfig({ mention_only: false })
    const events: any[] = []
    adapter.on('message', (e: any) => events.push(e))

    // Real routing through handleDispatch: AT arrives first, then the FULL twin.
    await adapter.handleDispatch('GROUP_AT_MESSAGE_CREATE', groupMessage('dup-1', 'g1', 'hello'))
    await adapter.handleDispatch('GROUP_MESSAGE_CREATE', groupMessage('dup-1', 'g1', 'hello'))

    expect(events).toHaveLength(1)
    expect(events[0].messageId).toBe('dup-1')
  })

  it('mention_only=false: dedup—FULL event then AT event with same msg.id emits once', async () => {
    const adapter = createAdapterWithConfig({ mention_only: false })
    const events: any[] = []
    adapter.on('message', (e: any) => events.push(e))

    // Real routing through handleDispatch: FULL arrives first, then the AT twin.
    await adapter.handleDispatch('GROUP_MESSAGE_CREATE', groupMessage('dup-2', 'g1', 'hello'))
    await adapter.handleDispatch('GROUP_AT_MESSAGE_CREATE', groupMessage('dup-2', 'g1', 'hello'))

    expect(events).toHaveLength(1)
    expect(events[0].messageId).toBe('dup-2')
  })

  it('mention_only=false: still respects allowed_chat_ids filter', async () => {
    const adapter = createAdapterWithConfig({ mention_only: false, allowed_chat_ids: ['group:g-whitelist'] })
    const events: any[] = []
    adapter.on('message', (e: any) => events.push(e))

    await adapter.handleDispatch('GROUP_MESSAGE_CREATE', groupMessage('full-1', 'g-other', 'hi'))

    expect(events).toHaveLength(0)
  })

  it('routing: mention_only=true (default) — AT processed, FULL dropped, via handleDispatch', async () => {
    const adapter = createAdapter()
    const events: any[] = []
    adapter.on('message', (e: any) => events.push(e))

    await adapter.handleDispatch('GROUP_MESSAGE_CREATE', groupMessage('m-1', 'g1', 'hi'))
    expect(events).toHaveLength(0)

    await adapter.handleDispatch('GROUP_AT_MESSAGE_CREATE', groupMessage('m-1', 'g1', 'hi @bot'))
    expect(events).toHaveLength(1)
    expect(events[0].messageId).toBe('m-1')
  })

  it('rollback: FULL fails → AT retries the same message successfully', async () => {
    const adapter = createAdapterWithConfig({ mention_only: false })
    const events: any[] = []
    adapter.on('message', (e: any) => events.push(e))

    // First copy fails (e.g. transient download error) — the dedup mark must be rolled back.
    vi.spyOn(adapter, 'processMessage').mockRejectedValueOnce(new Error('download failed'))
    await expect(adapter.handleDispatch('GROUP_MESSAGE_CREATE', groupMessage('rb-1', 'g1', 'hello'))).rejects.toThrow(
      'download failed'
    )

    // Twin AT event arrives — the mark was rolled back, so this copy processes.
    await adapter.handleDispatch('GROUP_AT_MESSAGE_CREATE', groupMessage('rb-1', 'g1', 'hello'))

    expect(events).toHaveLength(1)
    expect(events[0].messageId).toBe('rb-1')
  })

  it('parseContent strips alphanumeric mentions of other users', () => {
    const adapter = createAdapter()
    expect(adapter.parseContent('hi <@!A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4> how are you')).toBe('hi how are you')
    expect(adapter.parseContent('@bot hello')).toBe('@bot hello') // non-bracket text untouched
  })
})
