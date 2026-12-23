import { Readable } from 'node:stream'

import { type ApiCallFn, type ApiClientOptions, Bot, InputFile, type Transformer } from 'grammy'
import { convert as toMarkdownV2 } from 'telegram-markdown-v2'

import {
  downloadFileAsBase64,
  downloadImageAsBase64,
  type FileAttachment,
  type ImageAttachment,
  MAX_FILE_SIZE_BYTES
} from '@main/utils/downloadAsBase64'

import { ChannelAdapter, type ChannelAdapterConfig, type SendMessageOptions } from '../../ChannelAdapter'
import { formatChannelError, splitMessage } from '../../utils'

const TELEGRAM_MAX_LENGTH = 4096
const TELEGRAM_MAX_DRAFT_ID = 0x7fff_ffff
const TELEGRAM_LONG_POLL_TIMEOUT_SECONDS = 30
const TELEGRAM_GET_UPDATES_TIMEOUT_MS = 45_000
type GrammyAbortSignal = NonNullable<Parameters<ApiCallFn>[2]>
/**
 * Plain-text chunk budget under MarkdownV2. We split the *plain* text (so each
 * chunk has an index-aligned plain fallback) and then escape it; escaping only
 * grows length, so this headroom keeps the formatted chunk within the 4096 hard
 * limit for normal prose. A pathological all-special-char chunk could still
 * overflow — Telegram then rejects it and the catch sends the plain chunk, which
 * is always within budget.
 */
const TELEGRAM_MARKDOWN_CHUNK_BUDGET = 3200

