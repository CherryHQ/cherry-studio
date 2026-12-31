import type { NormalizedMessage, RejectEvent, RejectReason } from '@larksuiteoapi/node-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const registrationMocks = vi.hoisted(() => ({ begin: vi.fn(), poll: vi.fn() }))
const loggerMocks = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), silly: vi.fn() }))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => loggerMocks
  }
}))

vi.mock('electron', () => ({
  app: { getPath: () => '/mock/userData' },
  nativeTheme: { themeSource: '', shouldUseDarkColors: false },
  net: { fetch: vi.fn() }
}))

vi.mock('../../../../../MainWindowService', () => ({
  windowService: { getMainWindow: () => null }
}))

vi.mock('../feishu/FeishuAppRegistration', () => ({
  registrationBegin: registrationMocks.begin,
  registrationPoll: registrationMocks.poll
}))

vi.mock('@main/i18n', () => ({
  t: (key: string) => key
}))

const mockUnsubscribe = vi.fn()
const mockWsClose = vi.fn()
const mockConnect = vi.fn()
const mockDisconnect = vi.fn()
const mockSend = vi.fn()
const mockStream = vi.fn()
const mockMessageResourceGet = vi.fn()
const mockAddReaction = vi.fn()
const mockRemoveReaction = vi.fn()
const mockSetContent = vi.fn()
let channelHandlers: Record<string, (...args: any[]) => any> = {}
let channelOptions: Record<string, any> | undefined

const mockChannel = {
  rawWsClient: { close: mockWsClose },
  connect: mockConnect,
  disconnect: mockDisconnect,
  send: mockSend,
  stream: mockStream,
  rawClient: { im: { v1: { messageResource: { get: mockMessageResourceGet } } } },
  addReaction: mockAddReaction,
  removeReaction: mockRemoveReaction,
  on: vi.fn((handlers: Record<string, (...args: any[]) => any>) => {
    channelHandlers = handlers
    return mockUnsubscribe
  })
}

vi.mock('@larksuiteoapi/node-sdk', () => ({
  createLarkChannel: vi.fn((options) => {
    channelOptions = options
    return mockChannel
  }),
  Domain: { Feishu: 0, Lark: 1 },
  LoggerLevel: { info: 3 }
}))

import { ChannelRuntime, type ChannelRuntimeDesired } from '../../ChannelRuntime'
import { ChannelQrLoginError } from '../../utils'
import { createFeishuAdapter } from '../feishu/FeishuAdapter'
import { connectWithRuntime } from './connectWithRuntime'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function incomingMessage(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    messageId: 'msg-in-1',
    chatId: 'oc_123',
    chatType: 'p2p',
    senderId: 'ou_user1',
    senderName: 'Alice',
    content: 'Hello agent',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: Date.now(),
    ...overrides
  }
}

