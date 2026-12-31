import { net } from 'electron'
import WebSocket from 'ws'

import { t } from '@main/i18n'
import {
  type FileAttachment,
  type ImageAttachment,
  MAX_FILE_SIZE_BYTES,
  readResponseBytes
} from '@main/utils/downloadAsBase64'
import { clampSurrogateBoundary } from '@shared/utils/text'

import {
  ChannelAdapter,
  type ChannelAdapterConfig,
  ChannelAuthError,
  channelFailureRecovery,
  type SendMessageOptions
} from '../../ChannelAdapter'
import { getSlashCommandName } from '../../constants'
import { FlushController } from '../../FlushController'
import { formatChannelError, splitMarkdownMessage } from '../../utils'
import { toSlackMarkdown } from './slackMarkdown'

const SLACK_API_BASE = 'https://slack.com/api'
const SLACK_MAX_LENGTH = 4000
const DEDUP_TTL_MS = 60_000
const DEDUP_MAX_ENTRIES = 500

const FATAL_SLACK_AUTH_ERRORS = new Set([
  'invalid_auth',
  'not_authed',
  'not_allowed_token_type',
  'token_revoked',
  'token_expired',
  'account_inactive',
  'missing_scope'
])

function isTrustedSlackFileUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'https:' && parsed.host === 'files.slack.com' && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

/**
 * Slack rate limit for chat.update: ~1 per second per channel.
 * Use 1500ms throttle to stay safely within limits.
 */
const SLACK_STREAM_THROTTLE_MS = 1500

// ─── Slack Types ──────────────────────────────────────────────

type SlackFile = {
  id: string
  name: string
  mimetype: string
  size: number
  is_external?: boolean
  mode?: string
  url_private: string
}

type SlackMessageEvent = {
  type: 'message'
  subtype?: string
  channel: string
  thread_ts?: string
  user?: string
  text?: string
  files?: SlackFile[]
  ts: string
  channel_type?: string // 'im' for DMs, 'channel'/'group' for channels
}

type SlackSocketEnvelope = {
  envelope_id: string
  type: 'events_api' | 'slash_commands' | 'interactive' | 'hello' | 'disconnect'
  payload?: {
    event?: SlackMessageEvent
    command?: string
    text?: string
    user_id?: string
    user_name?: string
    channel_id?: string
    channel_name?: string
  }
  retry_attempt?: number
  retry_reason?: string
}

function conversationKey(chatId: string, threadTs?: string): string {
  return threadTs ? `${chatId}:${threadTs}` : chatId
}

function replyThread(opts?: SendMessageOptions): string | undefined {
  return opts?.replyInThread && typeof opts.replyToMessageId === 'string' ? opts.replyToMessageId : undefined
}

// ─── Streaming Controller ─────────────────────────────────────

/**
 * Manages a single streaming response by creating a message, then
 * editing it in-place with throttled updates via FlushController.
 */
class SlackStreamingController {
  private messageTs: string | null = null
  private currentText = ''
  private readonly flush: FlushController
  private messageCreationPromise: Promise<void> | null = null
  private _completed = false

  constructor(
    private readonly channelId: string,
    private readonly apiRequest: SlackAdapter['apiRequest'],
    private readonly postRemaining: (chunks: string[]) => Promise<void>,
    private readonly log: Record<string, (msg: string, meta?: Record<string, unknown>) => void>,
    private readonly threadTs?: string
  ) {
    this.flush = new FlushController(() => this.performFlush())
  }

  get completed(): boolean {
    return this._completed
  }

  async onText(text: string): Promise<void> {
    if (this._completed || (!text && !this.messageTs && !this.messageCreationPromise)) return
    this.currentText = text
    await this.ensureMessageCreated()
    if (this.messageTs) {
      await this.flush.throttledUpdate(SLACK_STREAM_THROTTLE_MS)
    }
  }