function truncateDraftText(text: string): string {
  if (text.length <= TELEGRAM_MAX_LENGTH) return text
  let end = TELEGRAM_MAX_LENGTH - 1
  const lastCode = text.charCodeAt(end - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1
  return `${text.slice(0, end)}…`
}

const withGetUpdatesTimeout: Transformer = async (prev, method, payload, signal) => {
  if (method !== 'getUpdates') return prev(method, payload, signal)

  const controller = new AbortController()
  const abort = () => controller.abort((signal as unknown as { reason?: unknown } | undefined)?.reason)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  const timeout = setTimeout(() => controller.abort(), TELEGRAM_GET_UPDATES_TIMEOUT_MS)

  try {
    return await prev(method, payload, controller.signal as unknown as GrammyAbortSignal)
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
  }
}

/**
 * Route grammY requests through the main-process undici `globalThis.fetch` instead of
 * bundled `node-fetch@2` + `abort-controller@3`, which breaks under oxc name mangling.
 */
function createTelegramFetch(): NonNullable<ApiClientOptions['fetch']> {
  return (async (url: string | URL, init?: Record<string, unknown>) => {
    const incomingSignal = init?.signal as AbortSignal | undefined
    const nativeController = incomingSignal ? new globalThis.AbortController() : undefined
    const onAbort = () => nativeController?.abort(incomingSignal?.reason)
    if (incomingSignal) {
      if (incomingSignal.aborted) onAbort()
      else incomingSignal.addEventListener('abort', onAbort, { once: true })
    }

    const rawBody = init?.body
    const isStreamBody =
      rawBody instanceof Readable ||
      (typeof rawBody === 'object' && rawBody !== null && Symbol.asyncIterator in rawBody)
    const body = isStreamBody
      ? (Readable.toWeb(
          rawBody instanceof Readable ? rawBody : Readable.from(rawBody as AsyncIterable<Uint8Array>)
        ) as unknown as BodyInit)
      : (rawBody as BodyInit | undefined)

    // Build a clean WHATWG RequestInit because grammY spreads node-fetch agent/compress before baseFetchConfig.
    const fetchInit: RequestInit & { duplex?: 'half' } = {
      method: init?.method as string | undefined,
      headers: init?.headers as HeadersInit | undefined,
      body,
      signal: nativeController?.signal,
      ...(isStreamBody ? { duplex: 'half' } : {})
    }

    try {
      return await globalThis.fetch(url, fetchInit)
    } finally {
      incomingSignal?.removeEventListener('abort', onAbort)
    }
  }) as unknown as NonNullable<ApiClientOptions['fetch']>
}

class TelegramAdapter extends ChannelAdapter {
  private bot: Bot | null = null
  private pollingBot: Bot | null = null
  private pollingPromise: Promise<void> | null = null
  private readonly botToken: string
  private readonly allowedChatIds: string[]
  private readonly activeDraftIds = new Map<string, number>()
  private nextDraftId = 1

  // Long-polling reconnect with backoff. grammY rethrows fatal polling errors (401/409) out of
  // `bot.start()`; without this a recoverable 409/Conflict left the bot permanently down.
  // Mirrors the WebSocket adapters (Slack/Discord/QQ).
  private shouldStop = false
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private stabilityTimer: ReturnType<typeof setTimeout> | null = null
  private resumePromise: Promise<void> | null = null
  private pollingGeneration = 0
  private readonly reconnectDelays = [1000, 2000, 5000, 10000, 30000, 60000]
  private readonly maxReconnectAttempts = 50
  // Long polling has no "ready" event (a fatal 409 surfaces *after* `markConnected`), so
  // resetting the backoff budget on connect would let a persistent failure loop forever and
  // never hit the cap. Instead reset only after the bot has polled cleanly for this window —
  // so transient failures spread over the adapter's lifetime don't monotonically exhaust it.
  private readonly stabilityResetMs = 60_000

  constructor(config: ChannelAdapterConfig<'telegram'>) {
    super(config)
    const { bot_token, allowed_chat_ids } = config.channelConfig
    this.botToken = bot_token
    this.allowedChatIds = allowed_chat_ids ?? []
    this.notifyChatIds = [...this.allowedChatIds]
  }

  protected override async checkReady(): Promise<boolean> {
    return !!this.botToken
  }

  protected override async performConnect(_signal: AbortSignal): Promise<void> {
    if (!this.botToken) {
      throw new Error('Telegram bot token is required')
    }
    this.shouldStop = false
    this.reconnectAttempts = 0
    await this.startBot()
  }

  private async startBot(existingBot?: Bot): Promise<void> {
    if (existingBot) {
      this.bot = existingBot
      this.startPolling(existingBot)
      return
    }

    const bot = new Bot(this.botToken, {
      client: {
        fetch: createTelegramFetch()
      }
    })
    bot.api.config.use(withGetUpdatesTimeout)

    // Auth middleware — must be first
    bot.use(async (ctx, next) => {
      const chatId = ctx.chat?.id?.toString()
      if (this.allowedChatIds.length > 0 && (!chatId || !this.allowedChatIds.includes(chatId))) {
        this.log.debug('Dropping message from unauthorized chat', { chatId })
        return
      }
      await next()
    })

    // Command handlers
    bot.command('new', (ctx) => {
      this.emit('command', {
        chatId: ctx.chat.id.toString(),
        userId: ctx.from?.id?.toString() ?? '',
        userName: ctx.from?.first_name ?? '',
        command: 'new'
      })
    })

    bot.command('compact', (ctx) => {
      this.emit('command', {
        chatId: ctx.chat.id.toString(),
        userId: ctx.from?.id?.toString() ?? '',
        userName: ctx.from?.first_name ?? '',
        command: 'compact'
      })
    })

    bot.command('help', (ctx) => {
      this.emit('command', {
        chatId: ctx.chat.id.toString(),
        userId: ctx.from?.id?.toString() ?? '',
        userName: ctx.from?.first_name ?? '',
        command: 'help'
      })
    })

    bot.command('whoami', (ctx) => {
      this.emit('command', {
        chatId: ctx.chat.id.toString(),
        userId: ctx.from?.id?.toString() ?? '',
        userName: ctx.from?.first_name ?? '',
        command: 'whoami'
      })
    })

    // Text message handler
    bot.on('message:text', (ctx) => {
      this.emit('message', {
        chatId: ctx.chat.id.toString(),
        userId: ctx.from?.id?.toString() ?? '',
        userName: ctx.from?.first_name ?? '',
        text: ctx.message.text
      })
    })

    // Photo message handler — download the largest resolution and emit with caption
    bot.on('message:photo', async (ctx) => {
      const photos = ctx.message.photo
      if (!photos || photos.length === 0) return

      // Last element is the highest resolution
      const largest = photos[photos.length - 1]
      const images = await this.downloadTelegramFile(largest.file_id)
      const text = ctx.message.caption?.trim() ?? ''

      if (!text && images.length === 0) return

      this.emit('message', {
        chatId: ctx.chat.id.toString(),
        userId: ctx.from?.id?.toString() ?? '',
        userName: ctx.from?.first_name ?? '',
        text,
        ...(images.length > 0 ? { images } : {})
      })
    })

    // Document/file handler — download and emit as file attachment
    bot.on('message:document', async (ctx) => {
      const doc = ctx.message.document
      if (!doc) return

      // Skip files that are too large
      if (doc.file_size && doc.file_size > MAX_FILE_SIZE_BYTES) {
        this.log.warn('Document too large, skipping', { filename: doc.file_name, size: doc.file_size })
        return
      }

      const files = await this.downloadTelegramDocument(doc.file_id, doc.file_name ?? 'document', doc.mime_type)
      const text = ctx.message.caption?.trim() ?? ''

      if (!text && files.length === 0) return

      this.emit('message', {
        chatId: ctx.chat.id.toString(),
        userId: ctx.from?.id?.toString() ?? '',
        userName: ctx.from?.first_name ?? '',
        text,
        ...(files.length > 0 ? { files } : {})
      })
    })

    // Register bot commands with Telegram before marking the bot active so teardown
    // does not emit "Telegram bot stopped" when initial setup fails.
    try {
      await bot.api.setMyCommands([
        { command: 'new', description: 'Start a new conversation' },
        { command: 'compact', description: 'Compact conversation history' },
        { command: 'help', description: 'Show help information' },
        { command: 'whoami', description: 'Show the current chat ID' }
      ])
    } catch (err) {
      this.log.error('Telegram setMyCommands failed', { ...formatChannelError(err) })
      throw err
    }

    if (this.shouldStop) return
    this.bot = bot

    // Error handler — err is a BotError wrapping the original cause in err.error
    bot.catch((err) => {
      this.log.error('Bot error', { ...formatChannelError(err) })
    })

    this.startPolling(bot)
  }

  private startPolling(bot: Bot): void {
    const generation = ++this.pollingGeneration
    this.pollingBot = bot
    this.pollingPromise = bot
      .start({
        timeout: TELEGRAM_LONG_POLL_TIMEOUT_SECONDS,
        onStart: () => {
          if (this.shouldStop || this.bot !== bot || this.pollingBot !== bot || this.pollingGeneration !== generation)
            return
          this.markConnected()
          this.log.info('Telegram bot polling started')
          this.startStabilityTimer(bot, generation)
        }
      })
      .catch((err) => {
        if (this.shouldStop || this.bot !== bot || this.pollingBot !== bot || this.pollingGeneration !== generation)
          return
        this.pollingBot = null
        const details = formatChannelError(err)
        this.clearStabilityTimer()
        this.markDisconnected(details.error)
        this.log.error('Polling stopped', { ...details })
        this.scheduleReconnect()
      })
  }

  private startStabilityTimer(bot: Bot, generation: number): void {
    this.clearStabilityTimer()
    this.stabilityTimer = setTimeout(() => {
      this.stabilityTimer = null
      if (!this.shouldStop && this.bot === bot && this.pollingBot === bot && this.pollingGeneration === generation)
        this.reconnectAttempts = 0
    }, this.stabilityResetMs)
  }

  override handleSystemResume(): void {
    if (this.shouldStop || !this.pollingBot || this.resumePromise) return

    const bot = this.pollingBot
    const resume = this.restartPollingAfterResume(bot)
    this.resumePromise = resume
    void resume.finally(() => {
      if (this.resumePromise === resume) this.resumePromise = null
    })
  }

  private async restartPollingAfterResume(bot: Bot): Promise<void> {
    const polling = this.pollingPromise
    this.pollingGeneration++
    this.pollingBot = null
    this.clearReconnectTimer()
    this.clearStabilityTimer()
    this.markDisconnected('System resumed; restarting Telegram polling')
    try {
      await bot.stop()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log.warn(`Failed to stop stale Telegram poll after system resume: ${msg}`)
    }
    // grammY stop() does not wait for middleware or the old polling loop to finish.
    await polling
    if (this.shouldStop || this.bot !== bot) return
    await this.startBot(bot)
  }

  private clearStabilityTimer(): void {
    if (this.stabilityTimer) {
      clearTimeout(this.stabilityTimer)
      this.stabilityTimer = null
    }
  }

  private scheduleReconnect(): void {
    if (this.shouldStop || this.reconnectTimer) return

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.log.error('Telegram max reconnect attempts reached, giving up')
      return
    }

    const delay = this.reconnectDelays[Math.min(this.reconnectAttempts, this.reconnectDelays.length - 1)]
    this.reconnectAttempts++
    this.log.info(`Telegram reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`)

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.shouldStop) return
      this.startBot().catch((err) => {
        const details = formatChannelError(err)
        this.markDisconnected(details.error)
        this.log.error('Telegram reconnect failed', { ...details })
        this.scheduleReconnect()
      })
    }, delay)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  protected override async performDisconnect(): Promise<void> {
    this.shouldStop = true
    this.pollingGeneration++
    this.pollingBot = null
    this.clearReconnectTimer()
    this.clearStabilityTimer()
    this.activeDraftIds.clear()
    if (this.bot) {
      await this.bot.stop()
      this.bot = null
      this.log.info('Telegram bot stopped')
    }
  }

  private async downloadTelegramFile(fileId: string): Promise<ImageAttachment[]> {
    if (!this.bot) return []
    try {
      const file = await this.bot.api.getFile(fileId)
      if (!file.file_path) return []
      const url = `https://api.telegram.org/file/bot${this.botToken}/${file.file_path}`
      const attachment = await downloadImageAsBase64(url)
      return attachment ? [attachment] : []
    } catch (error) {
      this.log.warn('Failed to download Telegram file', {
        fileId,
        ...formatChannelError(error)
      })
      return []
    }
  }

  private async downloadTelegramDocument(
    fileId: string,
    filename: string,
    mimeType?: string
  ): Promise<FileAttachment[]> {
    if (!this.bot) return []
    try {
      const file = await this.bot.api.getFile(fileId)
      if (!file.file_path) return []
      const url = `https://api.telegram.org/file/bot${this.botToken}/${file.file_path}`
      const attachment = await downloadFileAsBase64(url, filename)
      if (!attachment) return []
      // Override media_type with Telegram's reported mime_type if available
      if (mimeType) attachment.media_type = mimeType
      return [attachment]
    } catch (error) {
      this.log.warn('Failed to download Telegram document', {
        fileId,
        filename,
        ...formatChannelError(error)
      })
      return []
    }
  }

  async sendMessage(chatId: string, text: string, opts?: SendMessageOptions): Promise<void> {
    if (!this.bot) {
      throw new Error('Bot is not connected')
    }

    const parseMode = opts?.parseMode ?? 'MarkdownV2'
    const isMarkdown = parseMode === 'MarkdownV2'
    // Split the PLAIN text first and escape each chunk, so the MarkdownV2 send and
    // its plain-text fallback share one chunk boundary. (Splitting the *formatted*
    // text and then re-splitting the *raw* text by the same index misaligns — escaping
    // changes lengths/boundaries — dropping, duplicating, or passing `undefined` chunks.)
    const plainChunks = splitMessage(text, isMarkdown ? TELEGRAM_MARKDOWN_CHUNK_BUDGET : TELEGRAM_MAX_LENGTH)

    for (let i = 0; i < plainChunks.length; i++) {
      const plain = plainChunks[i]
      const formatted = isMarkdown ? toMarkdownV2(plain).trimEnd() : plain
      // Telegram message ids are numeric; a string replyToMessageId (QQ's msg_id) isn't ours.
      const replyParams =
        typeof opts?.replyToMessageId === 'number' && i === 0
          ? { reply_parameters: { message_id: opts.replyToMessageId } }
          : {}

      try {
        await this.bot.api.sendMessage(chatId, formatted, {
          parse_mode: parseMode,
          ...replyParams
        })
      } catch (error) {
        // Fallback to plain text if MarkdownV2 parsing fails — same chunk content.
        if (isMarkdown) {
          this.log.warn('MarkdownV2 send failed, falling back to plain text', {
            chatId,
            error: error instanceof Error ? error.message : String(error)
          })
          await this.bot.api.sendMessage(chatId, plain, replyParams)
        } else {
          throw error
        }
      }

      // Small delay between chunks to avoid rate limiting
      if (i < plainChunks.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
  }

  override async sendFile(chatId: string, file: FileAttachment): Promise<void> {
    if (!this.bot) {
      throw new Error('Bot is not connected')
    }
    const buffer = Buffer.from(file.data, 'base64')
    await this.bot.api.sendDocument(chatId, new InputFile(buffer, file.filename))
    this.log.info('Sent file', { chatId, filename: file.filename, size: file.size })
  }

  private getOrCreateDraftId(chatId: string): number {
    const existing = this.activeDraftIds.get(chatId)
    if (existing !== undefined) return existing
    const draftId = this.nextDraftId
    this.nextDraftId = draftId >= TELEGRAM_MAX_DRAFT_ID ? 1 : draftId + 1
    this.activeDraftIds.set(chatId, draftId)
    return draftId
  }

  override async onTextUpdate(chatId: string, fullText: string): Promise<void> {
    if (!this.bot) return
    // Telegram's sendMessageDraft only supports private chats (positive integer chat_id),
    // requires a non-zero draft_id reused across updates of the same stream, and caps text at 4096 chars.
    const numericChatId = Number(chatId)
    if (!Number.isSafeInteger(numericChatId) || numericChatId <= 0) return
    if (fullText.trim().length === 0) return
    const draftId = this.getOrCreateDraftId(chatId)
    await this.bot.api.sendMessageDraft(numericChatId, draftId, truncateDraftText(fullText))
  }

  override async onStreamComplete(chatId: string): Promise<boolean> {
    this.activeDraftIds.delete(chatId)
    return false
  }

  override async onStreamError(chatId: string): Promise<boolean> {
    this.activeDraftIds.delete(chatId)
    return false
  }

  async sendTypingIndicator(chatId: string): Promise<void> {
    if (!this.bot) {
      throw new Error('Bot is not connected')
    }

    await this.bot.api.sendChatAction(chatId, 'typing')
  }
}

export function createTelegramAdapter(config: ChannelAdapterConfig<'telegram'>) {
  return new TelegramAdapter({
    ...config
  })
}
