import * as Lark from '@larksuiteoapi/node-sdk'
import { fileTypeFromBuffer } from 'file-type'

import { t } from '@main/i18n'
import { type FileAttachment, type ImageAttachment, MAX_FILE_SIZE_BYTES } from '@main/utils/downloadAsBase64'
import type { FeishuDomain } from '@shared/data/types/channel'
import type { ChannelQrFailureReason, ChannelQrStatus } from '@shared/ipc/schemas/channel'

import {
  ChannelAdapter,
  type ChannelAdapterConfig,
  type ChannelQrLoginEvent,
  type SendMessageOptions
} from '../../ChannelAdapter'
import { isSlashCommand } from '../../constants'
import { FILE_EXTENSION_MIME_MAP, qrFailureReason, splitMarkdownMessage } from '../../utils'
import { registrationBegin, registrationPoll } from './FeishuAppRegistration'
import { createFeishuHttpInstance } from './FeishuHttpInstance'

const FEISHU_MAX_LENGTH = 4000
const FEISHU_PING_TIMEOUT_SECONDS = 10
const REACTION_THINKING = 'Typing'
const REACTION_DONE = 'OK'
const REACTION_ERROR = 'CRY'

type ChatReaction = {
  messageId: string
  reactionId: string
  emoji: string
}

function resolveDomain(domain: FeishuDomain): Lark.Domain {
  return domain === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu
}

function replyOptions(opts?: SendMessageOptions) {
  const replyTo = typeof opts?.replyToMessageId === 'string' ? opts.replyToMessageId : undefined
  return replyTo ? { replyTo, ...(opts?.replyInThread && { replyInThread: true }) } : undefined
}

class FeishuStreamSession {
  private currentText = ''
  private disposed = false
  private resolveController!: (controller: Lark.MarkdownStreamController) => void
  private resolveCompletion!: () => void
  private readonly controllerReady: Promise<Lark.MarkdownStreamController>
  private readonly completion: Promise<void>
  private readonly stream: Promise<Lark.SendResult>

  constructor(channel: Lark.LarkChannel, chatId: string, opts?: SendMessageOptions) {
    this.controllerReady = new Promise((resolve) => {
      this.resolveController = resolve
    })
    this.completion = new Promise((resolve) => {
      this.resolveCompletion = resolve
    })
    this.stream = channel.stream(
      chatId,
      {
        markdown: async (controller) => {
          this.resolveController(controller)
          await this.completion
        }
      },
      replyOptions(opts)
    )
    void this.stream.catch(() => undefined)
  }

  async update(text: string): Promise<void> {
    if (this.disposed) return
    const controller = await Promise.race([
      this.controllerReady,
      this.stream.then(() => {
        throw new Error('Feishu stream completed before its controller became ready')
      })
    ])
    if (this.disposed) return
    this.currentText = text
    await controller.setContent(text)
  }

  async complete(text: string): Promise<void> {
    try {
      await this.update(text)
    } finally {
      this.resolveCompletion()
    }
    await this.stream
  }

  async error(message: string): Promise<void> {
    const displayText = this.currentText ? `${this.currentText}\n\n---\n**Error**: ${message}` : `**Error**: ${message}`
    try {
      await this.update(displayText)
    } catch {
      // The original agent error is already being reported; this best-effort card update must not replace it.
    } finally {
      this.resolveCompletion()
    }
    await this.stream.catch(() => undefined)
  }

  dispose(): void {
    this.disposed = true
    this.resolveCompletion()
  }
}