  async complete(finalText: string): Promise<boolean> {
    if (this._completed) return false
    this._completed = true
    this.flush.complete()

    if (this.messageCreationPromise) await this.messageCreationPromise
    if (!this.messageTs) return false

    await this.flush.waitForFlush()

    const [first, ...remaining] = splitMarkdownMessage(toSlackMarkdown(finalText), SLACK_MAX_LENGTH)
    try {
      await this.editMessage(first)
    } catch (error) {
      this.log.warn('Failed to finalize Slack stream', {
        error: error instanceof Error ? error.message : String(error)
      })
      return false
    }
    // The draft already holds the first chunk. A failed continuation must not replay the whole reply.
    await this.postRemaining(remaining)
    return true
  }

  error(errorMessage: string): Promise<boolean> {
    const displayText = this.currentText
      ? `${this.currentText}\n\n---\n**Error**: ${errorMessage}`
      : `**Error**: ${errorMessage}`
    return this.complete(displayText)
  }

  dispose(): void {
    this._completed = true
    this.flush.cancelPendingFlush()
    this.flush.complete()
  }

  // ---- Internal ----

  private async ensureMessageCreated(): Promise<void> {
    if (this.messageTs) return
    if (this.messageCreationPromise) {
      await this.messageCreationPromise
      return
    }
    this.messageCreationPromise = this.createMessage()
    await this.messageCreationPromise
  }

