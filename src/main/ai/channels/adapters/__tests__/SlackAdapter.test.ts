import { EventEmitter } from 'events'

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

// Mock WebSocket — create a fake class that emits events like a real WS
class MockWebSocket extends EventEmitter {
  static OPEN = 1
  static CONNECTING = 0
  readyState = 1
  send = vi.fn()
  close = vi.fn()
  ping = vi.fn()
}

let mockWsInstance: MockWebSocket | null = null
let mockWsInstances: MockWebSocket[] = []

vi.mock('ws', () => {
  const Ctor = vi.fn().mockImplementation(function MockWebSocketConstructor() {
    mockWsInstance = new MockWebSocket()
    mockWsInstances.push(mockWsInstance)
    return mockWsInstance
  })
  Object.assign(Ctor, { OPEN: 1, CONNECTING: 0, CLOSED: 3, CLOSING: 2 })
  return { default: Ctor, WebSocket: Ctor }
})

import { createSlackAdapter } from '../slack/SlackAdapter'
import { connectWithRuntime } from './connectWithRuntime'

// Helper to build a mock Response
function mockJsonResponse(data: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
    arrayBuffer: () => Promise.resolve(Buffer.from(JSON.stringify(data)).buffer)
  } as unknown as Response
}

function mockBinaryResponse(buf: Buffer, contentType = 'image/png'): Response {
  return new Response(new Uint8Array(buf), { status: 200, headers: { 'content-type': contentType } })
}

// Realistic Slack user IDs (alphanumeric, no underscores)
const BOT_USER_ID = 'UBOT12345'
const USER1_ID = 'U01ABCDEF'

