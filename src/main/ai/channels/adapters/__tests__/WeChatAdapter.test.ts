import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { t } from '@main/i18n'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), silly: vi.fn() })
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
import { connectWithRuntime } from './connectWithRuntime'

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

  it('leaves an expired interactive login waiting for the user', async () => {
    vi.useFakeTimers()
    mockBot.hasCredentials.mockResolvedValue(false)
    mockBot.login.mockRejectedValue(
      new Error('QR login failed after 3 expired QR codes. Use config tool to reconnect.')
    )
    const adapter = createAdapter()
    const status = vi.fn()
    adapter.on('qrLogin', status)

    await connectWithRuntime(adapter)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(status).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'expired' }) })
    )
    expect(mockBot.login).toHaveBeenCalledOnce()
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

  it('sendPartialReply() delivers a finished part as its own message', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    await expect(adapter.sendPartialReply('user-123', 'Looking into it')).resolves.toBe(true)
    expect(mockBot.send).toHaveBeenCalledWith('user-123', 'Looking into it')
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

  it('asks the sender to retry when no media arrives and keeps usable parts on partial failure', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    const message = vi.fn()
    adapter.on('message', message)
    const incoming = { userId: 'user-1', text: '', _imageItems: [{}], _fileItems: [{}] }

    await messageHandler!(incoming)
    expect(message).not.toHaveBeenCalled()
    expect(mockBot.reply).toHaveBeenCalledWith(incoming, t('common.channel_message_dropped'))

    mockBot.downloadImage.mockResolvedValueOnce('data:image/png;base64,YQ==')
    mockBot.reply.mockRejectedValueOnce(new Error('offline'))
    await messageHandler!({ ...incoming, text: '[video]' })
    expect(mockBot.reply).toHaveBeenLastCalledWith(expect.anything(), t('common.channel_attachment_dropped'))
    expect(message).toHaveBeenCalledWith(
      expect.objectContaining({ text: '[video]', images: [{ media_type: 'image/png', data: 'YQ==' }] })
    )
  })

  it.each(['_imageItems', '_fileItems'])('drops quoted media when all %s downloads fail', async (field) => {
    const adapter = createAdapter()
    await adapter.connect()
    const delivered = vi.fn()
    adapter.on('message', delivered)
    const incoming = { userId: 'user-1', text: '[quote: Earlier message]', hasBodyText: false, [field]: [{}] }

    await messageHandler!(incoming)

    expect(delivered).not.toHaveBeenCalled()
    expect(mockBot.reply).toHaveBeenCalledExactlyOnceWith(incoming, t('common.channel_message_dropped'))
  })

  it('preserves quote-only text without attachments and messages from callers without body metadata', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    const delivered = vi.fn()
    adapter.on('message', delivered)
    const text = '[quote: Earlier message]'

    await messageHandler!({ userId: 'user-1', type: 'text', text, hasBodyText: false })
    expect(delivered).toHaveBeenLastCalledWith(expect.objectContaining({ text }))
    expect(mockBot.reply).not.toHaveBeenCalled()

    delivered.mockClear()
    await messageHandler!({ userId: 'user-1', type: 'text', text: 'new body', _imageItems: [{}] })
    expect(delivered).toHaveBeenCalledWith(expect.objectContaining({ text: 'new body' }))
    expect(mockBot.reply).toHaveBeenCalledWith(expect.anything(), t('common.channel_attachment_dropped'))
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

  it('rejects outbound operations while initial QR login is pending and cleans up on failure and disconnect', async () => {
    let rejectLogin!: (error: Error) => void
    const bot = {
      ...mockBot,
      hasCredentials: vi.fn().mockResolvedValue(false),
      login: vi.fn().mockImplementation(
        () =>
          new Promise((_, reject) => {
            rejectLogin = reject
          })
      )
    }

    vi.mocked(WeixinBot).mockImplementation(function WeixinBotMock(opts?: any) {
      if (!opts?.onQrUrl) {
        return { hasCredentials: vi.fn().mockResolvedValue(false) } as never
      }
      return bot as never
    })

    const adapter = createAdapter()
    const qrLogin = vi.fn()
    const statusChange = vi.fn()
    adapter.on('qrLogin', qrLogin)
    adapter.on('statusChange', statusChange)

    await adapter.connect()
    await vi.waitFor(() => expect(bot.login).toHaveBeenCalledTimes(1))

    await expect(adapter.sendMessage('user-1', 'Task failed')).rejects.toThrow('Bot is not connected')
    await expect(
      adapter.sendFile('user-1', {
        filename: 'report.txt',
        data: Buffer.from('hi').toString('base64'),
        media_type: 'text/plain',
        size: 2
      })
    ).rejects.toThrow('Bot is not connected')
    await expect(adapter.sendTypingIndicator('user-1')).rejects.toThrow('Bot is not connected')

    expect(bot.send).not.toHaveBeenCalled()
    expect(bot.sendFile).not.toHaveBeenCalled()
    expect(bot.sendTyping).not.toHaveBeenCalled()
    expect(bot.login).toHaveBeenCalledTimes(1)

    rejectLogin(new Error('QR login failed'))
    await vi.waitFor(() =>
      expect(statusChange).toHaveBeenCalledWith({
        channelId: 'ch-1',
        connected: false,
        error: 'QR login failed'
      })
    )
    expect(qrLogin).toHaveBeenCalledWith({
      type: 'wechat',
      data: { channelId: 'ch-1', url: '', status: 'error', userId: undefined }
    })

    qrLogin.mockClear()
    await adapter.disconnect()

    expect(bot.stop).not.toHaveBeenCalled()
    expect(qrLogin).not.toHaveBeenCalled()
    expect(adapter.connected).toBe(false)
  })

  it('ignores rejection from a superseded pending QR login before and after replacement connects', async () => {
    let rejectLogin1!: (error: Error) => void
    let resolveLogin2!: (creds: { userId: string }) => void
    let rejectLateLogin1!: (error: Error) => void
    let resolveLogin3!: (creds: { userId: string }) => void

    const createPendingBot = (
      onLogin: (resolve: (v: { userId: string }) => void, reject: (e: Error) => void) => void
    ) => {
      const bot: Record<string, any> = {
        ...mockBot,
        hasCredentials: vi.fn().mockResolvedValue(false),
        login: vi.fn().mockImplementation(
          () =>
            new Promise<{ userId: string }>((resolve, reject) => {
              onLogin(resolve, reject)
            })
        ),
        run: vi.fn().mockReturnValue(new Promise<void>(() => {})),
        stop: vi.fn()
      }
      return bot
    }

    const bot1 = createPendingBot((_resolve, reject) => {
      rejectLogin1 = reject
    })
    bot1.stop.mockImplementation(() => {
      rejectLogin1(new Error('Login cancelled'))
    })

    const bot2 = createPendingBot((resolve) => {
      resolveLogin2 = resolve
    })
    const bot3 = createPendingBot((_resolve, reject) => {
      rejectLateLogin1 = reject
    })
    const bot4 = createPendingBot((resolve) => {
      resolveLogin3 = resolve
    })

    const bots = [bot1, bot2, bot3, bot4]
    let botIndex = 0
    vi.mocked(WeixinBot).mockImplementation(function WeixinBotMock(opts?: any) {
      if (!opts?.onQrUrl) {
        return { hasCredentials: vi.fn().mockResolvedValue(false) } as never
      }
      return bots[botIndex++] as never
    })

    const adapter = createAdapter()
    const qrLogin = vi.fn()
    const statusChange = vi.fn()
    adapter.on('qrLogin', qrLogin)
    adapter.on('statusChange', statusChange)

    // Case 1: first pending login rejects immediately when superseded before replacement resolves
    await adapter.connect()
    await vi.waitFor(() => expect(bot1.login).toHaveBeenCalledTimes(1))

    await adapter.connect()
    await vi.waitFor(() => expect(bot2.login).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(bot1.stop).toHaveBeenCalledTimes(1)
    expect(qrLogin).not.toHaveBeenCalled()
    expect(statusChange).not.toHaveBeenCalled()

    resolveLogin2({ userId: 'user-2' })
    await vi.waitFor(() => expect(adapter.connected).toBe(true))
    expect(statusChange).toHaveBeenCalledTimes(1)
    expect(statusChange).toHaveBeenCalledWith({ channelId: 'ch-1', connected: true })
    expect(qrLogin).toHaveBeenCalledWith({
      type: 'wechat',
      data: { channelId: 'ch-1', url: '', status: 'confirmed', userId: 'user-2' }
    })

    // Case 2: superseded pending login rejects late after the newer connection is already active
    qrLogin.mockClear()
    statusChange.mockClear()

    await adapter.connect()
    await vi.waitFor(() => expect(bot3.login).toHaveBeenCalledTimes(1))

    await adapter.connect()
    await vi.waitFor(() => expect(bot4.login).toHaveBeenCalledTimes(1))
    expect(bot3.stop).toHaveBeenCalledTimes(1)

    resolveLogin3({ userId: 'user-4' })
    await vi.waitFor(() =>
      expect(qrLogin).toHaveBeenCalledWith({
        type: 'wechat',
        data: { channelId: 'ch-1', url: '', status: 'confirmed', userId: 'user-4' }
      })
    )

    rejectLateLogin1(new Error('Login cancelled'))
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(adapter.connected).toBe(true)
    expect(qrLogin).toHaveBeenCalledTimes(1)
    expect(statusChange).toHaveBeenCalledTimes(1)
    expect(statusChange).toHaveBeenCalledWith({ channelId: 'ch-1', connected: true })
  })
})