class FeishuAdapter extends ChannelAdapter {
  private channel: Lark.LarkChannel | null = null
  private readonly channelSubscriptions = new Map<Lark.LarkChannel, () => void>()
  private readonly channelDisconnects = new Map<Lark.LarkChannel, Promise<void>>()
  private appId: string
  private appSecret: string
  private readonly encryptKey: string
  private readonly verificationToken: string
  private readonly allowedChatIds: string[]
  private readonly domain: FeishuDomain
  private readonly mentionOnly: boolean
  private readonly streams = new Map<string, FeishuStreamSession>()
  private readonly chatReactions = new Map<string, ChatReaction>()
  private readonly lastDropNotificationAt = new Map<string, number>()
  private static readonly DROP_NOTIFICATION_COOLDOWN_MS = 5 * 60 * 1000
  // Initial-connect retry (offline-at-startup). Mirrors TelegramAdapter's backoff convention
  // (Slack/Discord/QQ use the same shape). Unlike Telegram, Feishu's handshake *rejects* on
  // failure before markConnected, so resetting the budget on a successful connect is safe:
  // a persistent failure never reaches the reset and drains to the cap.
  private shouldStop = false
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAbort: AbortController | null = null
  private activeConnectAbort: AbortController | null = null
  private isConnecting = false
  // Bumped on disconnect/abort/new attempt so unsettled handshakes cannot hijack a newer session.
  private connectAttemptId = 0
  private channelAttemptId = 0
  private readonly reconnectDelays = [1000, 2000, 5000, 10000, 30000, 60000]
  private readonly maxReconnectAttempts = 50

  constructor(config: ChannelAdapterConfig<'feishu'>) {
    super(config)
    const { app_id, app_secret, encrypt_key, verification_token, allowed_chat_ids, domain, mention_only } =
      config.channelConfig
    this.appId = app_id
    this.appSecret = app_secret
    this.encryptKey = encrypt_key
    this.verificationToken = verification_token
    this.allowedChatIds = allowed_chat_ids ?? []
    this.domain = domain
    this.mentionOnly = mention_only ?? true
    this.notifyChatIds = [...this.allowedChatIds]
  }

  protected override async checkReady(): Promise<boolean> {
    return !!(this.appId && this.appSecret)
  }

  protected override async performConnect(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    this.shouldStop = false
    this.connectAttemptId++
    this.isConnecting = false
    this.reconnectAttempts = 0
    this.clearReconnectTimer()
    this.abortReconnect()
    this.activeConnectAbort?.abort()
    this.activeConnectAbort = null

    if (!this.appId || !this.appSecret) {
      this.startRegistrationInBackground(signal)
      return
    }

    await this.startChannel(signal)
  }

  override abortConnect(): void {
    super.abortConnect()
    this.connectAttemptId++
    this.isConnecting = false
    this.clearReconnectTimer()
    this.abortReconnect()
    this.activeConnectAbort?.abort()
    this.activeConnectAbort = null
    if (this.channel) {
      const channel = this.channel
      this.channel = null
      void this.disconnectChannel(channel)
    }
  }

