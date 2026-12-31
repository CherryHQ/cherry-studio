import { EventEmitter } from 'node:events'

import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { t } from '@main/i18n'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

const mockNetFetch = vi.fn()
beforeEach(() => {
  vi.mocked(net.fetch).mockImplementation((...args) => mockNetFetch(...args))
})
const { mockWebSocket } = vi.hoisted(() => ({ mockWebSocket: vi.fn() }))

vi.mock('ws', () => {
  Object.assign(mockWebSocket, { OPEN: 1, CONNECTING: 0, CLOSED: 3, CLOSING: 2 })
  return { default: mockWebSocket, WebSocket: mockWebSocket }
})

import { createDiscordAdapter } from '../discord/DiscordAdapter'
import { connectWithRuntime } from './connectWithRuntime'

function createAdapter(allowedChannelIds: string[] = []) {
  return createDiscordAdapter({
    channelId: 'ch-discord-1',
    channelType: 'discord',
    agentId: 'agent-1',
    channelConfig: { bot_token: 'token', allowed_channel_ids: allowedChannelIds }
  })
}

describe('DiscordAdapter connection lifecycle', () => {
  beforeEach(() => {
    mockNetFetch.mockReset()
    mockWebSocket.mockReset()
  })
  afterEach(() => vi.restoreAllMocks())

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
    expect(mockWebSocket).not.toHaveBeenCalled()
  })
})

class FakeWebSocket extends EventEmitter {
  readyState = 0
  frames: Array<{ op: number; d: unknown }> = []

  open(): void {
    this.readyState = 1
    this.emit('open')
  }

  receive(payload: object): void {
    this.emit('message', Buffer.from(JSON.stringify(payload)))
  }

  send(text: string): void {
    this.frames.push(JSON.parse(text))
  }

  close(code = 1000, reason = ''): void {
    this.readyState = 3
    this.emit('close', code, Buffer.from(reason))
  }
}

class DeferredCloseWebSocket extends FakeWebSocket {
  closeSpy = vi.fn()

  override close(code = 1000, reason = ''): void {
    this.closeSpy(code, reason)
    this.readyState = 2
  }

  finishClose(code = 1000, reason = ''): void {
    this.readyState = 3
    this.emit('close', code, Buffer.from(reason))
  }
}

function ready(socket: FakeWebSocket, seq = 42): void {
  socket.receive({
    op: 0,
    t: 'READY',
    s: seq,
    d: {
      session_id: 'session',
      resume_gateway_url: 'wss://gateway.example',
      user: { id: '123', username: 'test-bot' },
      application: { id: 'application' }
    }
  })
}

