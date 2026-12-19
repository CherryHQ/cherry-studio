import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

const mockBot = {
  use: vi.fn(),
  command: vi.fn(),
  on: vi.fn(),
  api: {
    config: {
      use: vi.fn()
    },
    setMyCommands: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    sendChatAction: vi.fn().mockResolvedValue(undefined),
    sendDocument: vi.fn().mockResolvedValue(undefined)
  },
  catch: vi.fn(),
  start: vi.fn(),
  stop: vi.fn().mockResolvedValue(undefined)
}

vi.mock('grammy', () => {
  class MockInputFile {
    constructor(
      readonly data: Buffer,
      readonly filename: string
    ) {}
  }
  return {
    Bot: vi.fn().mockImplementation(function BotMock() {
      return mockBot
    }),
    InputFile: MockInputFile
  }
})

import { Bot, InputFile } from 'grammy'

import { createTelegramAdapter } from '../telegram/TelegramAdapter'

describe('TelegramAdapter', () => {
  beforeEach(() => {
    // Reset all mock functions but preserve the factory registration
    mockBot.use.mockClear()
    mockBot.command.mockClear()
    mockBot.on.mockClear()
    mockBot.api.setMyCommands.mockClear().mockResolvedValue(undefined)
    mockBot.api.config.use.mockClear()
    mockBot.api.sendMessage.mockClear().mockResolvedValue(undefined)
    mockBot.api.sendChatAction.mockClear().mockResolvedValue(undefined)
    mockBot.api.sendDocument.mockClear().mockResolvedValue(undefined)
    mockBot.catch.mockClear()
    mockBot.start.mockReset().mockImplementation(async (options) => {
      await options?.onStart?.({})
    })
    mockBot.stop.mockReset().mockResolvedValue(undefined)
    vi.mocked(Bot).mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function createAdapter(overrides: Record<string, unknown> = {}): any {
    return createTelegramAdapter({
      channelId: (overrides.channelId as string) ?? 'ch-1',
      channelType: 'telegram',
      agentId: (overrides.agentId as string) ?? 'agent-1',
      channelConfig: {
        bot_token: (overrides.bot_token as string) ?? 'test-token',
        allowed_chat_ids: (overrides.allowed_chat_ids as string[]) ?? ['123']
      }
    })
  }

  function createMockBotInstance() {
    return {
      use: vi.fn(),
      command: vi.fn(),
      on: vi.fn(),
      api: {
        config: {
          use: vi.fn()
        },
        setMyCommands: vi.fn().mockResolvedValue(undefined),
        sendMessage: vi.fn().mockResolvedValue(undefined),
        sendChatAction: vi.fn().mockResolvedValue(undefined),
        sendDocument: vi.fn().mockResolvedValue(undefined)
      },
      catch: vi.fn(),
      start: vi.fn().mockImplementation(async (options) => {
        await options?.onStart?.({})
      }),
      stop: vi.fn().mockResolvedValue(undefined)
    }
  }

  function restoreDefaultBotMock() {
    vi.mocked(Bot)
      .mockReset()
      .mockImplementation(function BotMock() {
        return mockBot
      })
  }

  it('reports connected only after grammY confirms polling startup', async () => {
    let onStart: (() => void) | undefined
    mockBot.start.mockImplementationOnce((options) => {
      onStart = options?.onStart
      return new Promise(() => {})
    })
    const adapter = createAdapter()

    await adapter.connect()
    expect(adapter.connected).toBe(false)

    onStart?.()
    expect(adapter.connected).toBe(true)
  })

  it('aborts only a suspended getUpdates request after 45 seconds', async () => {
    vi.useFakeTimers()
    const adapter = createAdapter()
    await adapter.connect()
    const transformer = mockBot.api.config.use.mock.calls[0][0]
    let requestSignal: AbortSignal | undefined
    const request = vi.fn((_method, _payload, signal?: AbortSignal) => {
      requestSignal = signal
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })

    const upstream = new AbortController()
    const removeListener = vi.spyOn(upstream.signal, 'removeEventListener')
    const polling = transformer(request, 'getUpdates', { timeout: 30 }, upstream.signal)
    const rejected = expect(polling).rejects.toBeDefined()
    await vi.advanceTimersByTimeAsync(44_999)
    expect(requestSignal?.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await rejected
    expect(requestSignal?.aborted).toBe(true)
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('forwards an already-aborted signal to getUpdates', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    const transformer = mockBot.api.config.use.mock.calls[0][0]
    const upstream = new AbortController()
    upstream.abort(new Error('poll cancelled'))
    const request = vi.fn((_method, _payload, signal?: AbortSignal) => {
      expect(signal?.aborted).toBe(true)
      expect(signal?.reason).toBe(upstream.signal.reason)
      return Promise.reject(signal?.reason)
    })

    await expect(transformer(request, 'getUpdates', { timeout: 30 }, upstream.signal)).rejects.toThrow('poll cancelled')
  })

  it('does not apply the polling timeout to sends or uploads', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    const transformer = mockBot.api.config.use.mock.calls[0][0]
    const signal = new AbortController().signal
    const request = vi.fn().mockResolvedValue({ ok: true, result: true })

    await transformer(request, 'sendMessage', { chat_id: '123', text: 'hello' }, signal)
    await transformer(request, 'sendDocument', { chat_id: '123', document: 'file-id' }, signal)

    expect(request).toHaveBeenNthCalledWith(1, 'sendMessage', { chat_id: '123', text: 'hello' }, signal)
    expect(request).toHaveBeenNthCalledWith(2, 'sendDocument', { chat_id: '123', document: 'file-id' }, signal)
  })

  it('coalesces resume events and restarts polling on the same bot', async () => {
    let finishStop: (() => void) | undefined
    let finishPolling: (() => void) | undefined
    mockBot.start.mockImplementationOnce((options) => {
      options?.onStart?.({})
      return new Promise<void>((resolve) => {
        finishPolling = resolve
      })
    })
    mockBot.stop.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishStop = resolve
        })
    )
    const adapter = createAdapter()
    await adapter.connect()

    adapter.handleSystemResume()
    adapter.handleSystemResume()

    expect(mockBot.stop).toHaveBeenCalledOnce()
    finishStop?.()
    finishPolling?.()
    await vi.waitFor(() => expect(mockBot.start).toHaveBeenCalledTimes(2))
    expect(Bot).toHaveBeenCalledOnce()
  })

  it.each(['resume', 'stop failure', 'disconnect'] as const)(
    'waits for real grammY middleware to finish during %s recovery',
    async (scenario) => {
      const { Bot: RealBot } = await vi.importActual<{ Bot: typeof Bot }>('grammy')
      const bot = new RealBot('test-token', {
        botInfo: {
          id: 1,
          is_bot: true,
          first_name: 'Test',
          username: 'test_bot',
          can_join_groups: true,
          can_read_all_group_messages: false,
          supports_inline_queries: false,
          can_connect_to_business: false,
          has_main_web_app: false,
          has_topics_enabled: false,
          allows_users_to_create_topics: false
        }
      })
      vi.mocked(Bot).mockImplementationOnce(function () {
        return bot
      })
      vi.spyOn(bot.api, 'setMyCommands').mockResolvedValue(true)
      vi.spyOn(bot.api, 'deleteWebhook').mockResolvedValue(true)
      const middleware = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      const stopped = Promise.withResolvers<void>()
      bot.use(async (_ctx, next) => {
        entered.resolve()
        await middleware.promise
        await next()
      })
      let activePolls = 0
      let maxActivePolls = 0
      let failStop = scenario === 'stop failure'
      vi.spyOn(bot.api, 'getUpdates')
        .mockResolvedValueOnce([
          {
            update_id: 1,
            message: {
              message_id: 1,
              date: 0,
              chat: { id: 123, type: 'private', first_name: 'User' },
              from: { id: 123, is_bot: false, first_name: 'User' },
              text: 'hello'
            }
          }
        ])
        .mockImplementation(async (payload, signal) => {
          if (!payload?.timeout) {
            stopped.resolve()
            if (failStop) {
              failStop = false
              throw new Error('acknowledgement failed')
            }
            return []
          }
          activePolls++
          maxActivePolls = Math.max(maxActivePolls, activePolls)
          try {
            return await new Promise<never>((_resolve, reject) => {
              if (signal?.aborted) reject(new Error('poll aborted'))
              else signal?.addEventListener('abort', () => reject(new Error('poll aborted')), { once: true })
            })
          } finally {
            activePolls--
          }
        })
      const adapter = createAdapter()
      const messages: string[] = []
      adapter.on('message', (event: { text: string }) => messages.push(event.text))

      try {
        await adapter.connect()
        await entered.promise
        adapter.handleSystemResume()
        adapter.handleSystemResume()
        await stopped.promise
        await new Promise<void>((resolve) => setImmediate(resolve))

        expect(adapter.connected).toBe(false)
        expect(activePolls).toBe(0)
        if (scenario === 'disconnect') await adapter.disconnect()
        middleware.resolve()
        await vi.waitFor(() => expect(messages).toEqual(['hello']))
        await new Promise<void>((resolve) => setImmediate(resolve))

        expect(adapter.connected).toBe(scenario !== 'disconnect')
        expect(activePolls).toBe(scenario === 'disconnect' ? 0 : 1)
        expect(maxActivePolls).toBe(scenario === 'disconnect' ? 0 : 1)
      } finally {
        middleware.resolve()
        await adapter.disconnect()
      }
    }
  )

  it('ignores resume until initial polling setup has completed', async () => {
    let finishSetup: (() => void) | undefined
    mockBot.api.setMyCommands.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSetup = resolve
        })
    )
    const adapter = createAdapter()

    const connecting = adapter.connect()
    await Promise.resolve()
    adapter.handleSystemResume()
    expect(mockBot.stop).not.toHaveBeenCalled()

    finishSetup?.()
    await connecting
    expect(mockBot.start).toHaveBeenCalledOnce()
  })

  it('restarts polling after resume even when stopping the stale poll fails', async () => {
    mockBot.stop.mockRejectedValueOnce(new Error('stale poll stop failed'))
    const adapter = createAdapter()
    await adapter.connect()

    adapter.handleSystemResume()

    await vi.waitFor(() => expect(mockBot.start).toHaveBeenCalledTimes(2))
    expect(Bot).toHaveBeenCalledOnce()
  })

  it('does not revive polling when disconnected during resume recovery', async () => {
    let finishResumeStop: (() => void) | undefined
    mockBot.stop.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishResumeStop = resolve
        })
    )
    const adapter = createAdapter()
    await adapter.connect()

    adapter.handleSystemResume()
    const disconnecting = adapter.disconnect()
    finishResumeStop?.()
    await disconnecting
    await Promise.resolve()

    expect(mockBot.start).toHaveBeenCalledOnce()
  })

  // channel-adapters-2: grammY rethrows a fatal 409/Conflict out of bot.start(); the adapter
  // must reconnect with backoff instead of staying permanently down.
  it('reconnects with backoff when polling rejects (REGRESSION channel-adapters-2)', async () => {
    vi.useFakeTimers()
    const adapter = createAdapter()
    mockBot.start.mockReset()
    // First polling attempt fails (recoverable 409); the reconnect attempt succeeds.
    mockBot.start
      .mockRejectedValueOnce(new Error('409: Conflict'))
      .mockImplementationOnce(async (options) => options?.onStart?.({}))

    await adapter.connect()
    await vi.advanceTimersByTimeAsync(0) // let the rejection handler schedule the reconnect
    expect(mockBot.start).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1000) // first backoff delay
    expect(mockBot.start).toHaveBeenCalledTimes(2) // reconnected
  })

  it('does not reconnect after disconnect() (REGRESSION channel-adapters-2)', async () => {
    vi.useFakeTimers()
    const adapter = createAdapter()
    mockBot.start.mockReset()
    mockBot.start.mockRejectedValue(new Error('409: Conflict'))

    await adapter.connect()
    await vi.advanceTimersByTimeAsync(0) // a reconnect is now pending
    await adapter.disconnect() // shouldStop + clear the pending reconnect timer

    const callsAfterDisconnect = mockBot.start.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockBot.start.mock.calls.length).toBe(callsAfterDisconnect) // no further reconnect
  })

  it('sendMessage() falls back to plain text on MarkdownV2 error', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    mockBot.api.sendMessage.mockRejectedValueOnce(new Error("Bad Request: can't parse"))

    await adapter.sendMessage('123', 'Hello')

    expect(mockBot.api.sendMessage).toHaveBeenCalledTimes(2)
    // Second call should be plain text fallback
    expect(mockBot.api.sendMessage.mock.calls[1][1]).toBe('Hello')
  })

  it('sendMessage() chunks long messages', async () => {
    vi.useFakeTimers()
    const adapter = createAdapter()
    await adapter.connect()

    const longText = 'A'.repeat(5000)
    const sendPromise = adapter.sendMessage('123', longText)

    // Flush all pending timers (inter-chunk delays) regardless of count
    await vi.runAllTimersAsync()
    await sendPromise

    expect(mockBot.api.sendMessage).toHaveBeenCalledTimes(2)
    // After MarkdownV2 conversion the total length may differ slightly
    const totalSent = mockBot.api.sendMessage.mock.calls[0][1].length + mockBot.api.sendMessage.mock.calls[1][1].length
    expect(totalSent).toBe(5000)
  })

  it('sendFile() sends a document built from the decoded buffer and filename', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    const data = Buffer.from('file-bytes').toString('base64')
    await adapter.sendFile('123', { filename: 'report.pdf', data, media_type: 'application/pdf', size: 10 })

    expect(mockBot.api.sendDocument).toHaveBeenCalledTimes(1)
    const [chatId, inputFile] = mockBot.api.sendDocument.mock.calls[0]
    expect(chatId).toBe('123')
    expect(inputFile).toBeInstanceOf(InputFile)
    expect(inputFile.filename).toBe('report.pdf')
    expect(inputFile.data.toString()).toBe('file-bytes')
  })

  it('sendTypingIndicator() sends typing action', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    await adapter.sendTypingIndicator('123')

    expect(mockBot.api.sendChatAction).toHaveBeenCalledWith('123', 'typing')
  })

  it('auth middleware blocks unauthorized chats', async () => {
    const adapter = createAdapter({ allowed_chat_ids: ['123'] })
    await adapter.connect()

    // Extract the auth middleware
    const middleware = mockBot.use.mock.calls[0][0] as (ctx: any, next: () => Promise<void>) => Promise<void>

    const next = vi.fn()

    // Unauthorized chat
    await middleware({ chat: { id: 999 } }, next)
    expect(next).not.toHaveBeenCalled()

    // Authorized chat
    next.mockClear()
    await middleware({ chat: { id: 123 } }, next)
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('command handler emits command events', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    const commandSpy = vi.fn()
    adapter.on('command', commandSpy)

    // Find the 'new' command handler (first bot.command call)
    const commandHandler = mockBot.command.mock.calls[0][1] as (ctx: any) => void

    commandHandler({
      chat: { id: 123 },
      from: { id: 456, first_name: 'TestUser' }
    })

    expect(commandSpy).toHaveBeenCalledWith({
      chatId: '123',
      userId: '456',
      userName: 'TestUser',
      command: 'new'
    })
  })

  it('whoami command handler emits command events', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    const commandSpy = vi.fn()
    adapter.on('command', commandSpy)

    const commandHandler = mockBot.command.mock.calls[3][1] as (ctx: any) => void

    commandHandler({
      chat: { id: 123 },
      from: { id: 456, first_name: 'TestUser' }
    })

    expect(commandSpy).toHaveBeenCalledWith({
      chatId: '123',
      userId: '456',
      userName: 'TestUser',
      command: 'whoami'
    })
  })

  it('message handler emits message events', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    const messageSpy = vi.fn()
    adapter.on('message', messageSpy)

    // Extract the message:text handler
    const messageHandler = mockBot.on.mock.calls[0][1] as (ctx: any) => void

    messageHandler({
      chat: { id: 123 },
      from: { id: 456, first_name: 'TestUser' },
      message: { text: 'Hello bot' }
    })

    expect(messageSpy).toHaveBeenCalledWith({
      chatId: '123',
      userId: '456',
      userName: 'TestUser',
      text: 'Hello bot'
    })
  })

  it('forwards AbortSignal to setMyCommands during connect() and skips polling when disconnect() or abortConnect() interrupts setup', async () => {
    const bot1 = createMockBotInstance()
    let signal1: AbortSignal | undefined
    let resolveCommands1: (() => void) | undefined
    bot1.api.setMyCommands.mockImplementationOnce((_commands: unknown, _other: unknown, signal?: AbortSignal) => {
      signal1 = signal
      return new Promise<true>((resolve) => {
        resolveCommands1 = () => resolve(true)
      })
    })

    const bot2 = createMockBotInstance()
    let signal2: AbortSignal | undefined
    bot2.api.setMyCommands.mockImplementationOnce((_commands: unknown, _other: unknown, signal?: AbortSignal) => {
      signal2 = signal
      return new Promise<true>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), {
          once: true
        })
      })
    })

    vi.mocked(Bot)
      .mockImplementationOnce(function () {
        return bot1 as unknown as Bot
      })
      .mockImplementationOnce(function () {
        return bot2 as unknown as Bot
      })

    const adapter1 = createAdapter()
    const adapter2 = createAdapter()
    try {
      const connecting1 = adapter1.connect()
      await vi.waitFor(() => expect(bot1.api.setMyCommands).toHaveBeenCalledOnce())
      expect(signal1).toBeInstanceOf(AbortSignal)
      expect(signal1!.aborted).toBe(false)

      await adapter1.disconnect()
      expect(signal1!.aborted).toBe(true)

      resolveCommands1?.()
      await connecting1
      expect(bot1.start).not.toHaveBeenCalled()
      expect(adapter1.connected).toBe(false)

      const logSpy2 = vi.fn()
      adapter2.on('log', logSpy2)
      const connecting2 = adapter2.connect()
      await vi.waitFor(() => expect(bot2.api.setMyCommands).toHaveBeenCalledOnce())
      expect(signal2).toBeInstanceOf(AbortSignal)
      expect(signal2!.aborted).toBe(false)

      adapter2.abortConnect()
      await connecting2
      expect(signal2!.aborted).toBe(true)
      expect(bot2.start).not.toHaveBeenCalled()
      expect(adapter2.connected).toBe(false)
      expect(logSpy2).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }))
    } finally {
      resolveCommands1?.()
      await adapter1.disconnect()
      await adapter2.disconnect()
      restoreDefaultBotMock()
    }
  })

  it('aborts an in-flight reconnect setMyCommands request on disconnect() and abortConnect()', async () => {
    vi.useFakeTimers()
    const bot1 = createMockBotInstance()
    bot1.start.mockRejectedValueOnce(new Error('409: Conflict'))
    const bot2 = createMockBotInstance()
    let signal1: AbortSignal | undefined
    bot2.api.setMyCommands.mockImplementationOnce((_commands: unknown, _other: unknown, signal?: AbortSignal) => {
      signal1 = signal
      return new Promise<true>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), {
          once: true
        })
      })
    })

    const bot3 = createMockBotInstance()
    bot3.start.mockRejectedValueOnce(new Error('409: Conflict'))
    const bot4 = createMockBotInstance()
    let signal2: AbortSignal | undefined
    bot4.api.setMyCommands.mockImplementationOnce((_commands: unknown, _other: unknown, signal?: AbortSignal) => {
      signal2 = signal
      return new Promise<true>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), {
          once: true
        })
      })
    })

    vi.mocked(Bot)
      .mockImplementationOnce(function () {
        return bot1 as unknown as Bot
      })
      .mockImplementationOnce(function () {
        return bot2 as unknown as Bot
      })
      .mockImplementationOnce(function () {
        return bot3 as unknown as Bot
      })
      .mockImplementationOnce(function () {
        return bot4 as unknown as Bot
      })

    const adapter1 = createAdapter()
    const adapter2 = createAdapter()
    try {
      await adapter1.connect()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(1_000)

      expect(signal1).toBeInstanceOf(AbortSignal)
      expect(signal1!.aborted).toBe(false)

      const statusSpy1 = vi.fn()
      const logSpy1 = vi.fn()
      adapter1.on('statusChange', statusSpy1)
      adapter1.on('log', logSpy1)
      await adapter1.disconnect()
      await vi.advanceTimersByTimeAsync(0)

      expect(signal1!.aborted).toBe(true)
      expect(statusSpy1).not.toHaveBeenCalled()
      expect(logSpy1).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }))
      expect(bot2.start).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)

      await adapter2.connect()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(1_000)

      expect(signal2).toBeInstanceOf(AbortSignal)
      expect(signal2!.aborted).toBe(false)

      const statusSpy2 = vi.fn()
      const logSpy2 = vi.fn()
      adapter2.on('statusChange', statusSpy2)
      adapter2.on('log', logSpy2)
      adapter2.abortConnect()
      await vi.advanceTimersByTimeAsync(0)

      expect(signal2!.aborted).toBe(true)
      expect(statusSpy2).not.toHaveBeenCalled()
      expect(logSpy2).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }))
      expect(bot4.start).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      await adapter1.disconnect()
      await adapter2.disconnect()
      restoreDefaultBotMock()
    }
  })

  it('allows a fresh connect() after disconnect() while an earlier reconnect setup is still unsettled and ignores late settlement', async () => {
    vi.useFakeTimers()
    const bot1 = createMockBotInstance()
    bot1.start.mockRejectedValueOnce(new Error('409: Conflict'))
    const bot2 = createMockBotInstance()
    let staleSignal1: AbortSignal | undefined
    let resolveStaleCommands: (() => void) | undefined
    bot2.api.setMyCommands.mockImplementationOnce((_commands: unknown, _other: unknown, signal?: AbortSignal) => {
      staleSignal1 = signal
      return new Promise<true>((resolve) => {
        resolveStaleCommands = () => resolve(true)
      })
    })
    const bot3 = createMockBotInstance()

    const bot4 = createMockBotInstance()
    bot4.start.mockRejectedValueOnce(new Error('409: Conflict'))
    const bot5 = createMockBotInstance()
    let staleSignal2: AbortSignal | undefined
    let rejectStaleCommands: ((err: Error) => void) | undefined
    bot5.api.setMyCommands.mockImplementationOnce((_commands: unknown, _other: unknown, signal?: AbortSignal) => {
      staleSignal2 = signal
      return new Promise<true>((_resolve, reject) => {
        rejectStaleCommands = reject
      })
    })
    const bot6 = createMockBotInstance()

    vi.mocked(Bot)
      .mockImplementationOnce(function () {
        return bot1 as unknown as Bot
      })
      .mockImplementationOnce(function () {
        return bot2 as unknown as Bot
      })
      .mockImplementationOnce(function () {
        return bot3 as unknown as Bot
      })
      .mockImplementationOnce(function () {
        return bot4 as unknown as Bot
      })
      .mockImplementationOnce(function () {
        return bot5 as unknown as Bot
      })
      .mockImplementationOnce(function () {
        return bot6 as unknown as Bot
      })

    const adapter = createAdapter()
    try {
      await adapter.connect()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(1_000)

      expect(staleSignal1).toBeInstanceOf(AbortSignal)
      expect(staleSignal1!.aborted).toBe(false)

      await adapter.disconnect()
      expect(staleSignal1!.aborted).toBe(true)

      await adapter.connect()
      expect(bot3.start).toHaveBeenCalledOnce()
      expect(adapter.connected).toBe(true)

      const logSpy1 = vi.fn()
      adapter.on('log', logSpy1)
      resolveStaleCommands?.()
      await vi.advanceTimersByTimeAsync(0)

      expect(bot2.start).not.toHaveBeenCalled()
      expect(adapter.connected).toBe(true)
      expect(logSpy1).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }))

      await adapter.disconnect()

      await adapter.connect()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(1_000)

      expect(staleSignal2).toBeInstanceOf(AbortSignal)
      expect(staleSignal2!.aborted).toBe(false)

      await adapter.disconnect()
      expect(staleSignal2!.aborted).toBe(true)

      await adapter.connect()
      expect(bot6.start).toHaveBeenCalledOnce()
      expect(adapter.connected).toBe(true)

      const statusSpy2 = vi.fn()
      const logSpy2 = vi.fn()
      adapter.on('statusChange', statusSpy2)
      adapter.on('log', logSpy2)
      rejectStaleCommands?.(new Error('late stale failure'))
      await vi.advanceTimersByTimeAsync(0)

      expect(statusSpy2).not.toHaveBeenCalled()
      expect(logSpy2).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }))
      expect(adapter.connected).toBe(true)
      expect(bot5.start).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(60_000)
      expect(Bot).toHaveBeenCalledTimes(6)
    } finally {
      resolveStaleCommands?.()
      await adapter.disconnect()
      restoreDefaultBotMock()
    }
  })

  it('clears pending resume state on disconnect() so a subsequent connect() still handles system resume', async () => {
    const bot1 = createMockBotInstance()
    let resolvePolling1: (() => void) | undefined
    bot1.start.mockImplementationOnce(async (options: { onStart?: (info: unknown) => void }) => {
      options?.onStart?.({})
      await new Promise<void>((resolve) => {
        resolvePolling1 = resolve
      })
    })
    const bot2 = createMockBotInstance()

    vi.mocked(Bot)
      .mockImplementationOnce(function () {
        return bot1 as unknown as Bot
      })
      .mockImplementationOnce(function () {
        return bot2 as unknown as Bot
      })

    const adapter = createAdapter()
    try {
      await adapter.connect()
      adapter.handleSystemResume()
      await adapter.disconnect()

      await adapter.connect()
      expect(adapter.connected).toBe(true)

      adapter.handleSystemResume()
      await vi.waitFor(() => expect(bot2.start).toHaveBeenCalledTimes(2))
      expect(bot2.stop).toHaveBeenCalledOnce()

      resolvePolling1?.()
      await Promise.resolve()
      expect(bot1.start).toHaveBeenCalledOnce()
      expect(adapter.connected).toBe(true)
    } finally {
      resolvePolling1?.()
      await adapter.disconnect()
      restoreDefaultBotMock()
    }
  })
})