  private async startChannel(signal: AbortSignal): Promise<void> {
    if (this.isConnecting || this.shouldStop || signal.aborted) return
    this.isConnecting = true
    const attemptId = ++this.connectAttemptId
    let createdChannel: Lark.LarkChannel | undefined
    let attemptAbort: AbortController | undefined
    let detachSignalListener: (() => void) | undefined

    try {
      if (this.channel) {
        const previousChannel = this.channel
        this.channel = null
        await this.disconnectChannel(previousChannel)
      }
      if (this.channelDisconnects.size > 0) {
        await Promise.all([...this.channelDisconnects.values()])
      }
      if (signal.aborted || this.shouldStop || this.connectAttemptId !== attemptId) return

      attemptAbort = new AbortController()
      this.activeConnectAbort = attemptAbort
      const onSignalAbort = () => attemptAbort?.abort()
      if (signal.aborted) {
        attemptAbort.abort()
      } else {
        signal.addEventListener('abort', onSignalAbort, { once: true })
      }
      detachSignalListener = () => signal.removeEventListener('abort', onSignalAbort)

      const sdkLogger: Lark.Logger = {
        error: (...args) => this.log.error('Feishu SDK error', { detail: args.map(String).join(' ') }),
        warn: (...args) => this.log.warn('Feishu SDK warning', { detail: args.map(String).join(' ') }),
        info: (...args) => this.log.info('Feishu SDK', { detail: args.map(String).join(' ') }),
        debug: (...args) => this.log.debug('Feishu SDK', { detail: args.map(String).join(' ') }),
        trace: (...args) => this.log.debug('Feishu SDK trace', { detail: args.map(String).join(' ') })
      }

      const channel = Lark.createLarkChannel({
        appId: this.appId,
        appSecret: this.appSecret,
        transport: 'websocket',
        ...((this.encryptKey || this.verificationToken) && {
          webhook: {
            ...(this.encryptKey && { encryptKey: this.encryptKey }),
            ...(this.verificationToken && { verificationToken: this.verificationToken })
          }
        }),
        domain: resolveDomain(this.domain),
        source: 'cherry-studio',
        logger: sdkLogger,
        loggerLevel: Lark.LoggerLevel.info,
        httpInstance: createFeishuHttpInstance({ signal: attemptAbort.signal }),
        policy: {
          dmMode: 'open',
          requireMention: this.mentionOnly,
          respondToMentionAll: false
        },
        safety: { batch: { text: { delayMs: 0 } } },
        outbound: { textChunkLimit: FEISHU_MAX_LENGTH },
        wsConfig: { pingTimeout: FEISHU_PING_TIMEOUT_SECONDS }
      })
      createdChannel = channel
      this.channel = channel
      this.channelAttemptId = attemptId

      let active = true
      const currentAttemptAbort = attemptAbort
      const isCurrent = () =>
        active &&
        this.channel === channel &&
        this.channelAttemptId === attemptId &&
        !currentAttemptAbort.signal.aborted &&
        !signal.aborted &&
        !this.shouldStop
      const unsubscribe = channel.on({
        message: (message) => {
          if (!isCurrent()) return
          // The SDK waits for this handler before delivering the next message in the same chat.
          return this.handleMessage(message, isCurrent).catch((error) => {
            this.log.error('Failed to handle Feishu message', {
              chatId: message.chatId,
              messageId: message.messageId,
              error: error instanceof Error ? error.message : String(error)
            })
          })
        },
        reconnecting: () => {
          if (!isCurrent()) return
          this.log.warn('Feishu WebSocket reconnecting')
        },
        reconnected: () => {
          if (!isCurrent()) return
          this.markConnected()
          this.log.info('Feishu WebSocket reconnected')
        },
        reject: (event) => {
          if (!isCurrent()) return
          this.log.warn('Feishu message rejected', { chatId: event.chatId, reason: event.reason })
          if (event.reason === 'no_mention' || event.reason === 'mention_all_blocked') return
          this.notifyDrop(event.chatId)
        },
        error: (error) => {
          if (!isCurrent()) return
          this.log.error('Feishu channel error', { error: error.message, code: error.code })
        }
      })

      this.channelSubscriptions.set(channel, () => {
        active = false
        detachSignalListener?.()
        unsubscribe()
      })

      let aborted = false
      try {
        aborted = await this.awaitChannelConnect(channel, attemptAbort.signal)
      } catch (error) {
        const wasCurrent = this.channel === channel && this.channelAttemptId === attemptId
        if (wasCurrent) {
          this.channel = null
          await this.disconnectChannel(channel)
        } else if (this.channel !== channel) {
          await this.channelDisconnects.get(channel)
        }
        if (
          attemptAbort.signal.aborted ||
          signal.aborted ||
          this.shouldStop ||
          this.connectAttemptId !== attemptId ||
          !wasCurrent ||
          this.channel
        ) {
          return
        }
        const message = `Feishu WebSocket connection failed: ${error instanceof Error ? error.message : String(error)}`
        this.log.error(message)
        this.markDisconnected(message)
        this.scheduleReconnect()
        return
      }

      if (
        aborted ||
        attemptAbort.signal.aborted ||
        signal.aborted ||
        this.shouldStop ||
        this.connectAttemptId !== attemptId ||
        this.channel !== channel ||
        this.channelAttemptId !== attemptId
      ) {
        if (this.channel === channel && this.channelAttemptId !== attemptId) return
        if (this.channel === channel) {
          this.channel = null
          await this.disconnectChannel(channel)
        } else {
          await this.channelDisconnects.get(channel)
        }
        return
      }

      this.reconnectAttempts = 0
      this.markConnected()
      this.log.info('Feishu bot connected (WebSocket)')
    } catch (error) {
      if (attemptAbort?.signal.aborted || signal.aborted || this.shouldStop || this.connectAttemptId !== attemptId) {
        return
      }
      const message = `Feishu WebSocket connection failed: ${error instanceof Error ? error.message : String(error)}`
      this.log.error(message)
      this.markDisconnected(message)
      this.scheduleReconnect()
    } finally {
      if (attemptAbort && this.activeConnectAbort === attemptAbort) {
        this.activeConnectAbort = null
      }
      if (!createdChannel || !this.channelSubscriptions.has(createdChannel)) {
        detachSignalListener?.()
      }
      if (this.connectAttemptId === attemptId) {
        this.isConnecting = false
        // Keep the retry signal live so disconnect can cancel downloads while the SDK drains its queue.
        if (!this.channel && this.reconnectAbort?.signal === signal) {
          this.reconnectAbort = null
        }
      }
    }
  }

