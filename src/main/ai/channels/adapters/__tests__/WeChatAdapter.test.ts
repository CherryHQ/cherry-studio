import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => '/mock/userData'
  }
}))

vi.mock('../../../../../MainWindowService', () => ({
  windowService: {
    getMainWindow: () => null
  }
}))

let messageHandler: ((msg: any) => void | Promise<void>) | null = null

const mockBot = {
  hasCredentials: vi.fn().mockResolvedValue(true),
  login: vi.fn().mockResolvedValue({ userId: 'test-user' }),
  onMessage: vi.fn().mockImplementation((handler: any) => {
    messageHandler = handler
    return mockBot
  }),
  run: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn(),
  send: vi.fn().mockResolvedValue(undefined),
  reply: vi.fn().mockResolvedValue(undefined),
  sendTyping: vi.fn().mockResolvedValue(undefined),
  stopTyping: vi.fn().mockResolvedValue(undefined),
  sendFile: vi.fn().mockResolvedValue(undefined),
  downloadImage: vi.fn().mockResolvedValue(null),
  downloadFile: vi.fn().mockResolvedValue(null)
}

vi.mock('../wechat/WeChatProtocol', () => ({
  WeixinBot: vi.fn().mockImplementation(function WeixinBotMock() {
    return mockBot
  })
}))

import { createWeChatAdapter } from '../wechat/WeChatAdapter'
import { WeixinBot } from '../wechat/WeChatProtocol'