describe('DiscordAdapter gateway handshake', () => {
  let sockets: FakeWebSocket[]
  let unexpectedFetches: string[]

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    sockets = []
    unexpectedFetches = []
    mockWebSocket.mockReset()
    mockWebSocket.mockImplementation(function () {
      const socket = new FakeWebSocket()
      sockets.push(socket)
      return socket
    })
    mockNetFetch.mockReset()
    mockNetFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url === 'https://discord.com/api/v10/gateway/bot') {
        return new Response(JSON.stringify({ url: 'wss://gateway.example' }), { status: 200 })
      }
      if (method === 'PUT' && url === 'https://discord.com/api/v10/applications/application/commands') {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      unexpectedFetches.push(`${method} ${url}`)
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    expect(unexpectedFetches).toEqual([])
  })

  it('skips empty turns and keeps usable content when Discord attachments fail', async () => {
    const adapter = createAdapter()
    const onMessage = vi.fn()
    adapter.on('message', onMessage)
    const send = vi.spyOn(adapter, 'sendMessage').mockResolvedValue(undefined)
    try {
      await adapter.connect()
      const socket = sockets[0]
      socket.open()
      ready(socket)
      const image = { filename: 'photo.png', content_type: 'image/png', url: 'https://cdn.example/photo.png', size: 68 }
      const file = { filename: 'plan.txt', url: 'https://cdn.example/plan.txt', size: 4 }
      const message = { channel_id: 'a', author: { id: 'alice' }, content: '', attachments: [image, file] }
      mockNetFetch
        .mockResolvedValueOnce(new Response(null, { status: 403 }))
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
      socket.receive({ op: 0, t: 'MESSAGE_CREATE', d: message })
      await vi.advanceTimersByTimeAsync(0)
      expect(onMessage).not.toHaveBeenCalled()
      expect(send).toHaveBeenCalledWith('dm:a', t('common.channel_message_dropped'))

      send.mockRejectedValueOnce(new Error('offline'))
      mockNetFetch
        .mockResolvedValueOnce(new Response(null, { status: 403 }))
        .mockResolvedValueOnce(new Response('plan'))
      socket.receive({ op: 0, t: 'MESSAGE_CREATE', d: { ...message, content: 'Review', guild_id: 'g' } })
      await vi.advanceTimersByTimeAsync(0)
      expect(send).toHaveBeenLastCalledWith('channel:a', t('common.channel_attachment_dropped'))
      expect(onMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text: 'Review', files: [expect.objectContaining({ filename: 'plan.txt' })] })
      )
    } finally {
      await adapter.disconnect()
      vi.useRealTimers()
    }
  })

  it('strips both bot mention forms and keeps other users in messages', async () => {
    const adapter = createAdapter()
    try {
      await adapter.connect()
      const socket = sockets[0]
      socket.open()
      ready(socket)
      const messages: string[] = []
      adapter.on('message', ({ text }) => messages.push(text))
      for (const content of ['<@123> <@456>', '<@!123> Assign <@!456>', '<@456> /new']) {
        socket.receive({ op: 0, t: 'MESSAGE_CREATE', d: { channel_id: 'a', author: { id: '789' }, content } })
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(messages).toEqual(['<@456>', 'Assign <@!456>', '<@456> /new'])
    } finally {
      await adapter.disconnect()
    }
  })

  it('keeps inbound order while a slash command acknowledgement is pending', async () => {
    const adapter = createAdapter()
    try {
      await adapter.connect()
      const socket = sockets[0]
      socket.open()
      ready(socket)
      const order: string[] = []
      adapter.on('command', ({ command }) => order.push(command))
      adapter.on('message', ({ text }) => order.push(text))
      const ack = Promise.withResolvers<Response>()
      mockNetFetch.mockReturnValueOnce(ack.promise)
      const user = { id: 'alice' }
      socket.receive({ op: 0, t: 'INTERACTION_CREATE', d: { type: 2, channel_id: 'a', user, data: { name: 'new' } } })
      socket.receive({ op: 0, t: 'MESSAGE_CREATE', d: { channel_id: 'a', author: user, content: 'follow-up' } })
      ack.resolve(new Response())
      await vi.advanceTimersByTimeAsync(0)
      expect(order).toEqual(['new', 'follow-up'])
    } finally {
      await adapter.disconnect()
      vi.useRealTimers()
    }
  })

  it('aborts a stalled gateway request and starts one new attempt after backoff', async () => {
    let request: AbortSignal | null | undefined
    mockNetFetch.mockImplementationOnce((_url: string, init: RequestInit) => {
      request = init.signal
      return new Promise((_resolve, reject) => {
        request?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    const connecting = connectWithRuntime(createAdapter())
    await vi.advanceTimersByTimeAsync(30_000)
    expect(request?.aborted).toBe(true)
    await connecting
    expect(sockets).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)
    expect(sockets).toHaveLength(1)
  })

  it('closes a silent socket after 30 seconds and ignores a late READY', async () => {
    const adapter = createAdapter()
    await connectWithRuntime(adapter)
    const stalled = sockets[0]
    stalled.open()
    await vi.advanceTimersByTimeAsync(29_999)
    expect(stalled.readyState).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(stalled.readyState).toBe(3)
    ready(stalled)
    expect(adapter.connected).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(sockets).toHaveLength(2)
    sockets[1].open()
    ready(sockets[1])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(adapter.connected).toBe(true)
    expect(sockets).toHaveLength(2)
  })

  it('stops on a rejected bot token and retries only after explicit reconciliation', async () => {
    mockNetFetch.mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
    const runtime = await connectWithRuntime(createAdapter())
    await vi.advanceTimersByTimeAsync(600_000)
    expect(mockNetFetch).toHaveBeenCalledOnce()
    runtime.retryNow()
    await runtime.flush()
    expect(sockets).toHaveLength(0)
    await runtime.reconcile()
    expect(sockets).toHaveLength(1)
  })

  it('explicitly requests online presence on a cold IDENTIFY with the existing intents and properties', async () => {
    const adapter = createAdapter()
    try {
      await adapter.connect()
      const socket = sockets[0]
      socket.open()
      socket.receive({ op: 10, d: { heartbeat_interval: 60000 } })

      const identifies = socket.frames.filter((frame) => frame.op === 2)
      expect(identifies).toHaveLength(1)
      const data = identifies[0].d as Record<string, unknown>
      expect(data.presence).toEqual({ since: null, activities: [], status: 'online', afk: false })
      expect(data.token).toBe('token')
      expect(data.intents).toBe(38401)
      expect(data.properties).toEqual({ os: process.platform, browser: 'cherry-studio', device: 'cherry-studio' })
    } finally {
      await adapter.disconnect()
      vi.useRealTimers()
    }
  })

  it('becomes connected only on READY without sending another IDENTIFY or a presence update', async () => {
    const adapter = createAdapter()
    try {
      await adapter.connect()
      expect(adapter.connected).toBe(false)
      const socket = sockets[0]
      socket.open()
      expect(adapter.connected).toBe(false)
      expect(socket.frames).toEqual([])
      socket.receive({ op: 10, d: { heartbeat_interval: 60000 } })
      expect(adapter.connected).toBe(false)

      ready(socket)
      expect(adapter.connected).toBe(true)
      expect(socket.frames.filter((frame) => frame.op === 2)).toHaveLength(1)
      expect(socket.frames.filter((frame) => frame.op === 3)).toEqual([])
    } finally {
      await adapter.disconnect()
      vi.useRealTimers()
    }
  })

  it('explicitly requests online presence on fresh re-identification after the INVALID_SESSION wait', async () => {
    const adapter = createAdapter()
    try {
      await adapter.connect()
      const socket = sockets[0]
      socket.open()
      socket.receive({ op: 10, d: { heartbeat_interval: 60000 } })
      ready(socket)
      socket.receive({ op: 9, d: false })

      await vi.advanceTimersByTimeAsync(2999)
      expect(socket.frames.filter((frame) => frame.op === 2)).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      const identifies = socket.frames.filter((frame) => frame.op === 2)
      expect(identifies).toHaveLength(2)
      expect(socket.frames.filter((frame) => frame.op === 6)).toEqual([])
      const data = identifies[1].d as Record<string, unknown>
      expect(data.presence).toEqual({ since: null, activities: [], status: 'online', afk: false })
      expect(data.token).toBe('token')
      expect(data.intents).toBe(38401)
      expect(data.properties).toEqual({ os: process.platform, browser: 'cherry-studio', device: 'cherry-studio' })
    } finally {
      await adapter.disconnect()
      vi.useRealTimers()
    }
  })

  it.each([42, 0])('resumes the retained session with sequence %i after the reconnect delay', async (seq) => {
    const adapter = createAdapter()
    try {
      await connectWithRuntime(adapter)
      const socket = sockets[0]
      socket.open()
      socket.receive({ op: 10, d: { heartbeat_interval: 60000 } })
      ready(socket, seq)
      expect(adapter.connected).toBe(true)
      socket.close(4000)
      expect(adapter.connected).toBe(false)

      await vi.advanceTimersByTimeAsync(949)
      expect(sockets).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(sockets).toHaveLength(2)
      const replacement = sockets[1]
      replacement.open()
      replacement.receive({ op: 10, d: { heartbeat_interval: 60000 } })
      expect(replacement.frames.filter((frame) => frame.op === 6)).toEqual([
        { op: 6, d: { token: 'token', session_id: 'session', seq } }
      ])
      expect(replacement.frames.filter((frame) => frame.op === 2 || frame.op === 3)).toEqual([])
      expect(adapter.connected).toBe(false)

      replacement.receive({ op: 0, t: 'RESUMED', s: seq, d: {} })
      expect(adapter.connected).toBe(true)
      expect(replacement.frames).toEqual([{ op: 6, d: { token: 'token', session_id: 'session', seq } }])
    } finally {
      await adapter.disconnect()
      vi.useRealTimers()
    }
  })

  it('sends the last sequence on a server heartbeat request and preserves the first heartbeat jitter', async () => {
    const adapter = createAdapter()
    try {
      await adapter.connect()
      const socket = sockets[0]
      socket.open()
      socket.receive({ op: 10, d: { heartbeat_interval: 60000 } })
      ready(socket)

      await vi.advanceTimersByTimeAsync(29999)
      expect(socket.frames.filter((frame) => frame.op === 1)).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(socket.frames.filter((frame) => frame.op === 1)).toEqual([{ op: 1, d: 42 }])

      socket.receive({ op: 0, t: 'IGNORED', s: 43, d: {} })
      socket.receive({ op: 1, d: null })
      expect(socket.frames.filter((frame) => frame.op === 1)).toEqual([
        { op: 1, d: 42 },
        { op: 1, d: 43 }
      ])
    } finally {
      await adapter.disconnect()
      vi.useRealTimers()
    }
  })
})

describe('DiscordAdapter gateway reconnect lifecycle', () => {
  let sockets: FakeWebSocket[]
  let unexpectedFetches: string[]

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    sockets = []
    unexpectedFetches = []
    mockWebSocket.mockReset()
    mockWebSocket.mockImplementation(function () {
      const socket = new FakeWebSocket()
      sockets.push(socket)
      return socket
    })
    mockNetFetch.mockReset()
    mockNetFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url === 'https://discord.com/api/v10/gateway/bot') {
        return new Response(JSON.stringify({ url: 'wss://gateway.example' }), { status: 200 })
      }
      if (method === 'PUT' && url === 'https://discord.com/api/v10/applications/application/commands') {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      unexpectedFetches.push(`${method} ${url}`)
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    expect(unexpectedFetches).toEqual([])
  })

  it('ignores late close events from a retired socket after OP_RECONNECT', async () => {
    mockWebSocket.mockImplementation(function () {
      const socket = new DeferredCloseWebSocket()
      sockets.push(socket)
      return socket
    })
    const adapter = createAdapter()
    try {
      await connectWithRuntime(adapter)
      const ws1 = sockets[0] as DeferredCloseWebSocket
      ws1.open()
      ws1.receive({ op: 10, d: { heartbeat_interval: 30_000 } })
      ready(ws1)
      expect(adapter.connected).toBe(true)

      ws1.receive({ op: 7 })
      expect(adapter.connected).toBe(false)
      expect(ws1.closeSpy).toHaveBeenCalledWith(4000, 'Reconnect requested')

      await vi.advanceTimersByTimeAsync(1_000)
      expect(sockets).toHaveLength(2)
      const ws2 = sockets[1] as DeferredCloseWebSocket
      ws2.open()
      ws2.receive({ op: 10, d: { heartbeat_interval: 30_000 } })
      ws2.receive({ op: 0, t: 'RESUMED', s: 42, d: {} })
      expect(adapter.connected).toBe(true)

      // Delayed TCP close from the retired first socket must not tear down ws2.
      ws1.finishClose(1000, 'normal closure')
      expect(adapter.connected).toBe(true)

      await vi.advanceTimersByTimeAsync(5_000)
      expect(sockets).toHaveLength(2)
      expect(ws2.closeSpy).not.toHaveBeenCalled()
    } finally {
      await adapter.disconnect()
    }
  })

  it('disconnects, reconnects, and ignores late close on heartbeat timeout of a zombie socket', async () => {
    mockWebSocket.mockImplementation(function () {
      const socket = new DeferredCloseWebSocket()
      sockets.push(socket)
      return socket
    })
    const adapter = createAdapter()
    try {
      await connectWithRuntime(adapter)
      const ws1 = sockets[0] as DeferredCloseWebSocket
      ws1.open()
      ws1.receive({ op: 10, d: { heartbeat_interval: 30_000 } })
      ready(ws1)
      expect(adapter.connected).toBe(true)

      // First heartbeat fires at 15s (30s * 0.5 jitter), then times out 30s later without an ACK.
      await vi.advanceTimersByTimeAsync(15_000)
      expect(ws1.frames.filter((frame) => frame.op === 1)).toEqual([{ op: 1, d: 42 }])
      await vi.advanceTimersByTimeAsync(30_000)
      expect(ws1.closeSpy).toHaveBeenCalledWith(4000, 'Heartbeat timeout')
      expect(adapter.connected).toBe(false)

      await vi.advanceTimersByTimeAsync(1_000)
      expect(sockets).toHaveLength(2)
      const ws2 = sockets[1] as DeferredCloseWebSocket
      ws2.open()
      ws2.receive({ op: 10, d: { heartbeat_interval: 30_000 } })
      ws2.receive({ op: 0, t: 'RESUMED', s: 42, d: {} })
      expect(adapter.connected).toBe(true)

      ws1.finishClose(1006, 'abnormal')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(adapter.connected).toBe(true)
      expect(sockets).toHaveLength(2)
      expect(ws2.closeSpy).not.toHaveBeenCalled()
    } finally {
      await adapter.disconnect()
    }
  })

  it.each([4004, 4010, 4011, 4012, 4013, 4014])(
    'clears heartbeat timers without reconnecting on fatal gateway close code %i',
    async (code) => {
      const adapter = createAdapter()
      try {
        await connectWithRuntime(adapter)
        const ws1 = sockets[0]
        ws1.open()
        ws1.receive({ op: 10, d: { heartbeat_interval: 30_000 } })
        ready(ws1)

        await vi.advanceTimersByTimeAsync(15_000)
        expect(ws1.frames.filter((frame) => frame.op === 1)).toHaveLength(1)

        ws1.frames = []
        ws1.close(code, `Fatal close ${code}`)
        const closeSpy = vi.spyOn(ws1, 'close')
        expect(adapter.connected).toBe(false)

        await vi.advanceTimersByTimeAsync(120_000)
        expect(sockets).toHaveLength(1)
        expect(ws1.frames.filter((frame) => frame.op === 1)).toEqual([])
        expect(closeSpy).not.toHaveBeenCalled()
      } finally {
        await adapter.disconnect()
      }
    }
  )

  it.each([1000, 1001, 4007, 4009])(
    'clears stale session state and re-identifies via /gateway/bot after non-resumable close code %i',
    async (code) => {
      const adapter = createAdapter()
      try {
        await connectWithRuntime(adapter)
        const ws1 = sockets[0]
        ws1.open()
        ws1.receive({ op: 10, d: { heartbeat_interval: 60_000 } })
        ws1.receive({
          op: 0,
          t: 'READY',
          s: 42,
          d: {
            session_id: 'old-session',
            resume_gateway_url: 'wss://resume-edge.example',
            user: { id: 'bot', username: 'test-bot' },
            application: { id: 'application' }
          }
        })
        expect(adapter.connected).toBe(true)

        mockNetFetch.mockClear()
        mockWebSocket.mockClear()
        ws1.close(code, `Non-resumable ${code}`)

        await vi.advanceTimersByTimeAsync(1_000)
        expect(mockNetFetch).toHaveBeenCalledWith('https://discord.com/api/v10/gateway/bot', expect.any(Object))
        expect(mockWebSocket).toHaveBeenCalledWith('wss://gateway.example?v=10&encoding=json')
        const ws2 = sockets[1]
        ws2.open()
        ws2.receive({ op: 10, d: { heartbeat_interval: 60_000 } })
        expect(ws2.frames.filter((frame) => frame.op === 2)).toHaveLength(1)
        expect(ws2.frames.filter((frame) => frame.op === 6)).toEqual([])
      } finally {
        await adapter.disconnect()
      }
    }
  )

  it('clears prior session state on disconnect so a subsequent connect re-identifies via /gateway/bot', async () => {
    const adapter = createAdapter()
    try {
      await adapter.connect()
      const ws1 = sockets[0]
      ws1.open()
      ws1.receive({ op: 10, d: { heartbeat_interval: 60_000 } })
      ws1.receive({
        op: 0,
        t: 'READY',
        s: 42,
        d: {
          session_id: 'old-session',
          resume_gateway_url: 'wss://resume-edge.example',
          user: { id: 'bot', username: 'test-bot' },
          application: { id: 'application' }
        }
      })
      expect(adapter.connected).toBe(true)

      await adapter.disconnect()
      mockNetFetch.mockClear()
      mockWebSocket.mockClear()

      await adapter.connect()
      expect(mockNetFetch).toHaveBeenCalledWith('https://discord.com/api/v10/gateway/bot', expect.any(Object))
      expect(mockWebSocket).toHaveBeenCalledWith('wss://gateway.example?v=10&encoding=json')
      const ws2 = sockets[1]
      ws2.open()
      ws2.receive({ op: 10, d: { heartbeat_interval: 60_000 } })
      expect(ws2.frames.filter((frame) => frame.op === 2)).toHaveLength(1)
      expect(ws2.frames.filter((frame) => frame.op === 6)).toEqual([])
    } finally {
      await adapter.disconnect()
    }
  })

  it.each(['close', 'timeout'])('falls back to /gateway/bot on resume edge %s before RESUMED', async (failure) => {
    const adapter = createAdapter()
    try {
      await connectWithRuntime(adapter)
      const ws1 = sockets[0]
      ws1.open()
      ws1.receive({ op: 10, d: { heartbeat_interval: 60_000 } })
      ws1.receive({
        op: 0,
        t: 'READY',
        s: 42,
        d: {
          session_id: 'live-session',
          resume_gateway_url: 'wss://resume-edge.example',
          user: { id: 'bot', username: 'test-bot' },
          application: { id: 'application' }
        }
      })

      mockNetFetch.mockClear()
      mockWebSocket.mockClear()
      // Resumable drop -> first reconnect tries resume_gateway_url.
      ws1.close(1006, 'network drop')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(mockWebSocket).toHaveBeenLastCalledWith('wss://resume-edge.example?v=10&encoding=json')

      // Regional resume_gateway_url fails before RESUMED -> next reconnect falls back to /gateway/bot.
      const edge = sockets[1]
      if (failure === 'timeout') {
        const closeSpy = vi.spyOn(edge, 'close')
        edge.open()
        edge.receive({ op: 10, d: { heartbeat_interval: 1_000 } })
        expect(edge.frames.some((frame) => frame.op === 6)).toBe(true)
        await vi.advanceTimersByTimeAsync(1_500)
        expect(closeSpy).toHaveBeenCalledWith(4000, 'Heartbeat timeout')
      } else {
        edge.close(1006, 'resume edge unreachable')
      }
      await vi.advanceTimersByTimeAsync(2_000)
      expect(mockNetFetch).toHaveBeenCalledWith('https://discord.com/api/v10/gateway/bot', expect.any(Object))
      expect(mockWebSocket).toHaveBeenLastCalledWith('wss://gateway.example?v=10&encoding=json')
      const ws3 = sockets[2]
      ws3.open()
      ws3.receive({ op: 10, d: { heartbeat_interval: 60_000 } })
      expect(ws3.frames.filter((frame) => frame.op === 6)).toEqual([
        { op: 6, d: { token: 'token', session_id: 'live-session', seq: 42 } }
      ])
    } finally {
      await adapter.disconnect()
    }
  })

  it('cancels pending OP_INVALID_SESSION wait when the socket closes before re-identifying', async () => {
    const adapter = createAdapter()
    try {
      await connectWithRuntime(adapter)
      const ws1 = sockets[0]
      ws1.open()
      ws1.receive({ op: 10, d: { heartbeat_interval: 60_000 } })
      ready(ws1)

      ws1.receive({ op: 9, d: false })
      ws1.close(4000, 'closed during invalid session')

      await vi.advanceTimersByTimeAsync(1_000)
      expect(sockets).toHaveLength(2)
      const ws2 = sockets[1]
      ws2.open()
      ws2.receive({ op: 10, d: { heartbeat_interval: 60_000 } })
      ready(ws2)
      expect(ws2.frames.filter((frame) => frame.op === 2)).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(2_500)
      expect(ws2.frames.filter((frame) => frame.op === 2)).toHaveLength(1)
    } finally {
      await adapter.disconnect()
    }
  })

  it('schedules only one reconnect when OP_RECONNECT closes the socket synchronously', async () => {
    const adapter = createAdapter()
    try {
      await connectWithRuntime(adapter)
      const ws1 = sockets[0]
      ws1.open()
      ws1.receive({ op: 10, d: { heartbeat_interval: 60_000 } })
      ready(ws1)

      ws1.receive({ op: 7 })
      expect(adapter.connected).toBe(false)

      await vi.advanceTimersByTimeAsync(1_000)
      expect(sockets).toHaveLength(2)
      const ws2 = sockets[1]
      ws2.open()
      ws2.receive({ op: 10, d: { heartbeat_interval: 60_000 } })
      ws2.receive({ op: 0, t: 'RESUMED', s: 42, d: {} })

      await vi.advanceTimersByTimeAsync(5_000)
      expect(sockets).toHaveLength(2)
    } finally {
      await adapter.disconnect()
    }
  })

  it('aborts the in-flight /gateway/bot reconnect fetch on disconnect() and abortConnect()', async () => {
    const baseFetch = mockNetFetch.getMockImplementation()!
    const adapter1 = createAdapter()
    try {
      await connectWithRuntime(adapter1)
      sockets[0].open()

      let capturedSignal: AbortSignal | undefined
      mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET' && url === 'https://discord.com/api/v10/gateway/bot') {
          capturedSignal = init?.signal ?? undefined
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
              { once: true }
            )
          })
        }
        return baseFetch(url, init)
      })

      sockets[0].close(1006, 'drop')
      await vi.advanceTimersByTimeAsync(1_000)

      expect(capturedSignal).toBeInstanceOf(AbortSignal)
      expect(capturedSignal!.aborted).toBe(false)

      const logSpy = vi.fn()
      adapter1.on('log', logSpy)
      await adapter1.disconnect()
      await vi.advanceTimersByTimeAsync(0)

      expect(capturedSignal!.aborted).toBe(true)
      expect(logSpy).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }))
      expect(vi.getTimerCount()).toBe(0)
      expect(sockets).toHaveLength(1)
    } finally {
      await adapter1.disconnect()
    }

    mockNetFetch.mockImplementation(baseFetch)
    const adapter2 = createAdapter()
    try {
      await connectWithRuntime(adapter2)
      sockets[1].open()

      let capturedSignal: AbortSignal | undefined
      mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET' && url === 'https://discord.com/api/v10/gateway/bot') {
          capturedSignal = init?.signal ?? undefined
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
              { once: true }
            )
          })
        }
        return baseFetch(url, init)
      })

      sockets[1].close(1006, 'drop')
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
    const baseFetch = mockNetFetch.getMockImplementation()!
    const adapter = createAdapter()
    try {
      await adapter.connect()
      sockets[0].open()

      let staleSignal: AbortSignal | undefined
      let resolveStaleFetch!: (response: Response) => void
      mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET' && url === 'https://discord.com/api/v10/gateway/bot') {
          staleSignal = init?.signal ?? undefined
          return new Promise((resolve) => {
            resolveStaleFetch = resolve
          })
        }
        return baseFetch(url, init)
      })

      sockets[0].close(1006, 'drop')
      void adapter.reconnect()
      await vi.advanceTimersByTimeAsync(0)

      expect(staleSignal).toBeInstanceOf(AbortSignal)
      expect(staleSignal!.aborted).toBe(false)

      await adapter.disconnect()
      expect(staleSignal!.aborted).toBe(true)

      mockNetFetch.mockImplementation(baseFetch)
      await adapter.connect()
      expect(sockets).toHaveLength(2)
      const ws2 = sockets[1]
      ws2.open()

      let signal2: AbortSignal | undefined
      mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET' && url === 'https://discord.com/api/v10/gateway/bot') {
          signal2 = init?.signal ?? undefined
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
              { once: true }
            )
          })
        }
        return baseFetch(url, init)
      })

      ws2.close(1006, 'drop-2')
      void adapter.reconnect()
      await vi.advanceTimersByTimeAsync(0)

      expect(signal2).toBeInstanceOf(AbortSignal)
      expect(signal2!.aborted).toBe(false)

      const logSpy = vi.fn()
      adapter.on('log', logSpy)
      resolveStaleFetch(new Response(JSON.stringify({ url: 'wss://stale.example' }), { status: 200 }))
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

  it('resets backoff after a stable gateway connection following a prolonged outage', async () => {
    const baseFetch = mockNetFetch.getMockImplementation()!
    const adapter = createAdapter()
    const statusEvents: Array<{ connected: boolean; error?: string }> = []
    adapter.on('statusChange', (event) => statusEvents.push({ connected: event.connected, error: event.error }))

    try {
      const runtime = await connectWithRuntime(adapter)
      sockets[0].open()

      mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET' && url === 'https://discord.com/api/v10/gateway/bot') {
          return Promise.reject(new Error('gateway unavailable'))
        }
        return baseFetch(url, init)
      })

      sockets[0].close(1006, 'drop')
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(statusEvents.at(-1)).toEqual({ connected: false, error: 'gateway unavailable' })

      mockNetFetch.mockImplementation(baseFetch)
      runtime.retryNow()
      await runtime.flush()
      expect(sockets).toHaveLength(2)
      const ws2 = sockets[1]
      ws2.open()
      ready(ws2)
      expect(adapter.connected).toBe(true)

      await vi.advanceTimersByTimeAsync(30_000)
      ws2.close(1006, 'drop-after-reconnect')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(sockets).toHaveLength(3)
    } finally {
      await adapter.disconnect()
    }
  })
})