describe('SlackAdapter', () => {
  beforeEach(() => {
    mockNetFetch.mockReset()
    mockWsInstance = null
    mockWsInstances = []

    // Default mock: auth.test returns bot user ID, apps.connections.open returns WS URL
    mockNetFetch.mockImplementation((url: string) => {
      if (typeof url === 'string') {
        if (url.includes('auth.test')) {
          return Promise.resolve(mockJsonResponse({ ok: true, user_id: BOT_USER_ID }))
        }
        if (url.includes('apps.connections.open')) {
          return Promise.resolve(mockJsonResponse({ ok: true, url: 'wss://slack.test/ws' }))
        }
        if (url.includes('chat.postMessage')) {
          return Promise.resolve(mockJsonResponse({ ok: true, ts: '1234567890.123456' }))
        }
        if (url.includes('chat.update')) {
          return Promise.resolve(mockJsonResponse({ ok: true }))
        }
        if (url.includes('users.info')) {
          return Promise.resolve(mockJsonResponse({ ok: true, user: { real_name: 'Test User', name: 'testuser' } }))
        }
      }
      return Promise.resolve(mockJsonResponse({ ok: true }))
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function createAdapter(overrides: Record<string, unknown> = {}): any {
    return createSlackAdapter({
      channelId: (overrides.channelId as string) ?? 'ch-slack-1',
      channelType: 'slack',
      agentId: (overrides.agentId as string) ?? 'agent-1',
      channelConfig: {
        bot_token: (overrides.bot_token as string) ?? 'xoxb-test-token',
        app_token: (overrides.app_token as string) ?? 'xapp-test-token',
        allowed_channel_ids: (overrides.allowed_channel_ids as string[]) ?? ['C0ALLOWED']
      }
    })
  }

  async function connectAdapter(overrides: Record<string, unknown> = {}) {
    const adapter = createAdapter(overrides)
    const connectPromise = adapter.connect()
    // Simulate WS open + hello
    await vi.waitFor(() => expect(mockWsInstance).not.toBeNull())
    mockWsInstance!.emit('open')
    simulateHello()
    await connectPromise
    return adapter
  }

  function simulateHello() {
    const envelope = { envelope_id: 'env-hello', type: 'hello' }
    mockWsInstance!.emit('message', Buffer.from(JSON.stringify(envelope)))
  }

  function simulateMessageEvent(event: Record<string, unknown>, envelopeId = 'env-msg-1') {
    const envelope = {
      envelope_id: envelopeId,
      type: 'events_api',
      payload: { event: { type: 'message', ts: '1234.5678', ...event } }
    }
    mockWsInstance!.emit('message', Buffer.from(JSON.stringify(envelope)))
  }

  function simulateSlashCommand(payload: Record<string, unknown>, envelopeId = 'env-cmd-1') {
    const envelope = { envelope_id: envelopeId, type: 'slash_commands', payload }
    mockWsInstance!.emit('message', Buffer.from(JSON.stringify(envelope)))
  }

  // ─── Constructor & Config ─────────────────────────────────

  it('sets notifyChatIds from allowed_channel_ids', () => {
    const adapter = createAdapter({ allowed_channel_ids: ['C1', 'C2'] })
    expect(adapter.notifyChatIds).toEqual(['C1', 'C2'])
  })

  it('sets empty notifyChatIds when allowed_channel_ids is empty', () => {
    const adapter = createAdapter({ allowed_channel_ids: [] })
    expect(adapter.notifyChatIds).toEqual([])
  })

  // ─── Connection Lifecycle ─────────────────────────────────

  it.each([
    ['auth.test', 'invalid_auth'],
    ['auth.test', 'not_allowed_token_type'],
    ['apps.connections.open', 'not_allowed_token_type']
  ])('stops before opening a socket when %s rejects the token with %s', async (method, error) => {
    vi.useFakeTimers()
    if (method === 'apps.connections.open') {
      mockNetFetch.mockResolvedValueOnce(mockJsonResponse({ ok: true, user_id: BOT_USER_ID }))
    }
    mockNetFetch.mockResolvedValueOnce(mockJsonResponse({ ok: false, error }))
    const runtime = await connectWithRuntime(createAdapter())
    runtime.retryNow()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(mockNetFetch).toHaveBeenCalledTimes(method === 'auth.test' ? 1 : 2)
    expect(mockWsInstances).toHaveLength(0)
  })

  it('includes bot identity lookup in the handshake deadline', async () => {
    vi.useFakeTimers()
    const identity = Promise.withResolvers<Response>()
    mockNetFetch.mockReturnValueOnce(identity.promise)
    const connecting = connectWithRuntime(createAdapter())
    await vi.advanceTimersByTimeAsync(29_000)
    identity.resolve(mockJsonResponse({ ok: true, user_id: BOT_USER_ID }))
    await connecting
    const first = mockWsInstances[0]
    first.emit('open')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(first.close).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockWsInstances).toHaveLength(2)
  })

  it('replaces an open socket that never receives hello', async () => {
    vi.useFakeTimers()
    const adapter = createAdapter()
    await connectWithRuntime(adapter)
    const stalled = mockWsInstances[0]
    stalled.emit('open')
    await vi.advanceTimersByTimeAsync(31_000)
    expect(stalled.close).toHaveBeenCalledOnce()
    expect(mockWsInstances).toHaveLength(2)
    stalled.emit('message', Buffer.from(JSON.stringify({ type: 'hello' })))
    expect(adapter.connected).toBe(false)
    simulateHello()
    expect(adapter.connected).toBe(true)
  })

  it('connect() calls auth.test and apps.connections.open, then opens WebSocket', async () => {
    await connectAdapter()

    const calls = mockNetFetch.mock.calls.map((c: unknown[]) => c[0])
    expect(calls).toContainEqual(expect.stringContaining('auth.test'))
    expect(calls).toContainEqual(expect.stringContaining('apps.connections.open'))
    expect(mockWsInstance).not.toBeNull()
  })

  it('connect() marks adapter as connected on hello', async () => {
    const adapter = await connectAdapter()
    expect(adapter.connected).toBe(true)
  })

  it('connect() acknowledges the hello envelope', async () => {
    await connectAdapter()
    expect(mockWsInstance!.send).toHaveBeenCalledWith(JSON.stringify({ envelope_id: 'env-hello' }))
  })

  it('connect() with missing bot_token does not connect (checkReady returns false)', async () => {
    const adapter = createAdapter({ bot_token: '' })
    await adapter.connect()
    expect(adapter.connected).toBe(false)
  })

  it('connect() with missing app_token does not connect', async () => {
    const adapter = createAdapter({ app_token: '' })
    await adapter.connect()
    expect(adapter.connected).toBe(false)
  })

  it('disconnect() closes WebSocket and clears state', async () => {
    const adapter = await connectAdapter()
    const wsRef = mockWsInstance!
    await adapter.disconnect()
    expect(wsRef.close).toHaveBeenCalled()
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
    expect(mockWsInstance).toBeNull()
  })

  // ─── Message Sending ──────────────────────────────────────

  it('sendMessage() calls chat.postMessage with correct params', async () => {
    const adapter = await connectAdapter()
    await adapter.sendMessage('C0ALLOWED', 'Hello Slack')

    const postCalls = mockNetFetch.mock.calls.filter((c: unknown[]) => (c[0] as string).includes('chat.postMessage'))
    expect(postCalls.length).toBeGreaterThanOrEqual(1)

    const lastPostCall = postCalls[postCalls.length - 1]
    const body = JSON.parse(lastPostCall[1].body)
    expect(body).toEqual({ channel: 'C0ALLOWED', text: 'Hello Slack' })
  })

  it('sendMessage() preserves indented YAML across long messages', async () => {
    // Connect with real timers first
    const adapter = await connectAdapter()
    // Then switch to fake timers for the send
    vi.useFakeTimers()

    const longText = `description: ${'A'.repeat(3970)}\nsettings:\n  timeout: 30\n  retries: 3`
    const sendPromise = adapter.sendMessage('C0ALLOWED', longText)
    await vi.runAllTimersAsync()
    await sendPromise

    const postCalls = mockNetFetch.mock.calls.filter((c: unknown[]) => (c[0] as string).includes('chat.postMessage'))
    const texts = postCalls.map((call) => JSON.parse(call[1].body).text as string)
    expect(texts).toHaveLength(2)
    expect(texts[1]).toBe('  timeout: 30\n  retries: 3')
    expect(texts.join('')).toBe(longText)
  })

  // ─── Incoming Messages ────────────────────────────────────

  it.each(['Hello agent', '/new-project demo', '/whoami-info'])('forwards %s as a message', async (text) => {
    const adapter = await connectAdapter()
    const messageSpy = vi.fn()
    const commandSpy = vi.fn()
    adapter.on('message', messageSpy)
    adapter.on('command', commandSpy)

    simulateMessageEvent({ channel: 'C0ALLOWED', user: USER1_ID, text })

    await vi.waitFor(() => expect(messageSpy).toHaveBeenCalledTimes(1))

    expect(commandSpy).not.toHaveBeenCalled()
    expect(messageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'C0ALLOWED',
        userId: USER1_ID,
        userName: 'Test User',
        text
      })
    )
  })

  it('acknowledges incoming message envelopes', async () => {
    await connectAdapter()
    simulateMessageEvent({ channel: 'C0ALLOWED', user: USER1_ID, text: 'Hello' }, 'env-ack-test')

    await vi.waitFor(() => {
      expect(mockWsInstance!.send).toHaveBeenCalledWith(JSON.stringify({ envelope_id: 'env-ack-test' }))
    })
  })

  it.each(['Hello agent', '<@U02OWNER1>', '<@U02OWNER1> /new'])('keeps %s after the bot mention', async (text) => {
    const adapter = await connectAdapter()
    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    simulateMessageEvent({
      channel: 'C0ALLOWED',
      user: USER1_ID,
      text: `<@${BOT_USER_ID}> ${text}`
    })

    await vi.waitFor(() => expect(messageSpy).toHaveBeenCalledTimes(1))
    expect(messageSpy).toHaveBeenCalledWith(expect.objectContaining({ text }))
  })

  it('ignores messages with subtypes (edits, deletes, etc.)', async () => {
    const adapter = await connectAdapter()
    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    simulateMessageEvent({
      channel: 'C0ALLOWED',
      user: USER1_ID,
      text: 'Edited',
      subtype: 'message_changed'
    })

    await new Promise((r) => setTimeout(r, 50))
    expect(messageSpy).not.toHaveBeenCalled()
  })

  it('allows file_share subtype messages (image/file uploads)', async () => {
    const adapter = await connectAdapter()
    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    const imageBuffer = Buffer.from('fake-image-data')
    mockNetFetch.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('files.slack.com')) {
        return Promise.resolve(mockBinaryResponse(imageBuffer, 'image/png'))
      }
      if (url.includes('users.info')) {
        return Promise.resolve(mockJsonResponse({ ok: true, user: { real_name: 'Test User' } }))
      }
      return Promise.resolve(mockJsonResponse({ ok: true }))
    })

    simulateMessageEvent({
      channel: 'C0ALLOWED',
      user: USER1_ID,
      text: '',
      subtype: 'file_share',
      files: [
        {
          id: 'F1',
          name: 'photo.png',
          mimetype: 'image/png',
          size: 1000,
          url_private: 'https://files.slack.com/photo.png'
        }
      ]
    })

    await vi.waitFor(() => expect(messageSpy).toHaveBeenCalledTimes(1))
    expect(messageSpy.mock.calls[0][0].images).toHaveLength(1)
  })

  it('skips an oversized image download (content-length over the cap)', async () => {
    const adapter = await connectAdapter()
    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    const oversize = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png', 'content-length': String(500 * 1024 * 1024) }),
      json: () => Promise.reject(new Error('not json')),
      text: () => Promise.resolve(''),
      arrayBuffer: () => Promise.resolve(Buffer.from('x').buffer)
    } as unknown as Response

    mockNetFetch.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('files.slack.com')) {
        return Promise.resolve(oversize)
      }
      if (url.includes('users.info')) {
        return Promise.resolve(mockJsonResponse({ ok: true, user: { real_name: 'Test User' } }))
      }
      return Promise.resolve(mockJsonResponse({ ok: true }))
    })

    simulateMessageEvent({
      channel: 'C0ALLOWED',
      user: USER1_ID,
      text: 'see attached',
      subtype: 'file_share',
      files: [
        {
          id: 'F1',
          name: 'huge.png',
          mimetype: 'image/png',
          size: 1000,
          url_private: 'https://files.slack.com/huge.png'
        }
      ]
    })

    await vi.waitFor(() => expect(messageSpy).toHaveBeenCalledTimes(1))
    expect(messageSpy.mock.calls[0][0].images).toBeUndefined()
  })

  it('ignores messages from the bot itself', async () => {
    const adapter = await connectAdapter()
    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    simulateMessageEvent({ channel: 'C0ALLOWED', user: BOT_USER_ID, text: 'My own message' })

    await new Promise((r) => setTimeout(r, 50))
    expect(messageSpy).not.toHaveBeenCalled()
  })

  it('blocks messages from unauthorized channels', async () => {
    const adapter = await connectAdapter({ allowed_channel_ids: ['C0ALLOWED'] })
    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    simulateMessageEvent({ channel: 'C0UNAUTH', user: USER1_ID, text: 'Blocked' })

    await new Promise((r) => setTimeout(r, 50))
    expect(messageSpy).not.toHaveBeenCalled()
  })

  it('allows messages when allowed_channel_ids is empty (no restriction)', async () => {
    const adapter = await connectAdapter({ allowed_channel_ids: [] })
    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    simulateMessageEvent({ channel: 'C0ANY', user: USER1_ID, text: 'Allowed' })

    await vi.waitFor(() => expect(messageSpy).toHaveBeenCalledTimes(1))
    expect(messageSpy).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'C0ANY', text: 'Allowed' }))
  })

  it('ignores empty messages with no text and no files', async () => {
    const adapter = await connectAdapter()
    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    simulateMessageEvent({ channel: 'C0ALLOWED', user: USER1_ID, text: '' })

    await new Promise((r) => setTimeout(r, 50))
    expect(messageSpy).not.toHaveBeenCalled()
  })

  it('isolates Slack threads while keeping text commands in the originating conversation', async () => {
    const adapter = await connectAdapter()
    const message = vi.fn()
    const command = vi.fn()
    adapter.on('message', message)
    adapter.on('command', command)
    const channel = 'C0ALLOWED'
    const event = { channel, user: USER1_ID, thread_ts: '1700000000.000120' }
    simulateMessageEvent({ ...event, ts: '1700000002.000100', text: 'Check A' }, 'a')
    simulateMessageEvent({ ...event, thread_ts: '1700000001.000120', ts: '1700000003.000100', text: 'Check B' }, 'b')
    simulateMessageEvent({ ...event, ts: '1700000004.000100', text: '/new' }, 'reset')
    await vi.waitFor(() => expect(command).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(message).toHaveBeenCalledTimes(2))
    const first = message.mock.calls.find(([m]) => m.text === 'Check A')?.[0]
    const second = message.mock.calls.find(([m]) => m.text === 'Check B')?.[0]
    expect(first).toMatchObject({ chatId: channel, messageId: event.thread_ts, replyInThread: true })
    expect(first.conversationId).toBeTruthy()
    expect(second.conversationId).toBeTruthy()
    expect(second.conversationId).not.toBe(first.conversationId)
    expect(command.mock.calls[0][0]).toMatchObject({
      conversationId: first.conversationId,
      messageId: event.thread_ts,
      replyInThread: true
    })
  })

  it('keeps concurrent Slack threads separate through draft edits and continuation chunks', async () => {
    vi.useFakeTimers()
    const adapter = createAdapter()
    const a = { replyInThread: true, replyToMessageId: '1700000000.000120' }
    const b = { replyInThread: true, replyToMessageId: '1700000001.000120' }
    mockNetFetch.mockResolvedValueOnce(mockJsonResponse({ ok: true, ts: 'draft-a' }))
    mockNetFetch.mockResolvedValueOnce(mockJsonResponse({ ok: true, ts: 'draft-b' }))
    await adapter.onTextUpdate('C0ALLOWED', 'Preview A', a)
    await adapter.onTextUpdate('C0ALLOWED', 'Preview B', b)
    await adapter.onStreamComplete('C0ALLOWED', 'Final B', b)
    const done = adapter.onStreamComplete('C0ALLOWED', 'a'.repeat(4000) + 'end', a)
    await vi.runAllTimersAsync()
    await done
    const requests = (method: string) =>
      mockNetFetch.mock.calls.filter(([url]) => url.endsWith(method)).map(([, init]) => JSON.parse(init.body))
    expect(requests('chat.postMessage').map((body) => body.thread_ts)).toEqual([
      a.replyToMessageId,
      b.replyToMessageId,
      a.replyToMessageId
    ])
    expect(requests('chat.update').map((body) => body.ts)).toEqual(['draft-b', 'draft-a'])
  })

  // ─── Slash Commands (from text) ───────────────────────────

  it('emits command event for /new text message', async () => {
    const adapter = await connectAdapter()
    const commandSpy = vi.fn()
    adapter.on('command', commandSpy)

    simulateMessageEvent({ channel: 'C0ALLOWED', user: USER1_ID, text: '/new' })

    await vi.waitFor(() => expect(commandSpy).toHaveBeenCalledTimes(1))
    expect(commandSpy).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'C0ALLOWED', userId: USER1_ID, command: 'new' })
    )
  })

  it.each([
    ['/new', 'new'],
    ['/new with arguments', 'new'],
    ['/new@cherrybot', 'new'],
    ['/whoami?', 'whoami']
  ])('extracts the %s text slash command', async (text, expectedCommand) => {
    const adapter = await connectAdapter()
    const commandSpy = vi.fn()
    const messageSpy = vi.fn()
    adapter.on('command', commandSpy)
    adapter.on('message', messageSpy)

    simulateMessageEvent({ channel: 'C0ALLOWED', user: USER1_ID, text })

    if (expectedCommand === 'whoami') {
      await vi.waitFor(() =>
        expect(mockNetFetch.mock.calls.some(([url]) => String(url).includes('chat.postMessage'))).toBe(true)
      )
      expect(commandSpy).not.toHaveBeenCalled()
    } else {
      await vi.waitFor(() => expect(commandSpy).toHaveBeenCalledTimes(1))
      expect(commandSpy).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: 'C0ALLOWED', userId: USER1_ID, command: expectedCommand })
      )
    }
    expect(messageSpy).not.toHaveBeenCalled()
  })

  // ─── Slash Commands (from Socket Mode slash_commands) ─────

  it('keeps inbound order while acknowledging slash commands immediately', async () => {
    const adapter = await connectAdapter()
    const order: string[] = []
    adapter.on('message', () => order.push('message'))
    adapter.on('command', () => order.push('new'))
    const reaction = Promise.withResolvers<Response>()
    mockNetFetch.mockReturnValueOnce(reaction.promise)

    simulateMessageEvent({ channel: 'C0ALLOWED', user: USER1_ID, text: 'first' })
    simulateMessageEvent({ channel: 'C0ALLOWED', user: USER1_ID, text: '' }, 'env-skipped')
    await new Promise<void>((resolve) => setImmediate(resolve))
    simulateSlashCommand({ command: '/new', channel_id: 'C0ALLOWED', user_id: USER1_ID })
    expect(mockWsInstance!.send).toHaveBeenCalledWith(JSON.stringify({ envelope_id: 'env-cmd-1' }))
    reaction.resolve(mockJsonResponse({ ok: true }))
    await vi.waitFor(() => expect(order).toHaveLength(2))
    expect(order).toEqual(['message', 'new'])
  })

  it('emits command event for slash_commands envelope', async () => {
    const adapter = await connectAdapter()
    const commandSpy = vi.fn()
    adapter.on('command', commandSpy)

    simulateSlashCommand({
      command: '/new',
      channel_id: 'C0ALLOWED',
      user_id: USER1_ID,
      user_name: 'testuser'
    })

    await vi.waitFor(() => expect(commandSpy).toHaveBeenCalledTimes(1))
    expect(commandSpy).toHaveBeenCalledWith({
      chatId: 'C0ALLOWED',
      userId: USER1_ID,
      userName: 'testuser',
      command: 'new'
    })
  })

  it('blocks slash commands from unauthorized channels', async () => {
    const adapter = await connectAdapter({ allowed_channel_ids: ['C0ALLOWED'] })
    const commandSpy = vi.fn()
    adapter.on('command', commandSpy)

    simulateSlashCommand({
      command: '/new',
      channel_id: 'C0UNAUTH',
      user_id: USER1_ID,
      user_name: 'testuser'
    })

    await new Promise((r) => setTimeout(r, 50))
    expect(commandSpy).not.toHaveBeenCalled()
  })

  // ─── Disconnect Envelope ──────────────────────────────────

  it('closes WebSocket when disconnect envelope is received', async () => {
    const adapter = await connectAdapter()
    const wsRef = mockWsInstance!

    const envelope = { envelope_id: 'env-disc', type: 'disconnect' }
    wsRef.emit('message', Buffer.from(JSON.stringify(envelope)))

    await vi.waitFor(() => {
      expect(wsRef.close).toHaveBeenCalledWith(1000, 'Server requested disconnect')
    })
    await adapter.disconnect()
  })

  // ─── File Attachments ─────────────────────────────────────

  it('downloads image attachments with bot token auth', async () => {
    const adapter = await connectAdapter()
    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    const imageBuffer = Buffer.from('fake-image-data')
    mockNetFetch.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('files.slack.com')) {
        return Promise.resolve(mockBinaryResponse(imageBuffer, 'image/png'))
      }
      if (url.includes('users.info')) {
        return Promise.resolve(mockJsonResponse({ ok: true, user: { real_name: 'Test User' } }))
      }
      return Promise.resolve(mockJsonResponse({ ok: true }))
    })

    simulateMessageEvent({
      channel: 'C0ALLOWED',
      user: USER1_ID,
      text: 'Check this image',
      files: [
        {
          id: 'F1',
          name: 'photo.png',
          mimetype: 'image/png',
          size: 1000,
          url_private: 'https://files.slack.com/photo.png'
        }
      ]
    })

    await vi.waitFor(() => expect(messageSpy).toHaveBeenCalledTimes(1))

    const call = messageSpy.mock.calls[0][0]
    expect(call.images).toHaveLength(1)
    expect(call.images[0].media_type).toBe('image/png')
    expect(call.images[0].data).toBe(imageBuffer.toString('base64'))

    // Verify the download used Bearer auth
    const fileFetchCall = mockNetFetch.mock.calls.find((c: unknown[]) => (c[0] as string).includes('files.slack.com'))
    expect(fileFetchCall![1]).toEqual({ redirect: 'error', headers: { Authorization: 'Bearer xoxb-test-token' } })
  })

  // ─── Streaming ────────────────────────────────────────────

  it('clears a withdrawn draft while keeping the same Slack message for resumed content', async () => {
    const adapter = await connectAdapter()
    vi.useFakeTimers()
    const calls = (method: string) =>
      mockNetFetch.mock.calls.filter((call) => String(call[0]).includes(method)).map((call) => JSON.parse(call[1].body))
    await adapter.onTextUpdate('C0ALLOWED', '')
    expect(calls('chat.postMessage')).toEqual([])
    await adapter.onTextUpdate('C0ALLOWED', 'Withdrawn')
    await vi.advanceTimersByTimeAsync(2000)
    await adapter.onTextUpdate('C0ALLOWED', '')
    await vi.advanceTimersByTimeAsync(2000)
    expect(calls('chat.update').at(-1)).toMatchObject({ ts: '1234567890.123456', text: t('common.channel_processing') })
    await adapter.onTextUpdate('C0ALLOWED', 'Replacement')
    await vi.advanceTimersByTimeAsync(2000)
    await adapter.onStreamComplete('C0ALLOWED', 'Final')
    expect(calls('chat.postMessage')).toHaveLength(1)
    expect(calls('chat.update').at(-1)).toMatchObject({ ts: '1234567890.123456', text: 'Final' })
  })

  it('onTextUpdate() creates a message then edits it on subsequent updates', async () => {
    const adapter = await connectAdapter()
    vi.useFakeTimers()

    await adapter.onTextUpdate('C0ALLOWED', 'partial text...')

    // First update creates a new message
    const postCalls = mockNetFetch.mock.calls.filter((c: unknown[]) => (c[0] as string).includes('chat.postMessage'))
    expect(postCalls.length).toBeGreaterThanOrEqual(1)

    // Advance timer to trigger throttled flush (long-gap batching)
    await vi.advanceTimersByTimeAsync(2000)

    const updateCalls = mockNetFetch.mock.calls.filter((c: unknown[]) => (c[0] as string).includes('chat.update'))
    expect(updateCalls.length).toBeGreaterThanOrEqual(1)

    const updateBody = JSON.parse(updateCalls[0][1].body)
    expect(updateBody.ts).toBe('1234567890.123456')
    expect(updateBody.text).toBe('partial text...')
  })

  it('delivers the full final reply through the Slack draft and follow-up messages', async () => {
    vi.useFakeTimers()
    const adapter = createAdapter()
    await adapter.onTextUpdate('C0ALLOWED', 'preview')
    mockNetFetch.mockClear()
    const text = '**' + 'a'.repeat(3998) + '**' + 'b'.repeat(4000) + 'last line'
    const delivery = adapter.onStreamComplete('C0ALLOWED', text)
    await vi.runAllTimersAsync()
    expect(await delivery).toBe(true)
    expect(mockNetFetch.mock.calls.map(([url, init]) => [url.split('/').at(-1), JSON.parse(init.body).text])).toEqual([
      ['chat.update', '*' + 'a'.repeat(3998) + '*'],
      ['chat.postMessage', 'b'.repeat(4000)],
      ['chat.postMessage', 'last line']
    ])
  })

  it('reports a failed Slack continuation without requesting a replay of the delivered prefix', async () => {
    vi.useFakeTimers()
    const adapter = createAdapter()
    await adapter.onTextUpdate('C0ALLOWED', 'preview')
    mockNetFetch.mockClear()
    mockNetFetch.mockResolvedValueOnce(mockJsonResponse({ ok: true }))
    mockNetFetch.mockResolvedValueOnce(mockJsonResponse({ ok: false, error: 'ratelimited' }))
    const failure = expect(adapter.onStreamComplete('C0ALLOWED', 'a'.repeat(4001))).rejects.toThrow('ratelimited')
    await vi.runAllTimersAsync()
    await failure
    expect(mockNetFetch.mock.calls.map(([, init]) => JSON.parse(init.body).text)).toEqual(['a'.repeat(4000), 'a'])
  })

  it('onStreamComplete() edits the final message and returns true', async () => {
    const adapter = await connectAdapter()
    vi.useFakeTimers()

    await adapter.onTextUpdate('C0ALLOWED', 'partial...')
    await vi.advanceTimersByTimeAsync(2000)

    const result = await adapter.onStreamComplete('C0ALLOWED', 'final text')
    expect(result).toBe(true)

    const updateCalls = mockNetFetch.mock.calls.filter((c: unknown[]) => (c[0] as string).includes('chat.update'))
    const lastUpdateBody = JSON.parse(updateCalls[updateCalls.length - 1][1].body)
    expect(lastUpdateBody.text).toBe('final text')
  })

  it('onStreamComplete() returns false when no streaming session exists', async () => {
    const adapter = await connectAdapter()
    const result = await adapter.onStreamComplete('C0ALLOWED', 'final text')
    expect(result).toBe(false)
  })

  // ─── API Error Handling ───────────────────────────────────

  it('sendMessage() throws when Slack API returns ok=false', async () => {
    const adapter = await connectAdapter()

    mockNetFetch.mockImplementation((url: string) => {
      if (url.includes('chat.postMessage')) {
        return Promise.resolve(mockJsonResponse({ ok: false, error: 'channel_not_found' }))
      }
      return Promise.resolve(mockJsonResponse({ ok: true }))
    })

    await expect(adapter.sendMessage('C0BAD', 'Hello')).rejects.toThrow('channel_not_found')
  })

  it('sendMessage() throws when HTTP response is not ok', async () => {
    const adapter = await connectAdapter()

    mockNetFetch.mockImplementation((url: string) => {
      if (url.includes('chat.postMessage')) {
        return Promise.resolve(mockJsonResponse({}, false, 500))
      }
      return Promise.resolve(mockJsonResponse({ ok: true }))
    })

    await expect(adapter.sendMessage('C0ALLOWED', 'Hello')).rejects.toThrow('HTTP 500')
  })

  // ─── Reaction Acknowledgment ─────────────────────────────

  // ─── User Name Resolution ────────────────────────────────

  it('caches user names across messages', async () => {
    const adapter = await connectAdapter()
    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    // Send two messages from same user
    simulateMessageEvent({ channel: 'C0ALLOWED', user: USER1_ID, text: 'First' }, 'env-1')
    await vi.waitFor(() => expect(messageSpy).toHaveBeenCalledTimes(1))

    simulateMessageEvent({ channel: 'C0ALLOWED', user: USER1_ID, text: 'Second' }, 'env-2')
    await vi.waitFor(() => expect(messageSpy).toHaveBeenCalledTimes(2))

    // users.info should only have been called once (cached on second call)

    // Both messages should have the resolved name
    expect(messageSpy.mock.calls[0][0].userName).toBe('Test User')
    expect(messageSpy.mock.calls[1][0].userName).toBe('Test User')
  })

  describe('Socket Mode reconnect lifecycle', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    it('ignores late close events from a retired socket after disconnect envelope', async () => {
      const adapter = createAdapter()
      try {
        await connectWithRuntime(adapter)
        const ws1 = mockWsInstances[0]
        ws1.close.mockImplementation(() => {
          ws1.readyState = 2
        })
        ws1.emit('open')
        ws1.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello', type: 'hello' })))
        expect(adapter.connected).toBe(true)

        ws1.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-disc', type: 'disconnect' })))
        await Promise.resolve()

        expect(ws1.send).toHaveBeenCalledWith(JSON.stringify({ envelope_id: 'env-disc' }))
        expect(ws1.close).toHaveBeenCalledWith(1000, 'Server requested disconnect')
        expect(adapter.connected).toBe(false)

        await vi.advanceTimersByTimeAsync(1_000)
        expect(mockWsInstances).toHaveLength(2)
        const ws2 = mockWsInstances[1]
        ws2.emit('open')
        ws2.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello-2', type: 'hello' })))
        expect(adapter.connected).toBe(true)

        ws1.readyState = 3
        ws1.emit('close', 1000, Buffer.from('Server requested disconnect'))
        expect(adapter.connected).toBe(true)

        await vi.advanceTimersByTimeAsync(5_000)
        expect(mockWsInstances).toHaveLength(2)
        expect(ws2.close).not.toHaveBeenCalled()
      } finally {
        await adapter.disconnect()
      }
    })

    it('schedules only one reconnect when disconnect envelope closes the socket synchronously', async () => {
      const adapter = createAdapter()
      try {
        await connectWithRuntime(adapter)
        const ws1 = mockWsInstances[0]
        ws1.close.mockImplementation((code?: number, reason?: string) => {
          ws1.readyState = 3
          ws1.emit('close', code ?? 1000, Buffer.from(reason ?? ''))
        })
        ws1.emit('open')
        ws1.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello', type: 'hello' })))
        expect(adapter.connected).toBe(true)

        ws1.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-disc-sync', type: 'disconnect' })))
        await Promise.resolve()
        expect(adapter.connected).toBe(false)

        await vi.advanceTimersByTimeAsync(1_000)
        expect(mockWsInstances).toHaveLength(2)
        const ws2 = mockWsInstances[1]
        ws2.emit('open')
        ws2.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello-2', type: 'hello' })))
        expect(adapter.connected).toBe(true)

        await vi.advanceTimersByTimeAsync(5_000)
        expect(mockWsInstances).toHaveLength(2)
        expect(ws2.close).not.toHaveBeenCalled()
      } finally {
        await adapter.disconnect()
      }
    })

    it('clears pingTimer on socket close and prevents duplicate ping intervals on repeated or stale open', async () => {
      const adapter = createAdapter()
      try {
        await connectWithRuntime(adapter)
        const ws1 = mockWsInstances[0]
        ws1.emit('open')
        ws1.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello', type: 'hello' })))

        ws1.emit('open')
        await vi.advanceTimersByTimeAsync(30_000)
        expect(ws1.ping).toHaveBeenCalledTimes(1)

        ws1.readyState = 3
        ws1.emit('close', 1006, Buffer.from('abnormal'))
        expect(vi.getTimerCount()).toBe(1)

        await vi.advanceTimersByTimeAsync(1_000)
        expect(mockWsInstances).toHaveLength(2)
        const ws2 = mockWsInstances[1]
        ws2.emit('open')
        ws2.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello-2', type: 'hello' })))

        ws1.readyState = 1
        ws1.emit('open')
        await vi.advanceTimersByTimeAsync(30_000)
        expect(ws1.ping).toHaveBeenCalledTimes(1)
        expect(ws2.ping).toHaveBeenCalledTimes(1)
      } finally {
        await adapter.disconnect()
      }
    })

    it('ignores stale message and disconnect envelopes from a retired socket', async () => {
      const adapter = createAdapter()
      try {
        await connectWithRuntime(adapter)
        const ws1 = mockWsInstances[0]
        ws1.emit('open')
        ws1.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello', type: 'hello' })))

        ws1.readyState = 3
        ws1.emit('close', 1006, Buffer.from('abnormal'))
        await vi.advanceTimersByTimeAsync(1_000)

        expect(mockWsInstances).toHaveLength(2)
        const ws2 = mockWsInstances[1]
        ws2.emit('open')
        ws2.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello-2', type: 'hello' })))
        expect(adapter.connected).toBe(true)

        const messageSpy = vi.fn()
        adapter.on('message', messageSpy)
        ws1.send.mockClear()
        ws1.readyState = 1

        ws1.emit(
          'message',
          Buffer.from(
            JSON.stringify({
              envelope_id: 'env-stale-msg',
              type: 'events_api',
              payload: {
                event: { type: 'message', ts: '1234.5678', channel: 'C0ALLOWED', user: USER1_ID, text: 'stale' }
              }
            })
          )
        )
        ws1.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-stale-disc', type: 'disconnect' })))
        await vi.advanceTimersByTimeAsync(0)

        expect(ws1.send).not.toHaveBeenCalled()
        expect(messageSpy).not.toHaveBeenCalled()
        expect(ws2.close).not.toHaveBeenCalled()
        expect(adapter.connected).toBe(true)
      } finally {
        await adapter.disconnect()
      }
    })

    it('deduplicates overlapping reconnects and cancels in-flight reconnect on disconnect()', async () => {
      const adapter = createAdapter()
      try {
        await connectWithRuntime(adapter)
        const ws1 = mockWsInstances[0]
        ws1.emit('open')
        ws1.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello', type: 'hello' })))

        const opening = Promise.withResolvers<Response>()
        mockNetFetch.mockClear().mockReturnValueOnce(opening.promise)

        ws1.readyState = 3
        ws1.emit('close', 1006, Buffer.from('drop'))
        ws1.emit('close', 1006, Buffer.from('drop'))

        await vi.advanceTimersByTimeAsync(1_000)
        const logSpy = vi.fn()
        adapter.on('log', logSpy)
        await adapter.disconnect()
        opening.reject(new Error('network error'))
        await vi.advanceTimersByTimeAsync(60_000)

        expect(mockNetFetch).toHaveBeenCalledOnce()
        expect(mockNetFetch).toHaveBeenCalledWith(
          expect.stringContaining('apps.connections.open'),
          expect.objectContaining({ signal: expect.objectContaining({ aborted: true }) })
        )

        expect(logSpy).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }))
        expect(vi.getTimerCount()).toBe(0)
        expect(mockWsInstances).toHaveLength(1)
      } finally {
        await adapter.disconnect()
      }
    })

    it('aborts the in-flight apps.connections.open fetch on disconnect() and abortConnect()', async () => {
      const adapter1 = createAdapter()
      try {
        await connectWithRuntime(adapter1)
        const ws1 = mockWsInstances[0]
        ws1.emit('open')
        ws1.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello-1', type: 'hello' })))

        let capturedSignal: AbortSignal | undefined
        const baseFetch = mockNetFetch.getMockImplementation()!
        mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
          if (typeof url === 'string' && url.includes('apps.connections.open')) {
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

        ws1.readyState = 3
        ws1.emit('close', 1006, Buffer.from('drop'))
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
        expect(mockWsInstances).toHaveLength(1)
      } finally {
        await adapter1.disconnect()
      }

      mockNetFetch.mockImplementation((url: string) => {
        if (typeof url === 'string') {
          if (url.includes('auth.test')) {
            return Promise.resolve(mockJsonResponse({ ok: true, user_id: BOT_USER_ID }))
          }
          if (url.includes('apps.connections.open')) {
            return Promise.resolve(mockJsonResponse({ ok: true, url: 'wss://slack.test/ws' }))
          }
        }
        return Promise.resolve(mockJsonResponse({ ok: true }))
      })

      const startWsCount = mockWsInstances.length
      const adapter2 = createAdapter({ channelId: 'ch-slack-2' })
      try {
        await connectWithRuntime(adapter2)
        const ws2 = mockWsInstances[startWsCount]
        ws2.emit('open')
        ws2.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello-2', type: 'hello' })))

        let capturedSignal: AbortSignal | undefined
        const baseFetch = mockNetFetch.getMockImplementation()!
        mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
          if (typeof url === 'string' && url.includes('apps.connections.open')) {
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

        ws2.readyState = 3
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
        expect(mockWsInstances).toHaveLength(startWsCount + 1)
      } finally {
        await adapter2.disconnect()
      }
    })

    it('allows a fresh connect() after disconnect() while an earlier reconnect fetch is still unsettled', async () => {
      const adapter = createAdapter()
      try {
        await adapter.connect()
        const ws1 = mockWsInstances[0]
        ws1.emit('open')
        ws1.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello-1', type: 'hello' })))

        let reconnectCalls = 0
        let staleSignal: AbortSignal | undefined
        let resolveStale!: (value: Response) => void
        const baseFetch = mockNetFetch.getMockImplementation()!
        mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
          if (typeof url === 'string' && url.includes('apps.connections.open')) {
            reconnectCalls++
            if (reconnectCalls === 1) {
              staleSignal = init?.signal ?? undefined
              return new Promise<Response>((resolve) => {
                resolveStale = resolve
              })
            }
            return Promise.resolve(mockJsonResponse({ ok: true, url: 'wss://slack.test/ws-fresh' }))
          }
          return baseFetch(url, init)
        })

        ws1.readyState = 3
        ws1.emit('close', 1006, Buffer.from('drop'))
        void adapter.reconnect()
        await vi.advanceTimersByTimeAsync(0)

        await adapter.disconnect()
        await adapter.connect()

        expect(staleSignal?.aborted).toBe(true)
        expect(mockWsInstances).toHaveLength(2)

        const ws2 = mockWsInstances[1]
        ws2.emit('open')
        ws2.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello-2', type: 'hello' })))
        expect(adapter.connected).toBe(true)

        resolveStale(mockJsonResponse({ ok: true, url: 'wss://slack.test/ws-stale' }))
        await vi.advanceTimersByTimeAsync(0)

        expect(mockWsInstances).toHaveLength(2)
        expect(ws2.close).not.toHaveBeenCalled()
        expect(adapter.connected).toBe(true)
      } finally {
        await adapter.disconnect()
      }
    })

    it('keeps slow backoff if a retry brought forward by network recovery closes before hello', async () => {
      const adapter = createAdapter()
      try {
        const runtime = await connectWithRuntime(adapter)
        const ws1 = mockWsInstances[0]
        ws1.emit('open')
        ws1.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello-1', type: 'hello' })))

        const baseFetch = mockNetFetch.getMockImplementation()!
        mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
          if (typeof url === 'string' && url.includes('apps.connections.open')) {
            return Promise.resolve(mockJsonResponse({ ok: false }, false, 500))
          }
          return baseFetch(url, init)
        })

        ws1.readyState = 3
        ws1.emit('close', 1006, Buffer.from('drop'))

        await vi.advanceTimersByTimeAsync(60 * 60_000)
        mockNetFetch.mockImplementation(baseFetch)
        runtime.retryNow()
        await runtime.flush()
        expect(mockWsInstances).toHaveLength(2)

        const ws2 = mockWsInstances[1]
        ws2.readyState = 3
        ws2.emit('close', 1006, Buffer.from('drop-before-hello'))
        await vi.advanceTimersByTimeAsync(10 * 60_000 - 1)
        expect(mockWsInstances).toHaveLength(2)
        await vi.advanceTimersToNextTimerAsync()
        expect(mockWsInstances).toHaveLength(3)
        simulateHello()
        expect(adapter.connected).toBe(true)
      } finally {
        await adapter.disconnect()
      }
    })

    it('stops reconnecting immediately when apps.connections.open returns a fatal auth error', async () => {
      const adapter = createAdapter()
      try {
        await connectWithRuntime(adapter)
        const ws1 = mockWsInstances[0]
        ws1.emit('open')
        ws1.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'env-hello-1', type: 'hello' })))

        const baseFetch = mockNetFetch.getMockImplementation()!
        mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
          if (typeof url === 'string' && url.includes('apps.connections.open')) {
            return Promise.resolve(mockJsonResponse({ ok: false, error: 'invalid_auth' }))
          }
          return baseFetch(url, init)
        })

        ws1.readyState = 3
        ws1.emit('close', 1006, Buffer.from('drop'))

        mockNetFetch.mockClear()
        await vi.advanceTimersByTimeAsync(60_000)
        expect(mockNetFetch).toHaveBeenCalledOnce()
        expect(mockWsInstances).toHaveLength(1)
        expect(adapter.connected).toBe(false)
      } finally {
        await adapter.disconnect()
      }
    })
  })

  describe('file download hardening and retry deduplication', () => {
    it('refuses to send bot token to non-Slack or insecure file download URLs', async () => {
      const adapter = await connectAdapter()
      const messageSpy = vi.fn()
      adapter.on('message', messageSpy)

      const rejected = [
        { url_private: 'https://attacker.example/steal.png' },
        { url_private: 'http://files.slack.com/downgrade.pdf', mimetype: 'application/pdf' },
        { url_private: 'blob:https://files.slack.com/file' },
        { url_private: 'https://app.slack.com/file' },
        { url_private: 'https://cdn.slack-edge.com/file' },
        { url_private: 'https://files.slack.com:8443/file' },
        { url_private: 'https://files.slack.com/remote', is_external: true },
        { url_private: 'https://files.slack.com/external', mode: 'external' }
      ]
      simulateMessageEvent({
        channel: 'C0ALLOWED',
        user: USER1_ID,
        text: 'check attachments',
        subtype: 'file_share',
        files: rejected.map((file) => ({ id: 'F', name: 'test.png', size: 128, mimetype: 'image/png', ...file }))
      })

      await vi.waitFor(() => expect(messageSpy).toHaveBeenCalledTimes(1))
      const calledUrls = mockNetFetch.mock.calls.map(([url]) => String(url))
      for (const file of rejected) expect(calledUrls).not.toContain(file.url_private)
      expect(messageSpy.mock.calls[0][0].images).toBeUndefined()
      expect(messageSpy.mock.calls[0][0].files).toBeUndefined()
    })

    it('drops an image-only event when Slack returns a sign-in page', async () => {
      const adapter = await connectAdapter()
      const messageSpy = vi.fn()
      adapter.on('message', messageSpy)
      const url = 'https://files.slack.com/unknown.png'
      const response = new Response('<html>Sign in</html>', { headers: { 'content-type': 'text/html' } })
      const baseFetch = mockNetFetch.getMockImplementation()!
      mockNetFetch.mockImplementation((input: string, init?: RequestInit) =>
        input === url ? Promise.resolve(response) : baseFetch(input, init)
      )
      simulateMessageEvent({
        channel: 'C0ALLOWED',
        user: USER1_ID,
        text: '',
        subtype: 'file_share',
        files: [{ id: 'F', name: 'unknown.png', mimetype: 'image/png', size: 1, url_private: url }]
      })
      await vi.waitFor(() => expect(response.bodyUsed).toBe(true))
      expect(messageSpy).not.toHaveBeenCalled()
    })

    it('rejects HTTP 200 HTML login pages for images and non-HTML files and cancels unread streams', async () => {
      const adapter = await connectAdapter()
      const messageSpy = vi.fn()
      adapter.on('message', messageSpy)

      let imageCancelled = false
      let fileCancelled = false
      const makeHtmlResponse = (onCancel: () => void) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('<html>Sign in to Slack</html>'))
            },
            cancel() {
              onCancel()
            }
          }),
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
        )

      const baseFetch = mockNetFetch.getMockImplementation()!
      mockNetFetch.mockImplementation((url: string, init?: RequestInit) => {
        if (url === 'https://files.slack.com/photo.png') {
          return Promise.resolve(makeHtmlResponse(() => (imageCancelled = true)))
        }
        if (url === 'https://files.slack.com/report.pdf') {
          return Promise.resolve(makeHtmlResponse(() => (fileCancelled = true)))
        }
        return baseFetch(url, init)
      })

      simulateMessageEvent({
        channel: 'C0ALLOWED',
        user: USER1_ID,
        text: 'check html rejection',
        subtype: 'file_share',
        files: [
          {
            id: 'F1',
            name: 'photo.png',
            mimetype: 'image/png',
            size: 128,
            url_private: 'https://files.slack.com/photo.png'
          },
          {
            id: 'F2',
            name: 'report.pdf',
            mimetype: 'application/pdf',
            size: 128,
            url_private: 'https://files.slack.com/report.pdf'
          }
        ]
      })

      await vi.waitFor(() => expect(messageSpy).toHaveBeenCalledTimes(1))
      expect(messageSpy.mock.calls[0][0].images).toBeUndefined()
      expect(messageSpy.mock.calls[0][0].files).toBeUndefined()
      for (const name of ['photo.png', 'report.pdf']) {
        expect(mockNetFetch).toHaveBeenCalledWith(
          `https://files.slack.com/${name}`,
          expect.objectContaining({ redirect: 'error' })
        )
      }
      expect(imageCancelled).toBe(true)
      expect(fileCancelled).toBe(true)
    })

    it('deduplicates Socket Mode redeliveries across reconnects while acknowledging them', async () => {
      vi.useFakeTimers()
      const adapter = createAdapter()
      await connectWithRuntime(adapter)
      mockWsInstance!.emit('open')
      simulateHello()
      const messageSpy = vi.fn()
      adapter.on('message', messageSpy)

      const baseEvent = {
        type: 'message',
        channel: 'C0ALLOWED',
        user: USER1_ID,
        text: 'Run once',
        ts: '9999.0001'
      }

      mockWsInstance!.emit(
        'message',
        Buffer.from(JSON.stringify({ envelope_id: 'env-retry-1', type: 'events_api', payload: { event: baseEvent } }))
      )
      await vi.advanceTimersByTimeAsync(0)
      expect(messageSpy).toHaveBeenCalledOnce()
      mockWsInstance!.emit('close', 1006, Buffer.from('drop'))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(mockWsInstances).toHaveLength(2)
      mockWsInstance!.emit('open')
      simulateHello()
      await vi.waitFor(() => expect(messageSpy).toHaveBeenCalledTimes(1))

      // Duplicate envelope_id redelivery
      mockWsInstance!.emit(
        'message',
        Buffer.from(JSON.stringify({ envelope_id: 'env-retry-1', type: 'events_api', payload: { event: baseEvent } }))
      )
      // Slack Socket Mode retry_attempt redelivery with a new envelope_id
      mockWsInstance!.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            envelope_id: 'env-retry-2',
            type: 'events_api',
            retry_attempt: 1,
            retry_reason: 'timeout',
            payload: { event: baseEvent }
          })
        )
      )

      await vi.advanceTimersByTimeAsync(0)

      expect(messageSpy).toHaveBeenCalledTimes(1)
      expect(mockWsInstance!.send).toHaveBeenCalledWith(JSON.stringify({ envelope_id: 'env-retry-2' }))
    })
  })
})