describe('FeishuAdapter', () => {
  beforeEach(() => {
    mockUnsubscribe.mockReset()
    mockWsClose.mockReset()
    mockConnect.mockReset().mockResolvedValue(undefined)
    mockDisconnect.mockReset().mockResolvedValue(undefined)
    mockSend.mockReset().mockResolvedValue({ messageId: 'msg-out-1' })
    mockMessageResourceGet.mockReset()
    mockAddReaction.mockReset().mockResolvedValue('rx-1')
    mockRemoveReaction.mockReset().mockResolvedValue(undefined)
    mockSetContent.mockReset().mockResolvedValue(undefined)
    mockStream.mockReset().mockImplementation(async (_chatId, input) => {
      await input.markdown({ messageId: 'stream-1', setContent: mockSetContent, append: vi.fn() })
      return { messageId: 'stream-1' }
    })
    mockChannel.on.mockClear()
    registrationMocks.begin.mockReset().mockRejectedValue(new Error('Registration unavailable'))
    registrationMocks.poll.mockReset()
    channelHandlers = {}
    channelOptions = undefined
  })

  afterEach(() => vi.useRealTimers())

  function createAdapter(overrides: Record<string, unknown> = {}): any {
    return createFeishuAdapter({
      channelId: (overrides.channelId as string) ?? 'ch-1',
      channelType: 'feishu',
      agentId: (overrides.agentId as string) ?? 'agent-1',
      channelConfig: {
        app_id: (overrides.app_id as string) ?? 'test-app-id',
        app_secret: (overrides.app_secret as string) ?? 'test-app-secret',
        encrypt_key: (overrides.encrypt_key as string) ?? '',
        verification_token: (overrides.verification_token as string) ?? '',
        allowed_chat_ids: (overrides.allowed_chat_ids as string[]) ?? ['oc_123'],
        domain: (overrides.domain as 'feishu' | 'lark') ?? 'feishu',
        ...(Object.hasOwn(overrides, 'mention_only') ? { mention_only: overrides.mention_only as boolean } : {})
      }
    })
  }

  it('reports connected only after the official channel handshake completes', async () => {
    let finishConnect!: () => void
    mockConnect.mockReturnValue(new Promise<void>((resolve) => (finishConnect = resolve)))
    const adapter = createAdapter()

    const connecting = adapter.connect()
    await Promise.resolve()

    expect(adapter.connected).toBe(false)
    finishConnect()
    await connecting
    expect(adapter.connected).toBe(true)
  })

  it('configures official connection health, mention policy, and channel user agent', async () => {
    const adapter = createAdapter({ domain: 'lark' })
    await adapter.connect()

    expect(channelOptions).toMatchObject({ appId: 'test-app-id', appSecret: 'test-app-secret' })
  })

  it('honors explicit Feishu mention_only=false', async () => {
    const adapter = createAdapter({ mention_only: false })
    await adapter.connect()

    expect(channelOptions?.policy.requireMention).toBe(false)
    expect(channelOptions?.policy.dmMode).toBe('open')
    expect(channelOptions?.policy.respondToMentionAll).toBe(false)
  })

  it('honors explicit Feishu mention_only=true', async () => {
    const adapter = createAdapter({ mention_only: true })
    await adapter.connect()

    expect(channelOptions?.policy.requireMention).toBe(true)
  })

  it('forwards configured event security to the WebSocket dispatcher', async () => {
    const adapter = createAdapter({
      encrypt_key: 'test-encrypt-key',
      verification_token: 'test-verification-token'
    })
    await adapter.connect()

    expect(channelOptions).toMatchObject({
      transport: 'websocket',
      webhook: {
        encryptKey: 'test-encrypt-key',
        verificationToken: 'test-verification-token'
      }
    })
  })

  it('keeps active stream listeners alive while the WebSocket reconnects', async () => {
    vi.useFakeTimers()
    const adapter = createAdapter()
    const statuses: Array<{ connected: boolean }> = []
    adapter.on('statusChange', (status) => statuses.push(status))
    await connectWithRuntime(adapter)

    channelHandlers.reconnecting()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockConnect).toHaveBeenCalledOnce()
    expect(adapter.connected).toBe(true)
    channelHandlers.reconnected()

    expect(statuses.map(({ connected }) => connected)).toEqual([true, true])
  })

  it('disconnects the official channel', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    await adapter.disconnect()
    expect(mockDisconnect).toHaveBeenCalledOnce()
    expect(adapter.connected).toBe(false)
  })

  it('does not reconnect the adapter when disconnect happens during the handshake', async () => {
    let finishConnect!: () => void
    mockConnect.mockReturnValue(new Promise<void>((resolve) => (finishConnect = resolve)))
    const adapter = createAdapter()

    const connecting = adapter.connect()
    await Promise.resolve()
    await adapter.disconnect()
    finishConnect()
    await connecting

    expect(adapter.connected).toBe(false)
    expect(mockDisconnect).toHaveBeenCalledOnce()
  })

  it('retries the initial handshake with backoff instead of staying down (REGRESSION channel-startup-retry)', async () => {
    vi.useFakeTimers()
    mockConnect.mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValueOnce(undefined)
    const adapter = createAdapter()
    const statuses: Array<{ connected: boolean }> = []
    adapter.on('statusChange', (status) => statuses.push(status))

    await connectWithRuntime(adapter)
    expect(adapter.connected).toBe(false)
    expect(mockConnect).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(mockConnect).toHaveBeenCalledTimes(2)
    expect(adapter.connected).toBe(true)
    expect(statuses.map((status) => status.connected)).toEqual([false, true])
  })

  it('backs off repeatedly while the network stays down (REGRESSION channel-startup-retry)', async () => {
    vi.useFakeTimers()
    mockConnect
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockResolvedValueOnce(undefined)
    const adapter = createAdapter()

    await connectWithRuntime(adapter)
    expect(mockConnect).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(mockConnect).toHaveBeenCalledTimes(2)
    expect(adapter.connected).toBe(false)

    await vi.advanceTimersByTimeAsync(2000)
    expect(mockConnect).toHaveBeenCalledTimes(3)
    expect(adapter.connected).toBe(true)
  })

  it('does not retry the initial handshake after disconnect (REGRESSION channel-startup-retry)', async () => {
    vi.useFakeTimers()
    mockConnect.mockRejectedValueOnce(new Error('fetch failed'))
    const adapter = createAdapter()

    const runtime = await connectWithRuntime(adapter)
    await runtime.dispose()
    await vi.advanceTimersByTimeAsync(60000)

    expect(mockConnect).toHaveBeenCalledTimes(1)
  })

  it('ignores every retired attempt callback after a failed handshake', async () => {
    vi.useFakeTimers()
    mockConnect.mockRejectedValue(new Error('late discovery'))
    const adapter = createAdapter()
    const messages = vi.fn()
    const commands = vi.fn()
    adapter.on('message', messages)
    adapter.on('command', commands)
    await connectWithRuntime(adapter)
    const retired = channelHandlers
    await vi.advanceTimersByTimeAsync(1000)
    expect(adapter.connected).toBe(false)
    const sendCount = mockSend.mock.calls.length
    retired.reconnected()
    retired.reconnecting()
    retired.reject({ chatId: 'oc_123', reason: 'policy' })
    retired.error(new Error('stale SDK error'))
    retired.message(incomingMessage())
    retired.message(incomingMessage({ content: '/help' }))
    await Promise.resolve()
    expect(adapter.connected).toBe(false)
    expect(messages).not.toHaveBeenCalled()
    expect(commands).not.toHaveBeenCalled()
    expect(mockSend).toHaveBeenCalledTimes(sendCount)
    await adapter.disconnect()
  })

  it('ignores retained callback references after explicit disconnect', async () => {
    const adapter = createAdapter()
    const messages = vi.fn()
    adapter.on('message', messages)
    await adapter.connect()
    const retired = channelHandlers
    await adapter.disconnect()
    retired.reconnected()
    retired.message(incomingMessage())
    await Promise.resolve()
    expect(adapter.connected).toBe(false)
    expect(messages).not.toHaveBeenCalled()
  })

  it('recovers when the SDK reports permission_denied without a credential rejection', async () => {
    vi.useFakeTimers()
    mockConnect.mockRejectedValueOnce(
      Object.assign(new Error('bot identity unavailable'), { code: 'permission_denied' })
    )
    const adapter = createAdapter()
    await connectWithRuntime(adapter)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockConnect).toHaveBeenCalledTimes(2)
    expect(adapter.connected).toBe(true)
    expect(mockDisconnect).toHaveBeenCalledOnce()
  })

  it('retires a stalled SDK handshake and ignores its late completion', async () => {
    vi.useFakeTimers()
    const handshake = deferred()
    mockConnect.mockReturnValueOnce(handshake.promise)
    const adapter = createAdapter()
    const connecting = connectWithRuntime(adapter)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mockDisconnect).toHaveBeenCalledOnce()
    await connecting
    handshake.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.connected).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockConnect).toHaveBeenCalledTimes(2)
    expect(adapter.connected).toBe(true)
  })

  it('recovers after a prolonged outage even without an online event', async () => {
    vi.useFakeTimers()
    mockConnect.mockRejectedValue(new Error('offline'))
    const adapter = createAdapter()

    await connectWithRuntime(adapter)
    await vi.advanceTimersByTimeAsync(110 * 60_000)
    const attempts = mockConnect.mock.calls.length
    expect(attempts).toBeGreaterThanOrEqual(18)
    expect(attempts).toBeLessThanOrEqual(20)
    expect(adapter.connected).toBe(false)

    mockConnect.mockResolvedValue(undefined)
    await vi.advanceTimersByTimeAsync(12 * 60_000)
    expect(mockConnect).toHaveBeenCalledTimes(attempts + 1)
    expect(adapter.connected).toBe(true)
  })

  it('starts QR registration when credentials are missing', async () => {
    registrationMocks.begin.mockResolvedValue({
      deviceCode: 'device-code',
      verificationUri: 'https://accounts.feishu.cn/device/qr',
      interval: 1,
      expiresIn: 600
    })
    registrationMocks.poll.mockResolvedValue({ appId: 'new-app-id', appSecret: 'new-app-secret' })
    const adapter = createAdapter({ app_id: '', app_secret: '' })
    const onQr = vi.fn()
    const onCredentials = vi.fn()
    adapter.on('qr', onQr)
    adapter.on('credentials', onCredentials)
    const onLogin = vi.fn()
    adapter.on('qrLogin', onLogin)

    await adapter.connect()

    await vi.waitFor(() => {
      expect(onQr).toHaveBeenCalledWith('https://accounts.feishu.cn/device/qr')
      expect(onCredentials).toHaveBeenCalledWith({ appId: 'new-app-id', appSecret: 'new-app-secret' })
      expect(onLogin).toHaveBeenCalledWith({
        type: 'feishu',
        data: {
          channelId: 'ch-1',
          url: 'https://accounts.feishu.cn/device/qr',
          status: 'pending',
          appId: undefined
        }
      })
      expect(onLogin).toHaveBeenCalledWith({
        type: 'feishu',
        data: {
          channelId: 'ch-1',
          url: '',
          status: 'confirmed',
          appId: 'new-app-id'
        }
      })
    })
    expect(mockConnect).not.toHaveBeenCalled()
  })

  it('tells QR registration failures apart by a safe reason code instead of the raw error text', async () => {
    registrationMocks.begin.mockResolvedValue({
      deviceCode: 'device-code',
      verificationUri: 'https://accounts.feishu.cn/device/qr',
      interval: 1,
      expiresIn: 600
    })
    const reasons: unknown[] = []
    for (const error of [
      new ChannelQrLoginError('User denied the Feishu app registration', 'ACCESS_DENIED'),
      new ChannelQrLoginError('Feishu registration poll error: device_code=device-code', 'SERVICE_ERROR'),
      new Error('net::ERR_CONNECTION_RESET')
    ]) {
      registrationMocks.poll.mockRejectedValueOnce(error)
      const adapter = createAdapter({ app_id: '', app_secret: '' })
      const onLogin = vi.fn()
      adapter.on('qrLogin', onLogin)
      await adapter.connect()
      await vi.waitFor(() =>
        expect(onLogin).toHaveBeenLastCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ status: 'error' }) })
        )
      )
      const payload = onLogin.mock.calls.at(-1)?.[0]
      expect(payload.data).toEqual({ channelId: 'ch-1', url: '', status: 'error', reason: expect.any(String) })
      expect(JSON.stringify(payload)).not.toContain('device-code')
      reasons.push(payload.data.reason)
      await adapter.disconnect()
    }
    expect(reasons).toEqual(['ACCESS_DENIED', 'SERVICE_ERROR', 'NETWORK_ERROR'])
  })

  it('does not finish QR registration after disconnect', async () => {
    let finishPoll!: (result: { appId: string; appSecret: string }) => void
    registrationMocks.begin.mockResolvedValue({
      deviceCode: 'device-code',
      verificationUri: 'https://accounts.feishu.cn/device/qr',
      interval: 1,
      expiresIn: 600
    })
    registrationMocks.poll.mockReturnValue(new Promise((resolve) => (finishPoll = resolve)))
    const adapter = createAdapter({ app_id: '', app_secret: '' })
    const onCredentials = vi.fn()
    adapter.on('credentials', onCredentials)

    await adapter.connect()
    await vi.waitFor(() => expect(registrationMocks.poll).toHaveBeenCalledOnce())
    await adapter.disconnect()
    finishPoll({ appId: 'new-app-id', appSecret: 'new-app-secret' })
    await Promise.resolve()

    expect(onCredentials).not.toHaveBeenCalled()
  })

  it('sends markdown through the official channel and replies to the inbound message', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    await adapter.sendMessage('oc_123', 'Hello Feishu', { replyToMessageId: 'msg-in-1' })
    expect(mockSend).toHaveBeenCalledWith('oc_123', { markdown: 'Hello Feishu' }, { replyTo: 'msg-in-1' })
  })

  it('sends images and files through typed media inputs', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    await adapter.sendFile('oc_123', {
      filename: 'chart.png',
      data: Buffer.from('png').toString('base64'),
      media_type: 'image/png',
      size: 3
    })
    await adapter.sendFile('oc_123', {
      filename: 'report.pdf',
      data: Buffer.from('pdf').toString('base64'),
      media_type: 'application/pdf',
      size: 3
    })

    expect(mockSend).toHaveBeenNthCalledWith(1, 'oc_123', { image: { source: expect.any(Buffer) } })
    expect(mockSend).toHaveBeenNthCalledWith(2, 'oc_123', {
      file: { source: expect.any(Buffer), fileName: 'report.pdf' }
    })
  })

  it('bridges cumulative text updates to the official streaming API', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    await channelHandlers.message(incomingMessage())

    const responseOptions = { replyToMessageId: 'msg-in-1' }
    await adapter.onTextUpdate('oc_123', 'partial', responseOptions)
    await adapter.onTextUpdate('oc_123', 'partial response', responseOptions)
    await expect(adapter.onStreamComplete('oc_123', 'final response', responseOptions)).resolves.toBe(true)

    expect(mockStream).toHaveBeenCalledWith('oc_123', expect.any(Object), { replyTo: 'msg-in-1' })
    expect(mockSetContent).toHaveBeenNthCalledWith(1, 'partial')
    expect(mockSetContent).toHaveBeenNthCalledWith(2, 'partial response')
    expect(mockSetContent).toHaveBeenNthCalledWith(3, 'final response')
  })

  it('falls back to a regular message when stream completion fails', async () => {
    mockStream.mockImplementationOnce(async (_chatId, input) => {
      await input.markdown({ messageId: 'stream-1', setContent: mockSetContent, append: vi.fn() })
      throw new Error('stream failed')
    })
    const adapter = createAdapter()
    await adapter.connect()

    await adapter.onTextUpdate('oc_123', 'partial', { replyToMessageId: 'msg-in-1' })

    await expect(adapter.onStreamComplete('oc_123', 'final', { replyToMessageId: 'msg-in-1' })).resolves.toBe(false)
  })

  it('sends proactive streams at the chat root instead of replying to the last inbound message', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    await channelHandlers.message(incomingMessage())

    await adapter.onTextUpdate('oc_123', 'proactive update')

    expect(mockStream).toHaveBeenCalledWith('oc_123', expect.any(Object), undefined)
  })

  it('isolates thread events and keeps streamed replies in the originating thread', async () => {
    const adapter = createAdapter()
    const onMessage = vi.fn()
    adapter.on('message', onMessage)
    await adapter.connect()

    await channelHandlers.message(incomingMessage({ chatType: 'group', threadId: 'thread-1', rootId: 'root-1' }))
    await adapter.onTextUpdate('oc_123', 'partial', { replyToMessageId: 'msg-in-1', replyInThread: true })
    await adapter.onStreamComplete('oc_123', 'final', { replyToMessageId: 'msg-in-1', replyInThread: true })

    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'oc_123',
        conversationId: 'thread:thread-1',
        replyInThread: true
      })
    )
    expect(mockStream).toHaveBeenCalledWith('oc_123', expect.any(Object), {
      replyTo: 'msg-in-1',
      replyInThread: true
    })
  })

  it('keeps ordinary quoted replies in the chat conversation', async () => {
    const adapter = createAdapter()
    const onMessage = vi.fn()
    adapter.on('message', onMessage)
    await adapter.connect()

    await channelHandlers.message(incomingMessage({ chatType: 'group', rootId: 'root-1' }))

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'oc_123' }))
    expect(onMessage.mock.calls[0][0]).not.toHaveProperty('conversationId')
    expect(onMessage.mock.calls[0][0]).not.toHaveProperty('replyInThread')
  })

  it('preserves partial output when finalizing a failed stream', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    await adapter.onTextUpdate('oc_123', 'partial response')
    await adapter.onStreamError('oc_123', 'generation failed')

    expect(mockSetContent).toHaveBeenLastCalledWith(expect.stringContaining('partial response'))
  })

  it('settles the stream when its best-effort error update fails', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    await adapter.onTextUpdate('oc_123', 'partial response')
    mockSetContent.mockRejectedValueOnce(new Error('card update failed'))

    await expect(adapter.onStreamError('oc_123', 'generation failed')).resolves.toBe(true)
  })

  it('ignores late card updates after disconnecting an active stream', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    await adapter.onTextUpdate('oc_123', 'partial response')
    const stream = (
      adapter as unknown as { streams: Map<string, { update: (text: string) => Promise<void> }> }
    ).streams.get('oc_123')
    expect(stream).toBeDefined()

    await adapter.disconnect()
    mockSetContent.mockClear()
    await stream!.update('late update')

    expect(mockSetContent).not.toHaveBeenCalled()
  })

  it('cancels a resource request when disconnecting after a successful retry', async () => {
    vi.useFakeTimers()
    const adapter = createAdapter()
    mockConnect.mockRejectedValueOnce(new Error('offline'))
    await connectWithRuntime(adapter)
    await vi.advanceTimersByTimeAsync(1000)
    expect(adapter.connected).toBe(true)

    const download = deferred<Response>()
    vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) => {
      signal?.addEventListener('abort', () => download.reject(signal.reason), { once: true })
      return download.promise
    })
    try {
      const request = channelOptions!.httpInstance.get('https://open.feishu.cn/resource')
      await adapter.disconnect()
      download.resolve(new Response('late'))
      await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('logs callback failures instead of leaving a rejected SDK handler promise', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    vi.spyOn(adapter, 'downloadResources').mockRejectedValueOnce(new Error('download failed'))

    await channelHandlers.message(incomingMessage())
    expect(loggerMocks.error).toHaveBeenCalledWith(
      'Failed to handle Feishu message',
      expect.objectContaining({ chatId: 'oc_123', messageId: 'msg-in-1', error: 'download failed' })
    )
  })

  it.each(['Hello agent', '/compact:notes weekly', '/help.md'])('emits %s with sender and reply ID', async (text) => {
    const adapter = createAdapter()
    const onMessage = vi.fn()
    const onCommand = vi.fn()
    adapter.on('message', onMessage)
    adapter.on('command', onCommand)
    await adapter.connect()

    await channelHandlers.message(incomingMessage({ content: text }))

    expect(onCommand).not.toHaveBeenCalled()
    expect(onMessage).toHaveBeenCalledWith({
      chatId: 'oc_123',
      userId: 'ou_user1',
      userName: 'Alice',
      messageId: 'msg-in-1',
      text
    })
  })

  it('routes normalized slash commands without invoking the agent', async () => {
    const adapter = createAdapter()
    const onCommand = vi.fn()
    const onMessage = vi.fn()
    adapter.on('command', onCommand)
    adapter.on('message', onMessage)
    await adapter.connect()

    await channelHandlers.message(incomingMessage({ content: '/new project' }))

    expect(onCommand).toHaveBeenCalledWith({
      chatId: 'oc_123',
      userId: 'ou_user1',
      userName: 'Alice',
      messageId: 'msg-in-1',
      command: 'new',
      args: 'project'
    })
    expect(onMessage).not.toHaveBeenCalled()
  })

  it('retains the configured chat allowlist after SDK normalization', async () => {
    const adapter = createAdapter({ allowed_chat_ids: ['oc_allowed'] })
    const onMessage = vi.fn()
    adapter.on('message', onMessage)
    await adapter.connect()

    await channelHandlers.message(incomingMessage({ chatId: 'oc_blocked' }))

    expect(onMessage).not.toHaveBeenCalled()
  })

  it('drops a message retired while its actual resource download is in flight', async () => {
    const adapter = createAdapter()
    const onMessage = vi.fn()
    adapter.on('message', onMessage)
    await adapter.connect()
    let finishDownload!: () => void
    const downloading = new Promise<void>((resolve) => {
      finishDownload = resolve
    })
    const handled = vi.spyOn(adapter, 'handleMessage')
    const streamFinished = vi.fn()
    mockMessageResourceGet.mockResolvedValueOnce({
      getReadableStream: async function* () {
        await downloading
        yield Buffer.from('%PDF-1.7')
        streamFinished()
      }
    })
    channelHandlers.message(
      incomingMessage({ resources: [{ type: 'file', fileKey: 'retired-file', fileName: 'retired.pdf' }] })
    )
    await vi.waitFor(() => expect(mockMessageResourceGet).toHaveBeenCalledOnce())
    await adapter.disconnect()
    finishDownload()
    await vi.waitFor(() => expect(streamFinished).toHaveBeenCalledOnce())
    // Await the real download/MIME/handler continuation, not an arbitrary timeout.
    await handled.mock.results[0].value
    expect(onMessage).not.toHaveBeenCalled()
  })

  it('unsubscribes and force-closes before SDK disconnect on a failed attempt', async () => {
    mockConnect.mockRejectedValueOnce(new Error('offline'))
    const adapter = createAdapter()
    await adapter.connect()
    expect(mockUnsubscribe).toHaveBeenCalledOnce()
    expect(mockWsClose).toHaveBeenCalledWith({ force: true })
    expect(mockUnsubscribe.mock.invocationCallOrder[0]).toBeLessThan(mockWsClose.mock.invocationCallOrder[0])
    expect(mockWsClose.mock.invocationCallOrder[0]).toBeLessThan(mockDisconnect.mock.invocationCallOrder[0])
    await adapter.disconnect()
  })

  it('unsubscribes and force-closes before SDK disconnect on an active channel', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    await adapter.disconnect()
    expect(mockUnsubscribe).toHaveBeenCalledOnce()
    expect(mockWsClose).toHaveBeenCalledWith({ force: true })
    expect(mockUnsubscribe.mock.invocationCallOrder[0]).toBeLessThan(mockWsClose.mock.invocationCallOrder[0])
    expect(mockWsClose.mock.invocationCallOrder[0]).toBeLessThan(mockDisconnect.mock.invocationCallOrder[0])
  })

  it('delivers images and files before the next /new in the SDK chat queue', async () => {
    const adapter = createAdapter()
    const onMessage = vi.fn()
    const onCommand = vi.fn()
    adapter.on('message', onMessage)
    adapter.on('command', onCommand)
    await adapter.connect()
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
    const pdf = Buffer.from('%PDF-1.7')
    mockMessageResourceGet
      .mockResolvedValueOnce({
        getReadableStream: async function* () {
          yield png
        }
      })
      .mockResolvedValueOnce({
        getReadableStream: async function* () {
          yield pdf
        }
      })

    // The SDK awaits each handler before dispatching the next message from the same chat.
    await channelHandlers.message(
      incomingMessage({
        content: '<image>\n<file name="report.pdf">',
        resources: [
          { type: 'image', fileKey: 'img-1' },
          { type: 'file', fileKey: 'file-1', fileName: 'report.pdf' }
        ]
      })
    )
    await channelHandlers.message(incomingMessage({ messageId: 'msg-in-2', content: '/new' }))

    expect(onCommand).toHaveBeenCalledWith(expect.objectContaining({ command: 'new' }))
    expect(onMessage).toHaveBeenCalledBefore(onCommand)

    expect(mockMessageResourceGet).toHaveBeenNthCalledWith(1, {
      path: { message_id: 'msg-in-1', file_key: 'img-1' },
      params: { type: 'image' }
    })
    expect(mockMessageResourceGet).toHaveBeenNthCalledWith(2, {
      path: { message_id: 'msg-in-1', file_key: 'file-1' },
      params: { type: 'file' }
    })
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        images: [{ data: png.toString('base64'), media_type: 'image/png' }],
        files: [
          {
            filename: 'report.pdf',
            data: pdf.toString('base64'),
            media_type: 'application/pdf',
            size: pdf.length
          }
        ]
      })
    )
  })

  it('downloads audio as a file and skips unsupported stickers', async () => {
    const adapter = createAdapter()
    const onMessage = vi.fn()
    adapter.on('message', onMessage)
    await adapter.connect()
    const audio = Buffer.from('audio')
    mockMessageResourceGet.mockResolvedValue({
      getReadableStream: async function* () {
        yield audio
      }
    })

    channelHandlers.message(
      incomingMessage({
        content: '<audio key="audio-1"/>',
        resources: [
          { type: 'audio', fileKey: 'audio-1', fileName: 'note.mp3' },
          { type: 'sticker', fileKey: 'sticker-1' }
        ]
      })
    )
    await vi.waitFor(() => expect(mockMessageResourceGet).toHaveBeenCalledOnce())

    expect(mockMessageResourceGet).toHaveBeenCalledWith({
      path: { message_id: 'msg-in-1', file_key: 'audio-1' },
      params: { type: 'file' }
    })
    await vi.waitFor(() =>
      expect(onMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          files: [expect.objectContaining({ filename: 'note.mp3', data: audio.toString('base64') })]
        })
      )
    )
  })

  it('keeps every long thread reply chunk in the originating thread', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    const text = 'A'.repeat(4001)

    await adapter.sendMessage('oc_123', text, { replyToMessageId: 'msg-in-1', replyInThread: true })

    expect(mockSend.mock.calls.map(([, input]) => input.markdown).join('')).toBe(text)
    expect(mockSend).toHaveBeenCalledTimes(2)
    for (const [chatId, input, options] of mockSend.mock.calls) {
      expect(chatId).toBe('oc_123')
      expect(input.markdown.length).toBeLessThanOrEqual(4000)
      expect(options).toEqual({ replyTo: 'msg-in-1', replyInThread: true })
    }
  })

  it('balances code fences across long thread reply chunks', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    const text = [
      '```typescript',
      ...Array.from({ length: 300 }, (_, index) => `const value${index} = ${index}`),
      '```'
    ].join('\n')

    await adapter.sendMessage('oc_123', text, { replyToMessageId: 'msg-in-1', replyInThread: true })

    const chunks = mockSend.mock.calls.map(([, input]) => input.markdown as string)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4000)
      expect(chunk.match(/^```/gm)).toHaveLength(2)
    }
    expect(chunks.join('\n').match(/^const value\d+ = \d+$/gm)).toHaveLength(300)
    expect(chunks.slice(1).every((chunk) => chunk.startsWith('```typescript\n'))).toBe(true)
  })

  it('keeps notification chat ids from configuration', () => {
    const adapter = createAdapter({ allowed_chat_ids: ['oc_a', 'oc_b'] })
    expect(adapter.notifyChatIds).toEqual(['oc_a', 'oc_b'])
  })

  it('notifies the user with throttled drop messages for unauthorized chats', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2025-01-01T00:00:00Z'))
    const adapter = createAdapter({ allowed_chat_ids: ['oc_allowed'] })
    await adapter.connect()
    mockSend.mockClear()
    loggerMocks.warn.mockClear()
    loggerMocks.debug.mockClear()

    await channelHandlers.message(incomingMessage({ chatId: 'oc_blocked', content: 'Hi' }))

    expect(mockSend).toHaveBeenCalledWith('oc_blocked', { markdown: 'common.channel_message_dropped' }, undefined)

    // Second message within cooldown is throttled
    mockSend.mockClear()
    await channelHandlers.message(incomingMessage({ chatId: 'oc_blocked', messageId: 'msg-in-2', content: 'Hi again' }))
    expect(mockSend).not.toHaveBeenCalled()

    // After cooldown, notification is sent again
    vi.setSystemTime(new Date('2025-01-01T00:06:00Z'))
    await channelHandlers.message(
      incomingMessage({ chatId: 'oc_blocked', messageId: 'msg-in-3', content: 'Hi after cooldown' })
    )
    expect(mockSend).toHaveBeenCalledWith('oc_blocked', { markdown: 'common.channel_message_dropped' }, undefined)

    vi.useRealTimers()
  })

  it.each(['no_mention', 'mention_all_blocked'] satisfies RejectReason[])(
    'silently ignores %s rejections before and after the notification cooldown while retaining warns',
    async (reason) => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2025-01-01T00:00:00Z'))
      const adapter = createAdapter()
      await adapter.connect()
      mockSend.mockClear()
      loggerMocks.warn.mockClear()
      loggerMocks.debug.mockClear()

      const times = ['2025-01-01T00:00:00Z', '2025-01-01T00:00:01Z', '2025-01-01T00:06:00Z']
      for (const [index, time] of times.entries()) {
        vi.setSystemTime(new Date(time))
        channelHandlers.reject({
          messageId: `msg-reject-${index}`,
          chatId: 'oc_123',
          senderId: 'ou_user1',
          reason
        } satisfies RejectEvent)
        await Promise.resolve()

        expect(mockSend).toHaveBeenCalledTimes(0)
        expect(loggerMocks.warn).toHaveBeenNthCalledWith(
          index + 1,
          'Feishu message rejected',
          expect.objectContaining({ chatId: 'oc_123', reason })
        )
      }
      expect(loggerMocks.warn).toHaveBeenCalledTimes(3)
      expect(loggerMocks.debug).not.toHaveBeenCalled()
    }
  )

  it.each(['group_not_allowed', 'sender_not_allowed', 'dm_disabled'] satisfies RejectReason[])(
    'preserves drop notifications for %s rejections',
    async (reason) => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2025-01-01T00:00:00Z'))
      const adapter = createAdapter()
      await adapter.connect()
      mockSend.mockClear()
      loggerMocks.warn.mockClear()

      channelHandlers.reject({
        messageId: 'msg-reject-1',
        chatId: 'oc_123',
        senderId: 'ou_user1',
        reason
      } satisfies RejectEvent)
      await Promise.resolve()

      expect(mockSend).toHaveBeenCalledTimes(1)
      expect(mockSend).toHaveBeenCalledWith('oc_123', { markdown: 'common.channel_message_dropped' }, undefined)
      expect(loggerMocks.warn).toHaveBeenCalledExactlyOnceWith(
        'Feishu message rejected',
        expect.objectContaining({ chatId: 'oc_123', reason })
      )
    }
  )

  it('throttles group_not_allowed notifications until the five-minute boundary', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2025-01-01T00:00:00Z'))
    const adapter = createAdapter()
    await adapter.connect()
    mockSend.mockClear()
    loggerMocks.warn.mockClear()
    loggerMocks.debug.mockClear()

    const attempts = [
      { time: '2025-01-01T00:00:00Z', sends: 1 },
      { time: '2025-01-01T00:00:01Z', sends: 1 },
      { time: '2025-01-01T00:05:00Z', sends: 2 }
    ]
    for (const [index, { time, sends }] of attempts.entries()) {
      vi.setSystemTime(new Date(time))
      channelHandlers.reject({
        messageId: `msg-reject-${index}`,
        chatId: 'oc_123',
        senderId: 'ou_user1',
        reason: 'group_not_allowed'
      } satisfies RejectEvent)
      await Promise.resolve()

      expect(mockSend).toHaveBeenCalledTimes(sends)
      expect(loggerMocks.warn).toHaveBeenNthCalledWith(
        index + 1,
        'Feishu message rejected',
        expect.objectContaining({ chatId: 'oc_123', reason: 'group_not_allowed' })
      )
      if (index === 1) {
        expect(loggerMocks.debug).toHaveBeenCalledExactlyOnceWith(
          'Suppressing duplicate drop notification',
          expect.objectContaining({ chatId: 'oc_123' })
        )
      }
    }
    expect(loggerMocks.warn).toHaveBeenCalledTimes(3)
    expect(mockSend).toHaveBeenNthCalledWith(1, 'oc_123', { markdown: 'common.channel_message_dropped' }, undefined)
    expect(mockSend).toHaveBeenNthCalledWith(2, 'oc_123', { markdown: 'common.channel_message_dropped' }, undefined)
  })

  it.each(['no_mention', 'mention_all_blocked'] satisfies RejectReason[])(
    'does not refresh an existing notification cooldown for %s',
    async (reason) => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2025-01-01T00:00:00Z'))
      const adapter = createAdapter()
      await adapter.connect()
      mockSend.mockClear()
      loggerMocks.warn.mockClear()
      loggerMocks.debug.mockClear()

      channelHandlers.reject({
        messageId: 'msg-reject-1',
        chatId: 'oc_123',
        senderId: 'ou_user1',
        reason: 'group_not_allowed'
      } satisfies RejectEvent)
      await Promise.resolve()
      expect(mockSend).toHaveBeenCalledTimes(1)

      vi.setSystemTime(new Date('2025-01-01T00:04:00Z'))
      channelHandlers.reject({
        messageId: 'msg-reject-2',
        chatId: 'oc_123',
        senderId: 'ou_user1',
        reason
      } satisfies RejectEvent)
      await Promise.resolve()
      expect(mockSend).toHaveBeenCalledTimes(1)
      expect(loggerMocks.debug).not.toHaveBeenCalled()

      vi.setSystemTime(new Date('2025-01-01T00:05:00Z'))
      channelHandlers.reject({
        messageId: 'msg-reject-3',
        chatId: 'oc_123',
        senderId: 'ou_user1',
        reason: 'group_not_allowed'
      } satisfies RejectEvent)
      await Promise.resolve()
      expect(mockSend).toHaveBeenCalledTimes(2)
      expect(mockSend).toHaveBeenNthCalledWith(2, 'oc_123', { markdown: 'common.channel_message_dropped' }, undefined)
      expect(loggerMocks.warn).toHaveBeenCalledTimes(3)
      expect(loggerMocks.warn).toHaveBeenNthCalledWith(
        2,
        'Feishu message rejected',
        expect.objectContaining({ chatId: 'oc_123', reason })
      )
    }
  )

  it.each(['no_mention', 'mention_all_blocked'] satisfies RejectReason[])(
    'does not consume the unauthorized-chat notification cooldown for %s',
    async (reason) => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2025-01-01T00:00:00Z'))
      const adapter = createAdapter({ allowed_chat_ids: ['oc_allowed'] })
      await adapter.connect()
      mockSend.mockClear()
      loggerMocks.warn.mockClear()
      loggerMocks.debug.mockClear()

      channelHandlers.reject({
        messageId: 'msg-reject-1',
        chatId: 'oc_blocked',
        senderId: 'ou_user1',
        reason
      } satisfies RejectEvent)
      await Promise.resolve()
      expect(mockSend).toHaveBeenCalledTimes(0)

      await channelHandlers.message(
        incomingMessage({ chatId: 'oc_blocked', messageId: 'msg-in-2', chatType: 'group', mentionedBot: true })
      )
      expect(mockSend).toHaveBeenCalledTimes(1)
      expect(mockSend).toHaveBeenCalledWith('oc_blocked', { markdown: 'common.channel_message_dropped' }, undefined)
      expect(loggerMocks.warn).toHaveBeenCalledTimes(2)
      expect(loggerMocks.warn).toHaveBeenNthCalledWith(
        1,
        'Feishu message rejected',
        expect.objectContaining({ chatId: 'oc_blocked', reason })
      )
      expect(loggerMocks.warn).toHaveBeenNthCalledWith(
        2,
        'Dropping message from unauthorized chat',
        expect.objectContaining({ chatId: 'oc_blocked' })
      )
      expect(loggerMocks.debug).not.toHaveBeenCalled()
    }
  )

  it('skips channel creation and QR registration when abortConnect() or disconnect() runs before checkReady resolves', async () => {
    const adapter1 = createAdapter()
    const connect1 = adapter1.connect()
    adapter1.abortConnect()
    await connect1
    expect(mockConnect).not.toHaveBeenCalled()
    expect(adapter1.connected).toBe(false)

    const adapter2 = createAdapter({ channelId: 'ch-2' })
    const connect2 = adapter2.connect()
    await adapter2.disconnect()
    await connect2
    expect(mockConnect).not.toHaveBeenCalled()
    expect(adapter2.connected).toBe(false)

    const qrLoginSpy = vi.fn()
    const adapter3 = createAdapter({ channelId: 'ch-3', app_id: '', app_secret: '' })
    adapter3.on('qrLogin', qrLoginSpy)
    const connect3 = adapter3.connect()
    adapter3.abortConnect()
    await connect3
    await Promise.resolve()
    expect(registrationMocks.begin).not.toHaveBeenCalled()
    expect(qrLoginSpy).not.toHaveBeenCalled()
  })

  it('skips a scheduled attempt after abortConnect() before a fresh connect()', async () => {
    vi.useFakeTimers()
    mockConnect.mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValue(undefined)
    const adapter = createAdapter()

    await connectWithRuntime(adapter)
    expect(adapter.connected).toBe(false)
    expect(mockConnect).toHaveBeenCalledTimes(1)

    adapter.abortConnect()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockConnect).toHaveBeenCalledTimes(1)
    expect(adapter.connected).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    await adapter.connect()
    expect(mockConnect).toHaveBeenCalledTimes(2)
    expect(adapter.connected).toBe(true)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockConnect).toHaveBeenCalledTimes(2)
    expect(adapter.connected).toBe(true)
    await adapter.disconnect()
  })

  it('supersedes an in-flight retry without waiting for the old SDK handshake', async () => {
    vi.useFakeTimers()
    const retryHandshake = deferred<void>()
    mockConnect
      .mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(retryHandshake.promise)
      .mockResolvedValueOnce(undefined)
    const first = createAdapter()
    const adapter = createAdapter({ app_id: 'app-new' })
    const runtime = await connectWithRuntime(first, () => adapter)
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockConnect).toHaveBeenCalledTimes(2)

    const statuses: Array<{ connected: boolean }> = []
    adapter.on('statusChange', (status) => statuses.push(status))
    await runtime.reconcile()
    expect(runtime.adapter).toBe(adapter)
    expect(channelOptions?.appId).toBe('app-new')
    expect(adapter.connected).toBe(true)
    expect(mockConnect).toHaveBeenCalledTimes(3)

    mockDisconnect.mockClear()
    mockWsClose.mockClear()
    const onMessage = vi.fn()
    adapter.on('message', onMessage)

    retryHandshake.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(adapter.connected).toBe(true)
    expect(statuses.map((status) => status.connected)).toEqual([true])
    expect(mockConnect).toHaveBeenCalledTimes(3)
    expect(mockDisconnect).not.toHaveBeenCalled()
    expect(mockWsClose).not.toHaveBeenCalled()

    await channelHandlers.message(incomingMessage())
    expect(onMessage).toHaveBeenCalledOnce()
  })

  it('ignores late settlement of an abortConnect()-cancelled reconnect handshake after a fresh connect()', async () => {
    vi.useFakeTimers()
    const retryHandshake = deferred<void>()
    mockConnect
      .mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(retryHandshake.promise)
      .mockResolvedValueOnce(undefined)
    const adapter = createAdapter()

    await connectWithRuntime(adapter)
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockConnect).toHaveBeenCalledTimes(2)

    adapter.abortConnect()
    await adapter.connect()
    expect(adapter.connected).toBe(true)
    expect(mockConnect).toHaveBeenCalledTimes(3)

    mockDisconnect.mockClear()
    mockWsClose.mockClear()
    const onMessage = vi.fn()
    adapter.on('message', onMessage)

    retryHandshake.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(adapter.connected).toBe(true)
    expect(mockDisconnect).not.toHaveBeenCalled()
    expect(mockWsClose).not.toHaveBeenCalled()

    await channelHandlers.message(incomingMessage())
    expect(onMessage).toHaveBeenCalledOnce()
    await adapter.disconnect()
  })

  it('forwards AbortSignal to registrationBegin and aborts it on abortConnect() and disconnect()', async () => {
    let signal1: AbortSignal | undefined
    registrationMocks.begin.mockImplementationOnce((_domain: string, signal?: AbortSignal) => {
      signal1 = signal
      return new Promise(() => {})
    })
    const adapter1 = createAdapter({ app_id: '', app_secret: '' })
    await adapter1.connect()
    await vi.waitFor(() => expect(registrationMocks.begin).toHaveBeenCalledOnce())

    expect(signal1).toBeInstanceOf(AbortSignal)
    expect(signal1!.aborted).toBe(false)
    adapter1.abortConnect()
    expect(signal1!.aborted).toBe(true)

    let signal2: AbortSignal | undefined
    registrationMocks.begin.mockImplementationOnce((_domain: string, signal?: AbortSignal) => {
      signal2 = signal
      return new Promise(() => {})
    })
    const adapter2 = createAdapter({ channelId: 'ch-2', app_id: '', app_secret: '' })
    await adapter2.connect()
    await vi.waitFor(() => expect(registrationMocks.begin).toHaveBeenCalledTimes(2))

    expect(signal2).toBeInstanceOf(AbortSignal)
    expect(signal2!.aborted).toBe(false)
    await adapter2.disconnect()
    expect(signal2!.aborted).toBe(true)
  })

  it('aborts setup HTTP requests, retires the pending SDK transport, and releases connect() immediately on abortConnect()', async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true
          })
        })
    )
    vi.stubGlobal('fetch', fetchMock)

    try {
      const stalledHandshake = deferred<void>()
      mockConnect.mockReturnValueOnce(stalledHandshake.promise)
      const adapter = createAdapter()

      const connectPromise = adapter.connect()
      await vi.waitFor(() => expect(mockConnect).toHaveBeenCalledOnce())

      const setupRequest = channelOptions!.httpInstance.get('https://open.feishu.cn/open-apis/bot/v3/info')
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
      const fetchInit = fetchMock.mock.calls[0]?.[1]
      expect(fetchInit?.signal).toBeInstanceOf(AbortSignal)
      expect(fetchInit?.signal?.aborted).toBe(false)

      const unhandledRejections: unknown[] = []
      const onUnhandled = (reason: unknown) => unhandledRejections.push(reason)
      process.on('unhandledRejection', onUnhandled)

      try {
        adapter.abortConnect()
        await connectPromise

        expect(fetchInit?.signal?.aborted).toBe(true)
        await expect(setupRequest).rejects.toMatchObject({ name: 'AbortError' })
        expect(mockUnsubscribe).toHaveBeenCalledOnce()
        expect(mockWsClose).toHaveBeenCalledWith({ force: true })
        expect(mockDisconnect).toHaveBeenCalledOnce()
        expect(mockUnsubscribe.mock.invocationCallOrder[0]).toBeLessThan(mockWsClose.mock.invocationCallOrder[0])
        expect(mockWsClose.mock.invocationCallOrder[0]).toBeLessThan(mockDisconnect.mock.invocationCallOrder[0])
        expect(adapter.connected).toBe(false)

        stalledHandshake.reject(new Error('late SDK handshake failure'))
        await Promise.resolve()
        await Promise.resolve()
        expect(unhandledRejections).toEqual([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('completes ChannelRuntime reconciliation without waiting for an aborted Feishu handshake to settle', async () => {
    const stalledHandshake = deferred<void>()
    mockConnect.mockReturnValueOnce(stalledHandshake.promise).mockResolvedValueOnce(undefined)

    const makeEntity = (appId: string) => ({
      id: 'ch-1',
      type: 'feishu' as const,
      name: 'Feishu',
      agentId: 'agent-1',
      sessionId: null,
      workspace: { type: 'system' as const },
      config: {
        app_id: appId,
        app_secret: 'secret',
        encrypt_key: '',
        verification_token: '',
        allowed_chat_ids: ['oc_123'],
        domain: 'feishu' as const
      },
      isActive: true,
      activeChatIds: [],
      permissionMode: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    })

    let desired: ChannelRuntimeDesired = { kind: 'connected', channel: makeEntity('app-old'), agentId: 'agent-1' }
    const adapters: any[] = []
    const runtime = new ChannelRuntime('ch-1', {
      readDesired: () => desired,
      loadAdapter: async (channel, agentId) => {
        const adapter = createFeishuAdapter({
          channelId: channel.id,
          channelType: 'feishu',
          agentId,
          channelConfig: channel.config as any
        })
        adapters.push(adapter)
        return adapter
      },
      onMessage: vi.fn(),
      onCommand: vi.fn(),
      onCredentials: vi.fn(),
      onQrLogin: vi.fn(),
      onDynamicChatId: vi.fn(),
      onLog: vi.fn(),
      onStatus: vi.fn(),
      onError: vi.fn()
    })

    const unhandledRejections: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandledRejections.push(reason)
    process.on('unhandledRejection', onUnhandled)

    try {
      runtime.requestReconcile()
      await vi.waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))

      desired = { kind: 'connected', channel: makeEntity('app-new'), agentId: 'agent-1' }
      await runtime.reconcile()

      expect(adapters).toHaveLength(2)
      expect(runtime.adapter).toBe(adapters[1])
      expect(runtime.adapter?.connected).toBe(true)
      expect(mockConnect).toHaveBeenCalledTimes(2)
      expect(mockWsClose).toHaveBeenCalledWith({ force: true })
      expect(mockDisconnect).toHaveBeenCalled()

      stalledHandshake.reject(new Error('late SDK handshake failure'))
      await Promise.resolve()
      await Promise.resolve()
      expect(runtime.adapter).toBe(adapters[1])
      expect(runtime.adapter?.connected).toBe(true)
      expect(unhandledRejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await runtime.dispose()
    }
  })
})