it.each(['123456789012345678', 'channel:123456789012345678', 'dm:123456789012345678'])(
  'delivers Discord notifications and streamed replies to configured recipient %s',
  async (recipient) => {
    const adapter = createAdapter([recipient])
    const [chatId] = adapter.notifyChatIds
    mockNetFetch.mockReset().mockImplementation(async () => Response.json({ id: 'draft' }))

    await adapter.sendMessage(chatId, 'Notification')
    await adapter.sendTypingIndicator(chatId)
    await adapter.onTextUpdate(chatId, 'Working')
    expect(await adapter.onStreamComplete(chatId, 'Done')).toBe(true)

    const channel = 'https://discord.com/api/v10/channels/123456789012345678'
    expect(mockNetFetch.mock.calls.map(([url]) => url)).toEqual([
      `${channel}/messages`,
      `${channel}/typing`,
      `${channel}/messages`,
      `${channel}/messages/draft`
    ])
  }
)

it('delivers the full final reply through the Discord draft and follow-up messages', async ({ onTestFinished }) => {
  vi.useFakeTimers()
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const adapter = createAdapter()
  mockNetFetch.mockReset()
  mockNetFetch.mockImplementation(async () => Response.json({ id: 'draft' }))
  await adapter.onTextUpdate('channel:test', 'preview')
  mockNetFetch.mockClear()
  const text = 'a'.repeat(2000) + 'b'.repeat(2000) + 'last line'
  const delivery = adapter.onStreamComplete('channel:test', text)
  await vi.runAllTimersAsync()
  expect(await delivery).toBe(true)
  expect(mockNetFetch.mock.calls.map(([, init]) => [init.method, JSON.parse(init.body).content])).toEqual([
    ['PATCH', 'a'.repeat(2000)],
    ['POST', 'b'.repeat(2000)],
    ['POST', 'last line']
  ])
})