  private async createMessage(): Promise<void> {
    try {
      const data = await this.apiRequest('chat.postMessage', {
        channel: this.channelId,
        thread_ts: this.threadTs,
        text: this.previewText() || '...'
      })
      this.messageTs = (data as { ts?: string }).ts ?? null
    } catch (error) {
      this.log.warn('Failed to create Slack streaming message', {
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private previewText(): string {
    const text = toSlackMarkdown(this.currentText)
    return text.length > SLACK_MAX_LENGTH
      ? text.slice(0, clampSurrogateBoundary(text, SLACK_MAX_LENGTH - 3)) + '...'
      : text
  }

  private async editMessage(content: string): Promise<void> {
    await this.apiRequest('chat.update', {
      channel: this.channelId,
      ts: this.messageTs,
      text: content
    })
  }

  private async performFlush(): Promise<void> {
    if (!this.messageTs) return
    try {
      await this.editMessage(this.previewText() || t('common.channel_processing'))
    } catch {
      // Swallow flush errors — FlushController will reflush if needed
    }
  }
}

// ─── Slack Adapter ────────────────────────────────────────────

class SlackAdapter extends ChannelAdapter {
  private ws: WebSocket | null = null
  private readonly botToken: string
  private readonly appToken: string
  private readonly allowedChannelIds: string[]

  private botUserId: string | null = null
  // Bumped on disconnect and each connection attempt so unsettled fetches cannot hijack a newer session.
  private connectAttemptId = 0
  private isConnecting = false
  private shouldStop = false
  private pingTimer: ReturnType<typeof setInterval> | null = null
  /** User info cache: Slack user ID → display name */
  private readonly userNameCache = new Map<string, string>()

  private readonly streamingControllers = new Map<string, SlackStreamingController>()
  /** Track the latest incoming message ts per conversation for reaction acknowledgment. */
  private readonly pendingReactions = new Map<string, string>()
  private readonly seenEnvelopeIds = new Map<string, number>()
  private readonly seenMessageKeys = new Map<string, number>()

  constructor(config: ChannelAdapterConfig<'slack'>) {
    super(config)
    const { bot_token, app_token, allowed_channel_ids } = config.channelConfig
    this.botToken = bot_token
    this.appToken = app_token
    this.allowedChannelIds = allowed_channel_ids ?? []
    this.notifyChatIds = [...this.allowedChannelIds]
  }

  protected override async checkReady(): Promise<boolean> {
    return !!(this.botToken && this.appToken)
  }

  protected override async performConnect(signal: AbortSignal): Promise<void> {
    if (!this.botToken) throw new Error('Slack bot token (xoxb-...) is required')
    if (!this.appToken) throw new Error('Slack app-level token (xapp-...) is required for Socket Mode')
    this.shouldStop = false
    this.seenEnvelopeIds.clear()
    this.seenMessageKeys.clear()
    this.botUserId = null
    await this.performReconnect(signal)
    this.log.info('Slack bot started')
  }

  protected override async performDisconnect(): Promise<void> {
    this.shouldStop = true
    this.connectAttemptId++
    this.isConnecting = false
    for (const controller of this.streamingControllers.values()) {
      controller.dispose()
    }
    this.streamingControllers.clear()
    this.pendingReactions.clear()
    this.seenEnvelopeIds.clear()
    this.seenMessageKeys.clear()
    this.closeActiveSocket()
    this.log.info('Slack bot stopped')
  }

  // ─── Socket Mode Connection ─────────────────────────────────

  private async fetchBotUserId(signal: AbortSignal): Promise<void> {
    try {
      const data = (await this.apiRequest('auth.test', {}, signal)) as { user_id?: string }
      if (signal.aborted) return
      this.botUserId = data.user_id ?? null
      this.log.info('Slack bot identity resolved', { botUserId: this.botUserId })
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof ChannelAuthError) throw error
      this.log.warn('Failed to resolve bot user ID', { error: formatChannelError(error).error })
    }
  }

  private async getSocketModeUrl(signal?: AbortSignal): Promise<string> {
    const response = await net.fetch(`${SLACK_API_BASE}/apps.connections.open`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.appToken}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      signal
    })

    if (!response.ok) {
      const message = `Failed to open Socket Mode connection: HTTP ${response.status}`
      if (response.status === 401) throw new ChannelAuthError(message)
      throw new Error(message)
    }

    const data = (await response.json()) as { ok: boolean; url?: string; error?: string }
    if (!data.ok || !data.url) {
      const message = `Socket Mode connection failed: ${data.error ?? 'no URL returned'}`
      if (data.error && FATAL_SLACK_AUTH_ERRORS.has(data.error)) {
        throw new ChannelAuthError(message)
      }
      throw new Error(message)
    }

    return data.url
  }

  protected override async performReconnect(signal: AbortSignal): Promise<void> {
    if (this.isConnecting || this.shouldStop || signal.aborted) return
    this.isConnecting = true
    const attemptId = ++this.connectAttemptId
    const handshake = this.watchHandshake(signal, () => {
      if (this.connectAttemptId !== attemptId) return
      this.closeActiveSocket()
      this.markDisconnected(t('common.channel_handshake_timeout'), 'resume')
    })

    try {
      this.closeActiveSocket()

      if (!this.botUserId) {
        await this.fetchBotUserId(handshake)
        if (handshake.aborted || this.shouldStop || this.connectAttemptId !== attemptId) return
      }
      const wsUrl = await this.getSocketModeUrl(handshake)
      if (handshake.aborted || this.shouldStop || this.connectAttemptId !== attemptId) return
      this.log.info('Connecting to Slack Socket Mode')

      const ws = new WebSocket(wsUrl)
      this.ws = ws

      ws.on('open', () => {
        if (this.ws !== ws || this.shouldStop) return
        this.log.info('Slack WebSocket connected')
        this.clearPingTimer()
        // Slack Socket Mode requires periodic pings to keep alive
        this.pingTimer = setInterval(() => {
          if (this.ws !== ws || this.shouldStop) {
            this.clearPingTimer()
            return
          }
          if (ws.readyState === WebSocket.OPEN) {
            ws.ping()
          }
        }, 30_000)
      })

      ws.on('message', (data: Buffer) => {
        if (this.ws !== ws) return
        this.handleSocketMessage(ws, data).catch((err) => {
          this.log.error('Error handling Socket Mode message', {
            error: err instanceof Error ? err.message : String(err)
          })
        })
      })

      ws.on('close', (code, reason) => {
        if (this.ws !== ws) return
        this.ws = null
        this.clearPingTimer()
        this.log.warn(`WebSocket closed (code=${code}, reason=${reason.toString()})`)
        this.markDisconnected(`WebSocket closed: ${code}`, 'resume')
      })

      ws.on('error', (err) => {
        if (this.ws !== ws) return
        this.log.error('Slack WebSocket error', { error: err.message })
      })
    } catch (error) {
      if (handshake.aborted || this.shouldStop || this.connectAttemptId !== attemptId) return
      const message = formatChannelError(error).error
      this.log.error('Failed to start Slack Socket Mode', { error: message })
      this.markDisconnected(message, channelFailureRecovery(error, 'resume'))
    } finally {
      if (this.connectAttemptId === attemptId) {
        this.isConnecting = false
      }
    }
  }

  // ─── Socket Mode Message Handling ───────────────────────────

  private async handleSocketMessage(ws: WebSocket, data: Buffer): Promise<void> {
    let envelope: SlackSocketEnvelope
    try {
      envelope = JSON.parse(data.toString())
    } catch {
      return
    }
    if (this.ws !== ws) return

    // Acknowledge the envelope immediately (Slack requires ACK within 3s)
    if (envelope.envelope_id) {
      this.send({ envelope_id: envelope.envelope_id })
    }

    switch (envelope.type) {
      case 'hello':
        this.markConnected()
        this.log.info('Slack Socket Mode hello received')
        break
      case 'disconnect':
        this.log.info('Slack requested disconnect, will reconnect')
        this.closeActiveSocket(1000, 'Server requested disconnect')
        this.markDisconnected('Server requested disconnect', 'resume')
        break
      case 'events_api':
        if (envelope.envelope_id && this.recordSeen(this.seenEnvelopeIds, envelope.envelope_id)) {
          return
        }
        if (envelope.payload?.event) {
          await this.handleEvent(envelope.payload.event, (envelope.retry_attempt ?? 0) > 0)
        }
        break
      case 'slash_commands':
        if (envelope.envelope_id && this.recordSeen(this.seenEnvelopeIds, envelope.envelope_id)) {
          return
        }
        if (envelope.payload) {
          await this.handleSlashCommand(envelope.payload)
        }
        break
    }
  }

  private async handleEvent(event: SlackMessageEvent, isRetry = false): Promise<void> {
    if (event.type !== 'message') return
    // Ignore subtypes (edits, deletes, bot_message, etc.) but allow file_share
    if (event.subtype && event.subtype !== 'file_share') return
    // Ignore bot's own messages
    if (event.user && this.botUserId && event.user === this.botUserId) return

    const chatId = event.channel
    if (!this.isAllowed(chatId)) return

    if (event.ts) {
      const messageKey = `${chatId}:${event.ts}`
      if (isRetry && this.hasRecent(this.seenMessageKeys, messageKey)) return
      this.recordSeen(this.seenMessageKeys, messageKey)
    }

    // Slack replies target the parent timestamp. A parent can itself carry thread_ts equal to ts.
    const threadTs = event.thread_ts !== event.ts ? event.thread_ts : undefined
    const key = conversationKey(chatId, threadTs)
    const thread = threadTs ? { conversationId: key, messageId: threadTs, replyInThread: true } : {}
    using delivery = this.reserveInbound(key)
    // Add 👀 reaction to acknowledge receipt
    await this.addReaction(chatId, event.ts, key)

    const userId = event.user ?? ''
    const userName = await this.resolveUserName(userId)

    const rawText = event.text ?? ''
    const text = (this.botUserId ? rawText.replaceAll(`<@${this.botUserId}>`, '') : rawText).trim()

    // Extract images and files from attachments
    const imageUrls: string[] = []
    const fileAttachments: Array<{ url: string; filename: string; size: number }> = []

    if (event.files?.length) {
      for (const file of event.files) {
        if (!file.url_private || file.is_external || file.mode === 'external') continue
        if (typeof file.size === 'number' && file.size > MAX_FILE_SIZE_BYTES) continue
        if (file.mimetype?.startsWith('image/')) {
          imageUrls.push(file.url_private)
        } else {
          fileAttachments.push({ url: file.url_private, filename: file.name, size: file.size })
        }
      }
    }

    if (!text && imageUrls.length === 0 && fileAttachments.length === 0) return

    // Slack also accepts /new@cherrybot and /whoami? in message text.
    const token = text.split(/\s/, 1)[0]
    const cmd = getSlashCommandName(token.replace(/(?:@\w+|\?)$/, ''))
    if (cmd) {
      if (cmd === 'whoami') {
        await this.sendWhoami(chatId, threadTs)
        return
      }
      if (delivery.previous) await delivery.previous
      if (this.shouldStop) return
      this.emit('command', { chatId, ...thread, userId, userName, command: cmd })
    } else {
      // Download images (with bot token auth for private files)
      let images: ImageAttachment[] | undefined
      if (imageUrls.length > 0) {
        const results = await Promise.all(imageUrls.map((url) => this.downloadSlackFile(url)))
        const downloaded = results.filter((r): r is ImageAttachment => r !== null)
        if (downloaded.length > 0) images = downloaded
      }

      let files: FileAttachment[] | undefined
      if (fileAttachments.length > 0) {
        const results = await Promise.all(
          fileAttachments.map((att) => this.downloadSlackFileAsAttachment(att.url, att.filename))
        )
        const downloaded = results.filter((r): r is FileAttachment => r !== null)
        if (downloaded.length > 0) files = downloaded
      }

      if (!text && !images && !files) return
      if (delivery.previous) await delivery.previous
      if (this.shouldStop) return
      this.emit('message', { chatId, ...thread, userId, userName, text, images, files })
    }
  }

  private async handleSlashCommand(payload: NonNullable<SlackSocketEnvelope['payload']>): Promise<void> {
    const command = payload.command?.replace('/', '') ?? ''
    const chatId = payload.channel_id ?? ''
    const userId = payload.user_id ?? ''
    const userName = payload.user_name ?? ''

    if (!chatId) return
    if (!this.isAllowed(chatId)) return

    if (command === 'whoami') {
      await this.sendWhoami(chatId)
      return
    }

    if (['new', 'compact', 'help'].includes(command)) {
      using delivery = this.reserveInbound(chatId)
      if (delivery.previous) await delivery.previous
      if (this.shouldStop) return
      this.emit('command', {
        chatId,
        userId,
        userName,
        command: command as 'new' | 'compact' | 'help'
      })
    }
  }

  // ─── Helpers ────────────────────────────────────────────────

  private isAllowed(chatId: string): boolean {
    if (this.allowedChannelIds.length === 0) return true
    return this.allowedChannelIds.includes(chatId)
  }

  private async resolveUserName(userId: string): Promise<string> {
    if (!userId) return ''
    const cached = this.userNameCache.get(userId)
    if (cached) return cached

    try {
      const data = (await this.apiRequest('users.info', { user: userId })) as {
        user?: { real_name?: string; name?: string }
      }
      const name = data.user?.real_name || data.user?.name || userId
      this.userNameCache.set(userId, name)
      return name
    } catch {
      return userId
    }
  }

  private hasRecent(map: Map<string, number>, key: string): boolean {
    const existing = map.get(key)
    return existing !== undefined && Date.now() - existing < DEDUP_TTL_MS
  }

  private recordSeen(map: Map<string, number>, key: string): boolean {
    const now = Date.now()
    const existing = map.get(key)
    if (existing !== undefined && now - existing < DEDUP_TTL_MS) {
      return true
    }
    map.set(key, now)
    if (map.size > DEDUP_MAX_ENTRIES) {
      for (const [k, ts] of map) {
        if (now - ts >= DEDUP_TTL_MS || map.size > DEDUP_MAX_ENTRIES) {
          map.delete(k)
        }
        if (map.size <= DEDUP_MAX_ENTRIES) break
      }
    }
    return false
  }

  /**
   * Download a Slack private file URL using bot token authorization.
   * Slack file URLs (url_private) require Bearer auth.
   */
  private async downloadSlackFile(url: string): Promise<ImageAttachment | null> {
    if (!isTrustedSlackFileUrl(url)) {
      this.log.warn('Refused to download Slack image from untrusted URL')
      return null
    }
    try {
      const response = await net.fetch(url, {
        redirect: 'error',
        headers: { Authorization: `Bearer ${this.botToken}` }
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        return null
      }
      const contentType = response.headers.get('content-type')
      const mediaType = (contentType?.split(';')[0].trim() || 'image/png').toLowerCase()
      if (!mediaType.startsWith('image/')) {
        await response.body?.cancel().catch(() => {})
        return null
      }
      const buffer = await readResponseBytes(response, MAX_FILE_SIZE_BYTES)
      if (!buffer) return null
      return { data: buffer.toString('base64'), media_type: mediaType }
    } catch {
      return null
    }
  }

  private async downloadSlackFileAsAttachment(url: string, filename: string): Promise<FileAttachment | null> {
    if (!isTrustedSlackFileUrl(url)) {
      this.log.warn('Refused to download Slack file from untrusted URL')
      return null
    }
    try {
      const response = await net.fetch(url, {
        redirect: 'error',
        headers: { Authorization: `Bearer ${this.botToken}` }
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        return null
      }
      const contentType = response.headers.get('content-type') || 'application/octet-stream'
      const mediaType = contentType.split(';')[0].trim().toLowerCase()
      if (mediaType === 'text/html' && !/\.html?$/i.test(filename)) {
        await response.body?.cancel().catch(() => {})
        return null
      }
      const buffer = await readResponseBytes(response, MAX_FILE_SIZE_BYTES)
      if (!buffer) return null
      return { filename, data: buffer.toString('base64'), media_type: mediaType, size: buffer.length }
    } catch {
      return null
    }
  }

  private async sendWhoami(chatId: string, threadTs?: string): Promise<void> {
    const message = [
      `*Chat Info*`,
      ``,
      `Channel ID: \`${chatId}\``,
      ``,
      `To enable notifications for this chat:`,
      `1. Go to Agent Settings > Channels > Slack`,
      `2. Add \`${chatId}\` to Allowed Channel IDs`,
      `3. Enable "Receive Notifications"`,
      ``,
      `Then use the notify tool or scheduled tasks will send messages here.`
    ].join('\n')

    try {
      await this.sendMessage(chatId, message, { replyToMessageId: threadTs, replyInThread: !!threadTs })
    } catch (err) {
      this.log.error('Failed to send whoami', {
        chatId,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }

  // ─── Message Sending (Web API) ──────────────────────────────

  async sendMessage(chatId: string, text: string, opts?: SendMessageOptions): Promise<void> {
    const threadTs = replyThread(opts)
    await this.removeReaction(chatId, conversationKey(chatId, threadTs))
    await this.postChunks(chatId, splitMarkdownMessage(toSlackMarkdown(text), SLACK_MAX_LENGTH), threadTs)
  }

  private async postChunks(chatId: string, chunks: string[], threadTs?: string, continuing = false): Promise<void> {
    for (let i = 0; i < chunks.length; i++) {
      if (continuing || i > 0) {
        await new Promise((resolve) => setTimeout(resolve, continuing ? SLACK_STREAM_THROTTLE_MS : 100))
      }
      await this.apiRequest('chat.postMessage', {
        channel: chatId,
        thread_ts: threadTs,
        text: chunks[i]
      })
    }
  }

  // oxlint-disable-next-line no-unused-vars -- abstract method signature
  async sendTypingIndicator(_chatId: string): Promise<void> {
    // Slack doesn't have a public "typing" API for bots.
    // Acknowledgment is handled via reactions in handleEvent() instead.
  }

  // ─── Streaming ─────────────────────────────────────────────

  override async onTextUpdate(chatId: string, fullText: string, opts?: SendMessageOptions): Promise<void> {
    const threadTs = replyThread(opts)
    const key = conversationKey(chatId, threadTs)
    let controller = this.streamingControllers.get(key)
    if (!controller || controller.completed) {
      controller = new SlackStreamingController(
        chatId,
        this.apiRequest.bind(this),
        (chunks) => this.postChunks(chatId, chunks, threadTs, true),
        this.log,
        threadTs
      )
      this.streamingControllers.set(key, controller)
    }
    await controller.onText(fullText)
  }

  override async onStreamComplete(chatId: string, finalText: string, opts?: SendMessageOptions): Promise<boolean> {
    const key = conversationKey(chatId, replyThread(opts))
    const controller = this.streamingControllers.get(key)
    if (!controller) return false
    try {
      await this.removeReaction(chatId, key)
      return await controller.complete(finalText)
    } finally {
      if (this.streamingControllers.get(key) === controller) this.streamingControllers.delete(key)
    }
  }

  override async onStreamError(chatId: string, error: string, opts?: SendMessageOptions): Promise<boolean> {
    const key = conversationKey(chatId, replyThread(opts))
    const controller = this.streamingControllers.get(key)
    if (!controller) return false
    try {
      await this.removeReaction(chatId, key)
      return await controller.error(error)
    } finally {
      if (this.streamingControllers.get(key) === controller) this.streamingControllers.delete(key)
    }
  }

  // ─── Reaction Acknowledgment ────────────────────────────────

  private async addReaction(chatId: string, ts: string, key: string): Promise<void> {
    try {
      await this.apiRequest('reactions.add', { channel: chatId, name: 'eyes', timestamp: ts })
      this.pendingReactions.set(key, ts)
    } catch {
      // Best-effort — don't fail message handling if reaction fails
    }
  }

  private async removeReaction(chatId: string, key: string): Promise<void> {
    const ts = this.pendingReactions.get(key)
    if (!ts) return
    this.pendingReactions.delete(key)
    try {
      await this.apiRequest('reactions.remove', { channel: chatId, name: 'eyes', timestamp: ts })
    } catch {
      // Best-effort removal
    }
  }

  // ─── Slack Web API Helper ──────────────────────────────────

  private async apiRequest(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const response = await net.fetch(`${SLACK_API_BASE}/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.botToken}`,
        'Content-Type': 'application/json; charset=utf-8'
      },
      body: JSON.stringify(body),
      signal
    })

    if (!response.ok) {
      const errorText = await response.text().catch(() => '')
      const message = `Slack API error ${method}: HTTP ${response.status} - ${errorText}`
      if (response.status === 401) throw new ChannelAuthError(message)
      throw new Error(message)
    }

    const data = (await response.json()) as { ok: boolean; error?: string }
    if (!data.ok) {
      const message = `Slack API error ${method}: ${data.error ?? 'unknown error'}`
      if (data.error && FATAL_SLACK_AUTH_ERRORS.has(data.error)) throw new ChannelAuthError(message)
      throw new Error(message)
    }

    return data
  }

  // ─── WebSocket Helper ──────────────────────────────────────

  private send(payload: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload))
    }
  }

  // ─── Lifecycle Helpers ──────────────────────────────────────

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }

  private closeActiveSocket(code?: number, reason?: string): void {
    this.clearPingTimer()
    const ws = this.ws
    this.ws = null
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      if (code !== undefined) {
        ws.close(code, reason)
      } else {
        ws.close()
      }
    }
  }
}

export function createSlackAdapter(config: ChannelAdapterConfig<'slack'>) {
  return new SlackAdapter({
    ...config
  })
}