  private async awaitChannelConnect(channel: Lark.LarkChannel, signal: AbortSignal): Promise<boolean> {
    const connectPromise = channel.connect()
    // Observe late SDK settlement so an aborted handshake cannot surface an unhandled rejection.
    void connectPromise.catch(() => undefined)
    if (signal.aborted) return true

    let onAbort: (() => void) | undefined
    return await Promise.race([
      connectPromise.then(() => false),
      new Promise<boolean>((resolve) => {
        onAbort = () => resolve(true)
        signal.addEventListener('abort', onAbort, { once: true })
      })
    ]).finally(() => {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    })
  }

  private scheduleReconnect(): void {
    if (this.shouldStop || this.reconnectTimer) return

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.log.error('Feishu max reconnect attempts reached, giving up')
      return
    }

    const delay = this.reconnectDelays[Math.min(this.reconnectAttempts, this.reconnectDelays.length - 1)]
    this.reconnectAttempts++
    this.log.info(`Feishu reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`)

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.shouldStop || this.isConnecting) return
      const controller = new AbortController()
      this.reconnectAbort = controller
      void this.startChannel(controller.signal).catch((error) => {
        if (controller.signal.aborted || this.shouldStop) return
        const msg = error instanceof Error ? error.message : String(error)
        this.markDisconnected(msg)
        this.log.error(`Feishu reconnect failed: ${msg}`)
        this.scheduleReconnect()
      })
    }, delay)
    this.reconnectTimer.unref?.()
  }

  private abortReconnect(): void {
    this.reconnectAbort?.abort()
    this.reconnectAbort = null
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private startRegistrationInBackground(signal: AbortSignal): void {
    if (signal.aborted || this.shouldStop) return
    const attemptId = ++this.connectAttemptId
    this.log.info('Starting Feishu app registration flow (background)', { domain: this.domain })
    this.emitQrLogin('', 'pending')

    registrationBegin(this.domain, signal)
      .then(({ deviceCode, verificationUri, interval, expiresIn }) => {
        if (signal.aborted || this.shouldStop || this.connectAttemptId !== attemptId) return
        this.emit('qr', verificationUri)
        this.emitQrLogin(verificationUri, 'pending')
        return registrationPoll(this.domain, deviceCode, { interval, expiresIn, signal })
      })
      .then((result) => {
        if (!result || signal.aborted || this.shouldStop || this.connectAttemptId !== attemptId) return
        this.appId = result.appId
        this.appSecret = result.appSecret
        this.emit('credentials', { appId: result.appId, appSecret: result.appSecret })
        this.emitQrLogin('', 'confirmed', result.appId, result.appSecret)
        this.log.info('Feishu app registration completed')
      })
      .catch((error) => {
        if (signal.aborted || this.shouldStop || this.connectAttemptId !== attemptId) return
        const errorMessage = error instanceof Error ? error.message : String(error)
        if (/expired|timed out/i.test(errorMessage)) this.emitQrLogin('', 'expired')
        else this.emitQrLogin('', 'error', undefined, undefined, qrFailureReason(error))
        this.log.warn(`Registration failed: ${errorMessage}`)
      })
  }

  private emitQrLogin(
    url: string,
    status: ChannelQrStatus,
    appId?: string,
    appSecret?: string,
    reason?: ChannelQrFailureReason
  ): void {
    this.emit('qrLogin', {
      type: 'feishu',
      data: { channelId: this.channelId, url, status, appId, appSecret, ...(reason ? { reason } : {}) }
    } satisfies ChannelQrLoginEvent)
  }

  protected override async performDisconnect(): Promise<void> {
    this.shouldStop = true
    this.connectAttemptId++
    this.isConnecting = false
    this.reconnectAttempts = 0
    this.clearReconnectTimer()
    this.abortReconnect()
    this.activeConnectAbort?.abort()
    this.activeConnectAbort = null

    for (const stream of this.streams.values()) stream.dispose()
    this.streams.clear()
    this.chatReactions.clear()

    const channel = this.channel
    this.channel = null
    if (channel) {
      await this.disconnectChannel(channel)
    }
    if (this.channelDisconnects.size > 0) {
      await Promise.all([...this.channelDisconnects.values()])
    }
    this.emitQrLogin('', 'disconnected')
    this.log.info('Feishu bot stopped')
  }

  async sendMessage(chatId: string, text: string, opts?: SendMessageOptions): Promise<void> {
    if (opts?.replyToMessageId) {
      await this.transitionChatReaction(chatId, REACTION_DONE, [REACTION_THINKING], opts)
      this.chatReactions.delete(this.responseKey(chatId, opts))
    }
    const options = replyOptions(opts)
    const messages = opts?.replyInThread && options ? splitMarkdownMessage(text, FEISHU_MAX_LENGTH) : [text]
    for (const message of messages) {
      await this.getChannel().send(chatId, { markdown: message }, options)
    }
  }

  override async sendFile(chatId: string, file: FileAttachment): Promise<void> {
    const source = Buffer.from(file.data, 'base64')
    if (file.media_type.startsWith('image/')) {
      await this.getChannel().send(chatId, { image: { source } })
    } else {
      await this.getChannel().send(chatId, { file: { source, fileName: file.filename } })
    }
    this.log.info('Sent file', { chatId, filename: file.filename, size: file.size, mediaType: file.media_type })
  }

  async sendTypingIndicator(chatId: string, opts?: SendMessageOptions): Promise<void> {
    if (!opts?.replyToMessageId) return
    await this.setChatReaction(chatId, REACTION_THINKING, opts)
  }

  private responseKey(chatId: string, opts?: SendMessageOptions): string {
    return typeof opts?.replyToMessageId === 'string' ? `${chatId}:${opts.replyToMessageId}` : chatId
  }

  private async setChatReaction(chatId: string, emoji: string, opts?: SendMessageOptions): Promise<void> {
    const messageId = typeof opts?.replyToMessageId === 'string' ? opts.replyToMessageId : undefined
    if (!messageId || !this.channel) return

    const reactionKey = this.responseKey(chatId, opts)
    const existing = this.chatReactions.get(reactionKey)
    if (existing?.messageId === messageId && existing.emoji === emoji) return
    if (existing) await this.clearChatReaction(reactionKey)

    try {
      const reactionId = await this.channel.addReaction(messageId, emoji)
      this.chatReactions.set(reactionKey, { messageId, reactionId, emoji })
    } catch (error) {
      this.log.debug('Failed to add status reaction', {
        chatId,
        messageId,
        emoji,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private async transitionChatReaction(
    chatId: string,
    emoji: string,
    from: string[],
    opts?: SendMessageOptions
  ): Promise<void> {
    const existing = this.chatReactions.get(this.responseKey(chatId, opts))
    if (existing && from.includes(existing.emoji)) await this.setChatReaction(chatId, emoji, opts)
  }

  private async clearChatReaction(reactionKey: string): Promise<void> {
    const reaction = this.chatReactions.get(reactionKey)
    if (!reaction) return
    this.chatReactions.delete(reactionKey)
    if (!this.channel) return

    try {
      await this.channel.removeReaction(reaction.messageId, reaction.reactionId)
    } catch (error) {
      this.log.debug('Failed to remove status reaction', {
        reactionKey,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  override async onTextUpdate(chatId: string, fullText: string, opts?: SendMessageOptions): Promise<void> {
    const streamKey = this.responseKey(chatId, opts)
    let stream = this.streams.get(streamKey)
    if (!stream) {
      stream = new FeishuStreamSession(this.getChannel(), chatId, opts)
      this.streams.set(streamKey, stream)
    }
    await stream.update(fullText)
  }

  override async onStreamComplete(chatId: string, finalText: string, opts?: SendMessageOptions): Promise<boolean> {
    const streamKey = this.responseKey(chatId, opts)
    if (opts?.replyToMessageId) {
      await this.transitionChatReaction(chatId, REACTION_DONE, [REACTION_THINKING], opts)
      this.chatReactions.delete(streamKey)
    }
    const stream = this.streams.get(streamKey)
    if (!stream) return false
    try {
      await stream.complete(finalText)
      return true
    } catch (error) {
      this.log.warn('Failed to finalize Feishu stream, falling back to a message', {
        chatId,
        error: error instanceof Error ? error.message : String(error)
      })
      return false
    } finally {
      this.streams.delete(streamKey)
    }
  }

  override async onStreamError(chatId: string, error: string, opts?: SendMessageOptions): Promise<boolean> {
    const streamKey = this.responseKey(chatId, opts)
    if (opts?.replyToMessageId) {
      await this.transitionChatReaction(chatId, REACTION_ERROR, [REACTION_THINKING, REACTION_DONE], opts)
      this.chatReactions.delete(streamKey)
    }
    const stream = this.streams.get(streamKey)
    if (stream) {
      try {
        await stream.error(error)
      } finally {
        this.streams.delete(streamKey)
      }
      return true
    }
    await this.getChannel().send(chatId, { markdown: `**Error**: ${error}` }, replyOptions(opts))
    return true
  }

  private async handleMessage(message: Lark.NormalizedMessage, isCurrent: () => boolean): Promise<void> {
    if (!isCurrent()) return
    if (this.allowedChatIds.length > 0 && !this.allowedChatIds.includes(message.chatId)) {
      this.log.warn('Dropping message from unauthorized chat', { chatId: message.chatId })
      this.notifyDrop(message.chatId)
      return
    }

    const text = message.content.trim()
    const conversationId = message.threadId
    const conversation = conversationId ? { conversationId: `thread:${conversationId}`, replyInThread: true } : {}
    if (isSlashCommand(text)) {
      const parts = text.split(/\s+/)
      this.emit('command', {
        chatId: message.chatId,
        ...conversation,
        userId: message.senderId,
        userName: message.senderName ?? '',
        messageId: message.messageId,
        command: parts[0].slice(1).toLowerCase() as 'new' | 'compact' | 'help' | 'whoami',
        args: parts.slice(1).join(' ') || undefined
      })
      return
    }

    const { images, files } = await this.downloadResources(message)
    if (!isCurrent()) return
    if (!text && images.length === 0 && files.length === 0) {
      this.log.warn('Dropping message with no text and no resources', { chatId: message.chatId })
      return
    }
    this.emit('message', {
      chatId: message.chatId,
      ...conversation,
      userId: message.senderId,
      userName: message.senderName ?? '',
      messageId: message.messageId,
      text,
      ...(images.length > 0 ? { images } : {}),
      ...(files.length > 0 ? { files } : {})
    })
  }

  private async downloadResources(
    message: Lark.NormalizedMessage
  ): Promise<{ images: ImageAttachment[]; files: FileAttachment[] }> {
    const images: ImageAttachment[] = []
    const files: FileAttachment[] = []

    for (const resource of message.resources) {
      if (resource.type === 'sticker') {
        this.log.debug('Skipping unsupported Feishu sticker resource', { fileKey: resource.fileKey })
        continue
      }
      try {
        const resourceResponse = await this.getChannel().rawClient.im.v1.messageResource.get({
          path: { message_id: message.messageId, file_key: resource.fileKey },
          params: { type: resource.type === 'image' ? 'image' : 'file' }
        })
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of resourceResponse.getReadableStream()) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          size += buffer.length
          if (size > MAX_FILE_SIZE_BYTES) {
            this.log.warn('Feishu resource too large', { fileKey: resource.fileKey, size })
            break
          }
          chunks.push(buffer)
        }
        const buffer = Buffer.concat(chunks)
        if (size > MAX_FILE_SIZE_BYTES) continue

        const detected = await fileTypeFromBuffer(buffer)
        if (resource.type === 'image') {
          images.push({ data: buffer.toString('base64'), media_type: detected?.mime ?? 'image/png' })
          continue
        }

        const filename = resource.fileName ?? `${resource.type}${detected?.ext ? `.${detected.ext}` : ''}`
        const extension = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : ''
        files.push({
          filename,
          data: buffer.toString('base64'),
          media_type: detected?.mime ?? FILE_EXTENSION_MIME_MAP[extension] ?? 'application/octet-stream',
          size: buffer.length
        })
      } catch (error) {
        this.log.warn('Failed to download Feishu resource', {
          fileKey: resource.fileKey,
          resourceType: resource.type,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }

    return { images, files }
  }

  private shouldNotifyDrop(chatId: string): boolean {
    const now = Date.now()
    const last = this.lastDropNotificationAt.get(chatId) ?? 0
    if (now - last < FeishuAdapter.DROP_NOTIFICATION_COOLDOWN_MS) {
      this.log.debug('Suppressing duplicate drop notification', { chatId })
      return false
    }
    this.lastDropNotificationAt.set(chatId, now)
    if (this.lastDropNotificationAt.size > 1000) {
      const oldest = [...this.lastDropNotificationAt.entries()].sort((a, b) => a[1] - b[1]).slice(0, 500)
      for (const [key] of oldest) this.lastDropNotificationAt.delete(key)
    }
    return true
  }

  private notifyDrop(chatId: string): void {
    if (!this.shouldNotifyDrop(chatId)) return
    this.sendMessage(chatId, t('common.channel_message_dropped'), replyOptions()).catch((err) => {
      this.log.debug('Failed to send drop notification to channel', {
        chatId,
        error: err instanceof Error ? err.message : String(err)
      })
    })
  }

  private getChannel(): Lark.LarkChannel {
    if (!this.channel) throw new Error('Feishu channel is not connected')
    return this.channel
  }

  private disconnectChannel(channel: Lark.LarkChannel): Promise<void> {
    const existing = this.channelDisconnects.get(channel)
    if (existing) return existing

    const cleanup = (async () => {
      this.channelSubscriptions.get(channel)?.()
      this.channelSubscriptions.delete(channel)
      channel.rawWsClient?.close({ force: true })
      await channel.disconnect().catch(() => undefined)
    })().finally(() => {
      if (this.channelDisconnects.get(channel) === cleanup) {
        this.channelDisconnects.delete(channel)
      }
    })

    this.channelDisconnects.set(channel, cleanup)
    return cleanup
  }
}

export function createFeishuAdapter(config: ChannelAdapterConfig<'feishu'>) {
  return new FeishuAdapter({
    ...config
  })
}