it('sends the error notice after a long Discord preview', async ({ onTestFinished }) => {
  vi.useFakeTimers()
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const adapter = createAdapter()
  mockNetFetch.mockReset()
  mockNetFetch.mockImplementation(async () => Response.json({ id: 'draft' }))
  const text = 'a'.repeat(2001)
  await adapter.onTextUpdate('channel:test', text)
  expect(JSON.parse(mockNetFetch.mock.calls[0][1].body).content).toHaveLength(2000)
  mockNetFetch.mockClear()
  const delivery = adapter.onStreamError('channel:test', 'connection lost')
  await vi.runAllTimersAsync()
  expect(await delivery).toBe(true)
  const contents = mockNetFetch.mock.calls.map(([, init]) => JSON.parse(init.body).content)
  expect(contents).toEqual(['a'.repeat(2000), 'a\n\n---\n**Error**: connection lost'])
})

it('clears a withdrawn draft while keeping the same Discord message for resumed content', async () => {
  vi.useFakeTimers()
  const adapter = createAdapter()
  mockNetFetch.mockReset()
  mockNetFetch.mockResolvedValue(new Response(JSON.stringify({ id: 'draft' }), { status: 200 }))
  const calls = (method: string) =>
    mockNetFetch.mock.calls
      .filter((call) => call[1].method === method)
      .map((call) => ({ url: call[0], body: JSON.parse(call[1].body) }))
  try {
    await adapter.onTextUpdate('channel:test', '')
    expect(calls('POST')).toEqual([])
    await adapter.onTextUpdate('channel:test', 'Withdrawn')
    await vi.advanceTimersByTimeAsync(2000)
    await adapter.onTextUpdate('channel:test', '')
    await vi.advanceTimersByTimeAsync(2000)
    expect(calls('PATCH').at(-1)).toMatchObject({
      url: expect.stringContaining('/draft'),
      body: { content: t('common.channel_processing') }
    })
    await adapter.onTextUpdate('channel:test', 'Replacement')
    await vi.advanceTimersByTimeAsync(2000)
    await adapter.onStreamComplete('channel:test', 'Final')
    expect(calls('POST')).toHaveLength(1)
    expect(calls('PATCH').at(-1)).toMatchObject({ url: expect.stringContaining('/draft'), body: { content: 'Final' } })
  } finally {
    await adapter.disconnect()
    vi.useRealTimers()
  }
})