describe('WeChatAdapter', () => {
  beforeEach(() => {
    messageHandler = null
    vi.mocked(WeixinBot).mockImplementation(function WeixinBotMock() {
      return mockBot as never
    })
    mockBot.hasCredentials.mockClear().mockResolvedValue(true)
    mockBot.login.mockClear().mockResolvedValue({ userId: 'test-user' })
    mockBot.onMessage.mockClear().mockImplementation((handler: any) => {
      messageHandler = handler
      return mockBot
    })
    mockBot.run.mockClear().mockResolvedValue(undefined)
    mockBot.stop.mockClear()
    mockBot.send.mockClear().mockResolvedValue(undefined)
    mockBot.reply.mockClear().mockResolvedValue(undefined)
    mockBot.sendTyping.mockClear().mockResolvedValue(undefined)
    mockBot.stopTyping.mockClear().mockResolvedValue(undefined)
    mockBot.sendFile.mockClear().mockResolvedValue(undefined)
    mockBot.downloadImage.mockClear().mockResolvedValue(null)
    mockBot.downloadFile.mockClear().mockResolvedValue(null)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function createAdapter(overrides: Record<string, unknown> = {}): any {
    return createWeChatAdapter({
      channelId: (overrides.channelId as string) ?? 'ch-1',
      channelType: 'wechat',
      agentId: (overrides.agentId as string) ?? 'agent-1',
      channelConfig: {
        token_path: (overrides.token_path as string) ?? '',
        allowed_chat_ids: (overrides.allowed_chat_ids as string[]) ?? []
      }
    })
  }

  it.each([
    { reason: 'Login unavailable', expected: 'error' },
    { reason: 'QR login failed after 3 expired QR codes. Use config tool to reconnect.', expected: 'expired' }
  ])('reports the $expected QR status to the channel runtime', async ({ reason, expected }) => {
    mockBot.login.mockRejectedValue(new Error(reason))
    const adapter = createAdapter()
    const status = vi.fn()
    adapter.on('qrLogin', status)

    await expect(adapter.connect()).rejects.toThrow(reason)
    expect(status).toHaveBeenCalledWith({
      type: 'wechat',
      data: { channelId: 'ch-1', url: '', status: expected, userId: undefined }
    })
  })

  it('disconnect() stops the bot', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    await adapter.disconnect()

    expect(mockBot.stop).toHaveBeenCalledTimes(1)
  })

  it('sendMessage() sends text via bot.send()', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    await adapter.sendMessage('user-123', 'Hello')

    expect(mockBot.send).toHaveBeenCalledWith('user-123', 'Hello')
  })

  it('sendFile() delegates image routing to the protocol', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    await adapter.sendFile('user-123', {
      filename: 'chart.png',
      data: Buffer.from('png-bytes').toString('base64'),
      media_type: 'image/png',
      size: 9
    })

    expect(mockBot.sendFile).toHaveBeenCalledWith('user-123', 'chart.png', Buffer.from('png-bytes'), 'image/png')
  })

  it('sendFile() forwards documents and videos with their filename and media type', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    await adapter.sendFile('user-123', {
      filename: 'report.pdf',
      data: Buffer.from('pdf-bytes').toString('base64'),
      media_type: 'application/pdf',
      size: 9
    })
    await adapter.sendFile('user-123', {
      filename: 'demo.mp4',
      data: Buffer.from('video-bytes').toString('base64'),
      media_type: 'video/mp4',
      size: 11
    })

    expect(mockBot.sendFile).toHaveBeenNthCalledWith(
      1,
      'user-123',
      'report.pdf',
      Buffer.from('pdf-bytes'),
      'application/pdf'
    )
    expect(mockBot.sendFile).toHaveBeenNthCalledWith(2, 'user-123', 'demo.mp4', Buffer.from('video-bytes'), 'video/mp4')
  })

  it('sendMessage() clears the typing indicator after delivery', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    await adapter.sendMessage('user-123', 'Done')

    expect(mockBot.stopTyping).toHaveBeenCalledWith('user-123')
  })

  it('sendTypingIndicator() calls bot.sendTyping()', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    await adapter.sendTypingIndicator('user-123')

    expect(mockBot.sendTyping).toHaveBeenCalledWith('user-123')
  })

  it('message handler emits message events', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    await messageHandler!({
      userId: 'user-123',
      text: 'Hello bot',
      _contextToken: 'ctx-1'
    })

    expect(messageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'user-123',
        userId: 'user-123',
        userName: 'user-123',
        text: 'Hello bot'
      })
    )
  })

  it('message handler emits command events for /new', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    const commandSpy = vi.fn()
    adapter.on('command', commandSpy)

    await messageHandler!({
      userId: 'user-123',
      text: '/new',
      _contextToken: 'ctx-1'
    })

    expect(commandSpy).toHaveBeenCalledWith({
      chatId: 'user-123',
      userId: 'user-123',
      userName: 'user-123',
      command: 'new'
    })
  })

  it('message handler filters unauthorized users when allowed_chat_ids is set', async () => {
    const adapter = createAdapter({ allowed_chat_ids: ['allowed-user'] })
    await adapter.connect()

    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    await messageHandler!({
      userId: 'unauthorized-user',
      text: 'Hello',
      _contextToken: 'ctx-1'
    })

    expect(messageSpy).not.toHaveBeenCalled()
  })

  it('message handler allows authorized users when allowed_chat_ids is set', async () => {
    const adapter = createAdapter({ allowed_chat_ids: ['allowed-user'] })
    await adapter.connect()

    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    await messageHandler!({
      userId: 'allowed-user',
      text: 'Hello',
      _contextToken: 'ctx-1'
    })

    expect(messageSpy).toHaveBeenCalledTimes(1)
  })

  it('/whoami command replies with user info', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    const commandSpy = vi.fn()
    adapter.on('command', commandSpy)

    const msg = {
      userId: 'user-123',
      text: '/whoami',
      _contextToken: 'ctx-1'
    }
    await messageHandler!(msg)

    // /whoami should reply directly, not emit command
    expect(commandSpy).not.toHaveBeenCalled()
    expect(mockBot.reply).toHaveBeenCalledTimes(1)
    expect(mockBot.reply.mock.calls[0][1]).toContain('user-123')
  })

  it('clears bot reference when login() fails so stale instance cannot be used or stopped', async () => {
    mockBot.login.mockRejectedValueOnce(new Error('network error'))
    const adapter = createAdapter()
    const qrLogin = vi.fn()
    adapter.on('qrLogin', qrLogin)

    await expect(adapter.connect()).rejects.toThrow('network error')
    await expect(adapter.sendMessage('user-1', 'hello')).rejects.toThrow('Bot is not connected')

    qrLogin.mockClear()
    await adapter.disconnect()

    expect(mockBot.stop).not.toHaveBeenCalled()
    expect(qrLogin).not.toHaveBeenCalled()
  })

  it('clears bot reference and ignores late callbacks when background connect is aborted', async () => {
    let capturedOpts: { onError?: (err: unknown) => void; onQrUrl?: (url: string) => void } | undefined
    const loginStarted = vi.fn()
    const bot = {
      ...mockBot,
      hasCredentials: vi.fn().mockResolvedValue(false),
      login: vi.fn().mockImplementation((opts?: { signal?: AbortSignal }) => {
        loginStarted()
        return new Promise((_, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('Login cancelled')), { once: true })
        })
      })
    }

    vi.mocked(WeixinBot).mockImplementation(function WeixinBotMock(opts?: any) {
      if (!opts?.onQrUrl) {
        return { hasCredentials: vi.fn().mockResolvedValue(false) } as never
      }
      capturedOpts = opts
      return bot as never
    })

    const adapter = createAdapter()
    const qr = vi.fn()
    const qrLogin = vi.fn()
    const log = vi.fn()
    adapter.on('qr', qr)
    adapter.on('qrLogin', qrLogin)
    adapter.on('log', log)

    await adapter.connect()
    await vi.waitFor(() => expect(loginStarted).toHaveBeenCalledTimes(1))

    adapter.abortConnect()
    await new Promise((resolve) => setTimeout(resolve, 10))

    capturedOpts?.onQrUrl?.('https://stale.qr')
    capturedOpts?.onError?.(new Error('stale error'))

    expect(qr).not.toHaveBeenCalled()
    expect(qrLogin).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }))
    await expect(adapter.sendMessage('user-1', 'hello')).rejects.toThrow('Bot is not connected')
  })

  it('stops previous bot on overlapping connect(), forwards signal to run(), and ignores stale bot callbacks', async () => {
    type BotHarness = {
      bot: Record<string, any>
      opts: { onError?: (err: unknown) => void; onQrUrl?: (url: string) => void }
      getMessageHandler: () => ((msg: any) => void | Promise<void>) | null
      getRunSignal: () => AbortSignal | undefined
      rejectRun: (error: unknown) => void
    }

    const createBotHarness = (userId: string): BotHarness => {
      let handler: ((msg: any) => void | Promise<void>) | null = null
      let runSignal: AbortSignal | undefined
      let rejectRun!: (error: unknown) => void
      const bot: Record<string, any> = {
        hasCredentials: vi.fn().mockResolvedValue(true),
        login: vi.fn().mockResolvedValue({ userId }),
        onMessage: vi.fn().mockImplementation((fn: any) => {
          handler = fn
          return bot
        }),
        run: vi.fn().mockImplementation((opts?: { signal?: AbortSignal }) => {
          runSignal = opts?.signal
          return new Promise<void>((_resolve, reject) => {
            rejectRun = reject
          })
        }),
        stop: vi.fn(),
        send: vi.fn().mockResolvedValue(undefined),
        reply: vi.fn().mockResolvedValue(undefined),
        sendTyping: vi.fn().mockResolvedValue(undefined),
        stopTyping: vi.fn().mockResolvedValue(undefined),
        sendFile: vi.fn().mockResolvedValue(undefined),
        downloadImage: vi.fn().mockResolvedValue(null),
        downloadFile: vi.fn().mockResolvedValue(null)
      }
      return {
        bot,
        opts: {},
        getMessageHandler: () => handler,
        getRunSignal: () => runSignal,
        rejectRun: (error: unknown) => rejectRun(error)
      }
    }

    const harnesses = [createBotHarness('user-1'), createBotHarness('user-2')]
    let connectIndex = 0
    vi.mocked(WeixinBot).mockImplementation(function WeixinBotMock(opts?: any) {
      if (!opts?.onQrUrl) {
        return { hasCredentials: vi.fn().mockResolvedValue(true) } as never
      }
      const current = harnesses[connectIndex++]
      current.opts = opts
      return current.bot as never
    })

    const adapter = createAdapter()
    await adapter.connect()

    expect(harnesses[0].bot.run).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) })
    expect(adapter.connected).toBe(true)

    await adapter.connect()

    expect(harnesses[0].bot.stop).toHaveBeenCalledTimes(1)
    expect(harnesses[1].bot.stop).not.toHaveBeenCalled()
    expect(harnesses[1].getRunSignal()).toBeInstanceOf(AbortSignal)
    expect(harnesses[1].getRunSignal()?.aborted).toBe(false)

    const qr = vi.fn()
    const qrLogin = vi.fn()
    const statusChange = vi.fn()
    const message = vi.fn()
    const log = vi.fn()
    adapter.on('qr', qr)
    adapter.on('qrLogin', qrLogin)
    adapter.on('statusChange', statusChange)
    adapter.on('message', message)
    adapter.on('log', log)

    harnesses[0].opts.onQrUrl?.('https://stale.qr')
    harnesses[0].opts.onError?.(new Error('stale error'))
    harnesses[0].rejectRun(new Error('stale polling error'))
    await harnesses[0].getMessageHandler()?.({
      userId: 'user-1',
      text: 'stale message',
      _contextToken: 'ctx-stale'
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(qr).not.toHaveBeenCalled()
    expect(qrLogin).not.toHaveBeenCalled()
    expect(statusChange).not.toHaveBeenCalled()
    expect(message).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }))
    expect(adapter.connected).toBe(true)
    expect(harnesses[1].getRunSignal()?.aborted).toBe(false)

    await harnesses[1].getMessageHandler()?.({
      userId: 'user-2',
      text: 'fresh message',
      _contextToken: 'ctx-fresh'
    })
    expect(message).toHaveBeenCalledTimes(1)
    expect(message).toHaveBeenCalledWith(expect.objectContaining({ text: 'fresh message' }))
  })

  it('drops inbound message whose async media download completes after disconnect()', async () => {
    let resolveImage!: (uri: string) => void
    mockBot.downloadImage.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveImage = resolve
        })
    )

    const adapter = createAdapter()
    await adapter.connect()

    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    const handling = messageHandler!({
      userId: 'user-123',
      text: '',
      _contextToken: 'ctx-1',
      _imageItems: [{ media: { encrypt_query_param: 'img-1' } }]
    })

    await vi.waitFor(() => expect(mockBot.downloadImage).toHaveBeenCalledTimes(1))
    await adapter.disconnect()

    resolveImage('data:image/png;base64,aGVsbG8=')
    await handling

    expect(messageSpy).not.toHaveBeenCalled()
  })
})
