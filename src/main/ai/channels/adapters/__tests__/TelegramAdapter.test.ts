import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  silly: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => loggerMocks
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
    sendMessageDraft: vi.fn().mockResolvedValue(true),
    sendChatAction: vi.fn().mockResolvedValue(undefined),
    sendDocument: vi.fn().mockResolvedValue(undefined),
    getFile: vi.fn()
  },
  catch: vi.fn(),
  start: vi.fn(),
  stop: vi.fn().mockResolvedValue(undefined)
}

const downloads = vi.hoisted(() => ({ downloadImageAsBase64: vi.fn(), downloadFileAsBase64: vi.fn() }))

vi.mock('@main/utils/downloadAsBase64', () => ({ ...downloads, MAX_FILE_SIZE_BYTES: 100 * 1024 * 1024 }))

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

import { Bot, type HttpError as GrammyHttpError, InputFile } from 'grammy'

import { t } from '@main/i18n'

import { createTelegramAdapter } from '../telegram/TelegramAdapter'
import { connectWithRuntime } from './connectWithRuntime'

describe('TelegramAdapter', () => {
  beforeEach(() => {
    // Reset all mock functions but preserve the factory registration
    mockBot.use.mockClear()
    mockBot.command.mockClear()
    mockBot.on.mockClear()
    mockBot.api.setMyCommands.mockClear().mockResolvedValue(undefined)
    mockBot.api.config.use.mockClear()
    mockBot.api.sendMessage.mockClear().mockResolvedValue(undefined)
    mockBot.api.sendMessageDraft.mockClear().mockResolvedValue(true)
    mockBot.api.sendChatAction.mockClear().mockResolvedValue(undefined)
    mockBot.api.sendDocument.mockClear().mockResolvedValue(undefined)
    mockBot.api.getFile.mockReset().mockResolvedValue({ file_path: 'media/file_1' })
    downloads.downloadImageAsBase64.mockReset().mockResolvedValue({ data: 'YQ==', media_type: 'image/png' })
    downloads.downloadFileAsBase64
      .mockReset()
      .mockResolvedValue({ filename: 'report.pdf', data: 'YQ==', media_type: 'application/octet-stream', size: 1 })
    mockBot.catch.mockClear()
    mockBot.start.mockReset().mockImplementation(async (options) => {
      await options?.onStart?.({})
    })
    mockBot.stop.mockReset().mockResolvedValue(undefined)
    vi.mocked(Bot).mockClear()
    loggerMocks.info.mockClear()
    loggerMocks.error.mockClear()
    loggerMocks.warn.mockClear()
    loggerMocks.debug.mockClear()
    loggerMocks.silly.mockClear()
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

  it.each(['setMyCommands', 'polling'])('stops after Telegram rejects the token during %s', async (phase) => {
    vi.useFakeTimers()
    const request = phase === 'polling' ? mockBot.start : mockBot.api.setMyCommands
    request.mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { error_code: 401 }))
    const adapter = createAdapter()
    const connecting = connectWithRuntime(adapter)
    if (phase === 'setMyCommands') {
      await expect(connecting).rejects.toThrow('Unauthorized')
      expect(mockBot.start).not.toHaveBeenCalled()
    } else {
      await connecting
    }
    await vi.advanceTimersByTimeAsync(600_000)
    expect(mockBot.api.setMyCommands).toHaveBeenCalledOnce()
    expect(adapter.connected).toBe(false)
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

    await connectWithRuntime(adapter)
    await vi.advanceTimersByTimeAsync(0) // let the rejection handler schedule the reconnect
    expect(mockBot.start).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1000) // first backoff delay
    expect(mockBot.start).toHaveBeenCalledTimes(2) // reconnected
  })

  it('backs off across immediate conflicts after onStart and resets after a stable poll', async () => {
    vi.useFakeTimers()
    let failPoll!: () => void
    mockBot.start.mockImplementation((options) => {
      options.onStart()
      return new Promise<void>((_, reject) => {
        failPoll = () => reject(new Error('409: Conflict'))
      })
    })
    const adapter = createAdapter()
    await connectWithRuntime(adapter)

    for (const delay of [1_000, 2_000, 4_000]) {
      const starts = mockBot.start.mock.calls.length
      failPoll()
      await vi.advanceTimersByTimeAsync(delay * 0.9 - 1)
      expect(adapter.connected).toBe(false)
      expect(mockBot.start).toHaveBeenCalledTimes(starts)
      await vi.advanceTimersByTimeAsync(delay * 0.1 + 1)
      expect(adapter.connected).toBe(true)
      expect(mockBot.start).toHaveBeenCalledTimes(starts + 1)
    }

    await vi.advanceTimersByTimeAsync(30_000)
    failPoll()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockBot.start).toHaveBeenCalledTimes(5)
  })

  it('cancels an in-flight retry during command setup without starting another poll', async () => {
    vi.useFakeTimers()
    mockBot.start.mockRejectedValueOnce(new Error('409: Conflict'))
    const runtime = await connectWithRuntime(createAdapter())
    let finishSetup!: () => void
    mockBot.api.setMyCommands.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSetup = resolve
        })
    )
    await vi.advanceTimersByTimeAsync(1_000)
    const signal = mockBot.api.setMyCommands.mock.calls[1][2]
    const wasAborted = signal?.aborted
    const disposing = runtime.dispose()
    const abortedOnDispose = signal?.aborted
    finishSetup()
    await disposing
    expect(wasAborted).toBe(false)
    expect(abortedOnDispose).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockBot.start).toHaveBeenCalledOnce()
  })

  it('does not reconnect after disconnect() (REGRESSION channel-adapters-2)', async () => {
    vi.useFakeTimers()
    const adapter = createAdapter()
    mockBot.start.mockReset()
    mockBot.start.mockRejectedValue(new Error('409: Conflict'))

    const runtime = await connectWithRuntime(adapter)
    await runtime.dispose()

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

  it('onTextUpdate() uses a stable non-zero draft_id per stream and rotates after completion or error', async () => {
    const adapter = createAdapter({ allowed_chat_ids: ['123', '456'] })
    await adapter.connect()

    await adapter.onTextUpdate('123', 'Hello')
    await adapter.onTextUpdate('123', 'Hello world')
    await adapter.onTextUpdate('456', 'Other chat')

    const firstChatDraftId = mockBot.api.sendMessageDraft.mock.calls[0][1]
    const secondUpdateDraftId = mockBot.api.sendMessageDraft.mock.calls[1][1]
    const otherChatDraftId = mockBot.api.sendMessageDraft.mock.calls[2][1]

    expect(mockBot.api.sendMessageDraft.mock.calls[0]).toEqual([123, firstChatDraftId, 'Hello'])
    expect(mockBot.api.sendMessageDraft.mock.calls[1]).toEqual([123, firstChatDraftId, 'Hello world'])
    expect(Number.isSafeInteger(firstChatDraftId) && firstChatDraftId > 0).toBe(true)
    expect(secondUpdateDraftId).toBe(firstChatDraftId)
    expect(Number.isSafeInteger(otherChatDraftId) && otherChatDraftId > 0).toBe(true)
    expect(otherChatDraftId).not.toBe(firstChatDraftId)

    expect(await adapter.onStreamComplete('123', 'Hello world')).toBe(false)
    // Completing chat 123 must not reset chat 456's active draft
    await adapter.onTextUpdate('456', 'Other chat continued')
    expect(mockBot.api.sendMessageDraft.mock.calls[3]).toEqual([456, otherChatDraftId, 'Other chat continued'])

    // Next stream in chat 123 gets a fresh non-zero draft_id
    await adapter.onTextUpdate('123', 'Second reply')
    const rotatedDraftId = mockBot.api.sendMessageDraft.mock.calls[4][1]
    expect(Number.isSafeInteger(rotatedDraftId) && rotatedDraftId > 0).toBe(true)
    expect(rotatedDraftId).not.toBe(firstChatDraftId)

    expect(await adapter.onStreamError('123', 'stream failed')).toBe(false)
    await adapter.onTextUpdate('123', 'Third reply')
    const postErrorDraftId = mockBot.api.sendMessageDraft.mock.calls[5][1]
    expect(Number.isSafeInteger(postErrorDraftId) && postErrorDraftId > 0).toBe(true)
    expect(postErrorDraftId).not.toBe(rotatedDraftId)
  })

  it('onTextUpdate() skips non-private chat IDs and empty or whitespace-only text', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    await adapter.onTextUpdate('-1001234567890', 'Group preview')
    await adapter.onTextUpdate('0', 'Zero chat')
    await adapter.onTextUpdate('not-a-number', 'Invalid chat')
    await adapter.onTextUpdate('123', '')
    await adapter.onTextUpdate('123', '   \n\t  ')

    expect(mockBot.api.sendMessageDraft).not.toHaveBeenCalled()
  })

  it('onTextUpdate() truncates drafts over 4096 characters without splitting a surrogate pair', async () => {
    const adapter = createAdapter()
    await adapter.connect()

    // 4094 ASCII chars + 2-unit emoji (indices 4094-4095) + trailing chars -> index 4095 is low surrogate
    const emojiText = `${'a'.repeat(4094)}😀tail`
    await adapter.onTextUpdate('123', emojiText)

    expect(mockBot.api.sendMessageDraft).toHaveBeenCalledTimes(1)
    const sentText = mockBot.api.sendMessageDraft.mock.calls[0][2] as string
    expect(sentText.length).toBeLessThanOrEqual(4096)
    expect(sentText.endsWith('…')).toBe(true)
    expect(sentText).toBe(`${'a'.repeat(4094)}…`)
  })

  it('disconnect() clears active draft IDs so subsequent streams allocate new ones', async () => {
    const adapter = createAdapter()
    await adapter.connect()
    await adapter.onTextUpdate('123', 'Before disconnect')
    const draftIdBefore = mockBot.api.sendMessageDraft.mock.calls[0][1]

    await adapter.disconnect()
    await adapter.connect()
    await adapter.onTextUpdate('123', 'After reconnect')
    const draftIdAfter = mockBot.api.sendMessageDraft.mock.calls[1][1]

    expect(draftIdAfter).not.toBe(draftIdBefore)
    expect(draftIdAfter).toBeGreaterThan(0)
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

  describe('attachments that do not arrive', () => {
    const media = {
      photo: { photo: [{ file_id: 'small' }, { file_id: 'large' }] },
      document: { document: { file_id: 'doc', file_name: 'report.pdf', mime_type: 'application/pdf', file_size: 1 } }
    }

    async function receive(kind: keyof typeof media, message: Record<string, unknown> = {}) {
      const adapter = createAdapter()
      await adapter.connect()
      const onMessage = vi.fn()
      adapter.on('message', onMessage)
      const handler = mockBot.on.mock.calls.find(([event]) => event === `message:${kind}`)![1]
      await handler({
        chat: { id: 123 },
        from: { id: 456, first_name: 'User' },
        message: { message_id: 7, ...media[kind], ...message }
      })
      return { adapter, onMessage }
    }

    function expectNotice(key: 'common.channel_attachment_dropped' | 'common.channel_message_dropped') {
      expect(mockBot.api.sendMessage).toHaveBeenCalledTimes(1)
      const [chatId, text, options] = mockBot.api.sendMessage.mock.calls[0]
      expect(chatId).toBe('123')
      expect(text.replaceAll('\\', '')).toBe(t(key))
      expect(options).toMatchObject({ reply_parameters: { message_id: 7 } })
    }

    it.each(['photo', 'document'] as const)('asks the sender to retry when a %s sent alone is lost', async (kind) => {
      // What Telegram answers for any file over the 20 MB Bot API download limit.
      mockBot.api.getFile.mockRejectedValue(new Error('400: Bad Request: file is too big'))

      const { onMessage } = await receive(kind)

      expect(onMessage).not.toHaveBeenCalled()
      expectNotice('common.channel_message_dropped')
    })

    it.each(['photo', 'document'] as const)('delivers the caption and reports the lost %s', async (kind) => {
      downloads.downloadImageAsBase64.mockResolvedValue(null)
      downloads.downloadFileAsBase64.mockResolvedValue(null)

      const { onMessage } = await receive(kind, { caption: 'Summarize this' })

      expect(onMessage).toHaveBeenCalledWith({
        chatId: '123',
        userId: '456',
        userName: 'User',
        text: 'Summarize this'
      })
      expectNotice('common.channel_attachment_dropped')
    })

    it('keeps the caption of a document over the size limit', async () => {
      const { onMessage } = await receive('document', {
        caption: 'Summarize this',
        document: { ...media.document.document, file_size: 101 * 1024 * 1024 }
      })

      expect(mockBot.api.getFile).not.toHaveBeenCalled()
      expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'Summarize this' }))
      expectNotice('common.channel_attachment_dropped')
    })

    it('still delivers the caption when the notice cannot be sent', async () => {
      mockBot.api.getFile.mockRejectedValue(new Error('offline'))
      mockBot.api.sendMessage.mockRejectedValue(new Error('offline'))

      const { onMessage } = await receive('photo', { caption: 'Summarize this' })

      expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'Summarize this' }))
      await vi.waitFor(() =>
        expect(loggerMocks.warn).toHaveBeenCalledWith('Failed to send Telegram attachment notice', expect.anything())
      )
    })

    it('sends no notice when the attachment arrives', async () => {
      const photo = await receive('photo')
      expect(photo.onMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: '', images: [{ data: 'YQ==', media_type: 'image/png' }] })
      )
      mockBot.on.mockClear()
      const document = await receive('document')
      expect(document.onMessage).toHaveBeenCalledWith(
        expect.objectContaining({ files: [expect.objectContaining({ media_type: 'application/pdf' })] })
      )
      expect(mockBot.api.sendMessage).not.toHaveBeenCalled()
    })
  })

  it('does not log Telegram bot stopped when initial setMyCommands fails', async () => {
    const logs: Array<{ level: string; message: string }> = []
    mockBot.api.setMyCommands.mockRejectedValueOnce(new Error('network unavailable'))
    const adapter = createAdapter({ bot_token: '123456:SECRET_TOKEN' })
    adapter.on('log', (entry: { level: string; message: string }) => logs.push(entry))

    await expect(adapter.connect()).rejects.toThrow('network unavailable')
    await adapter.disconnect()

    expect(mockBot.stop).not.toHaveBeenCalled()
    expect(loggerMocks.info.mock.calls.some(([msg]) => String(msg).includes('Telegram bot stopped'))).toBe(false)
    expect(logs.some((entry) => entry.message.includes('Telegram bot stopped'))).toBe(false)
  })

  it('logs underlying code, errno, syscall, and cause while redacting bot tokens on setMyCommands failure', async () => {
    const { HttpError } = await vi.importActual<{ HttpError: typeof GrammyHttpError }>('grammy')
    const socketErr = Object.assign(
      new Error('request to https://api.telegram.org/bot123456:SECRET_TOKEN/setMyCommands failed'),
      { code: 'ECONNRESET', errno: -54, syscall: 'read' }
    )
    const httpError = new HttpError("Network request for 'setMyCommands' failed!", socketErr)
    mockBot.api.setMyCommands.mockRejectedValueOnce(httpError)

    const logs: Array<{ level: string; message: string }> = []
    const adapter = createAdapter({ bot_token: '123456:SECRET_TOKEN' })
    adapter.on('log', (entry: { level: string; message: string }) => logs.push(entry))

    await expect(adapter.connect()).rejects.toBe(httpError)

    const serializedLoggerCalls = JSON.stringify(loggerMocks.error.mock.calls)
    const serializedUiLogs = JSON.stringify(logs)

    expect(serializedLoggerCalls).toContain('ECONNRESET')
    expect(serializedLoggerCalls).toContain('-54')
    expect(serializedLoggerCalls).toContain('read')
    expect(serializedLoggerCalls).toContain('/bot<redacted>')
    expect(serializedLoggerCalls).not.toContain('SECRET_TOKEN')
    expect(serializedUiLogs).toContain('ECONNRESET')
    expect(serializedUiLogs).toContain('/bot<redacted>')
    expect(serializedUiLogs).not.toContain('SECRET_TOKEN')
  })

  it('logs underlying cause and redacts bot tokens on polling and reconnect failures', async () => {
    vi.useFakeTimers()
    const { HttpError } = await vi.importActual<{ HttpError: typeof GrammyHttpError }>('grammy')
    const rootErr = Object.assign(
      new Error('connect ETIMEDOUT https://api.telegram.org/bot123456:SECRET_TOKEN/getUpdates'),
      {
        code: 'ETIMEDOUT',
        errno: -60,
        syscall: 'connect'
      }
    )
    const wrappedErr = new HttpError(
      "Network request for 'getUpdates' failed!",
      new TypeError('fetch failed', { cause: rootErr })
    )
    const reconnectErr = new HttpError("Network request for 'setMyCommands' failed!", rootErr)

    const logs: Array<{ level: string; message: string }> = []
    const adapter = createAdapter({ bot_token: '123456:SECRET_TOKEN' })
    adapter.on('log', (entry: { level: string; message: string }) => logs.push(entry))

    mockBot.start.mockReset().mockRejectedValueOnce(wrappedErr)
    mockBot.api.setMyCommands.mockResolvedValueOnce(undefined).mockRejectedValueOnce(reconnectErr)

    await connectWithRuntime(adapter)
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockBot.api.setMyCommands).toHaveBeenCalledTimes(2)
    mockBot.start.mockImplementationOnce(async (options) => options.onStart())
    await vi.advanceTimersByTimeAsync(2_000)
    expect(adapter.connected).toBe(true)

    const serializedLoggerCalls = JSON.stringify(loggerMocks.error.mock.calls)
    const serializedUiLogs = JSON.stringify(logs)

    expect(serializedLoggerCalls).toContain('ETIMEDOUT')
    expect(serializedLoggerCalls).toContain('-60')
    expect(serializedLoggerCalls).toContain('/bot<redacted>')
    expect(serializedLoggerCalls).not.toContain('SECRET_TOKEN')
    expect(serializedUiLogs).toContain('ETIMEDOUT')
    expect(serializedUiLogs).not.toContain('SECRET_TOKEN')
  })
})
