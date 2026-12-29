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

import { ChannelAdapter, type ChannelAdapterConfig, type SendMessageOptions } from '../../ChannelAdapter'
import { getSlashCommandName } from '../../constants'
import { FlushController } from '../../FlushController'
import { splitMarkdownMessage } from '../../utils'
import { toSlackMarkdown } from './slackMarkdown'

const SLACK_API_BASE = 'https://slack.com/api'
const SLACK_MAX_LENGTH = 4000
const DEDUP_TTL_MS = 60_000
const DEDUP_MAX_ENTRIES = 500

const FATAL_SLACK_AUTH_ERRORS = new Set([
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'token_expired',
  'account_inactive',
  'missing_scope'
])

class FatalSlackAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FatalSlackAuthError'
  }
}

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
    private readonly log: Record<string, (msg: string, meta?: Record<string, unknown>) => void>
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
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAbort: AbortController | null = null
  // Bumped on disconnect and each startSocketMode attempt so unsettled fetches cannot hijack a newer session.
  private connectAttemptId = 0
  private isConnecting = false
  private shouldStop = false
  private pingTimer: ReturnType<typeof setInterval> | null = null
  /** User info cache: Slack user ID → display name */
  private readonly userNameCache = new Map<string, string>()

  private readonly reconnectDelays = [1000, 2000, 5000, 10000, 30000, 60000]
  private readonly maxReconnectAttempts = 50
  private readonly streamingControllers = new Map<string, SlackStreamingController>()
  /** Track the latest incoming message ts per chatId for reaction acknowledgment */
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
    this.reconnectAttempts = 0
    this.seenEnvelopeIds.clear()
    this.seenMessageKeys.clear()
    this.abortReconnect()
    await this.fetchBotUserId(signal)
    if (signal.aborted || this.shouldStop) return
    await this.startSocketMode(signal)
    this.log.info('Slack bot started')
  }

  protected override async performDisconnect(): Promise<void> {
    this.shouldStop = true
    this.connectAttemptId++
    this.isConnecting = false
    this.abortReconnect()
    for (const controller of this.streamingControllers.values()) {
      controller.dispose()
    }
    this.streamingControllers.clear()
    this.pendingReactions.clear()
    this.seenEnvelopeIds.clear()
    this.seenMessageKeys.clear()
    this.cleanup()
    this.log.info('Slack bot stopped')
  }

  override abortConnect(): void {
    super.abortConnect()
    this.abortReconnect()
  }

  // ─── Socket Mode Connection ─────────────────────────────────

  private async fetchBotUserId(signal?: AbortSignal): Promise<void> {
    try {
      const data = (await this.apiRequest('auth.test', {}, signal)) as { user_id?: string }
      this.botUserId = data.user_id ?? null
      this.log.info('Slack bot identity resolved', { botUserId: this.botUserId })
    } catch (error) {
      if (signal?.aborted) return
      this.log.warn('Failed to resolve bot user ID', {
        error: error instanceof Error ? error.message : String(error)
      })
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
      throw new Error(`Failed to open Socket Mode connection: HTTP ${response.status}`)
    }

    const data = (await response.json()) as { ok: boolean; url?: string; error?: string }
    if (!data.ok || !data.url) {
      const message = `Socket Mode connection failed: ${data.error ?? 'no URL returned'}`
      if (data.error && FATAL_SLACK_AUTH_ERRORS.has(data.error)) {
        throw new FatalSlackAuthError(message)
      }
      throw new Error(message)
    }

    return data.url
  }

  private async startSocketMode(signal?: AbortSignal): Promise<void> {
    if (this.isConnecting || this.shouldStop || signal?.aborted) return
    this.isConnecting = true
    const attemptId = ++this.connectAttemptId

    try {
      this.cleanup()

      const wsUrl = await this.getSocketModeUrl(signal)
      if (signal?.aborted || this.shouldStop || this.connectAttemptId !== attemptId) return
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
        this.markDisconnected(`WebSocket closed: ${code}`)
        this.log.warn(`WebSocket closed (code=${code}, reason=${reason.toString()})`)
        this.scheduleReconnect()
      })

      ws.on('error', (err) => {
        if (this.ws !== ws) return
        this.log.error('Slack WebSocket error', { error: err.message })
      })
    } catch (error) {
      if (signal?.aborted || this.shouldStop || this.connectAttemptId !== attemptId) return
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof FatalSlackAuthError) {
        this.log.error('Fatal Slack Socket Mode auth error; not reconnecting', { error: message })
        this.markDisconnected(message)
        return
      }
      this.log.error('Failed to start Slack Socket Mode', { error: message })
      this.scheduleReconnect()
    } finally {
      if (this.connectAttemptId === attemptId) {
        this.isConnecting = false
        if (this.reconnectAbort?.signal === signal) {
          this.reconnectAbort = null
        }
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
        this.reconnectAttempts = 0
        this.markConnected()
        this.log.info('Slack Socket Mode hello received')
        break
      case 'disconnect':
        this.log.info('Slack requested disconnect, will reconnect')
        this.closeActiveSocket(1000, 'Server requested disconnect')
        this.markDisconnected('Server requested disconnect')
        this.scheduleReconnect()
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

    using delivery = this.reserveInbound(chatId)
    // Add 👀 reaction to acknowledge receipt
    await this.addReaction(chatId, event.ts)

    const userId = event.user ?? ''
    const userName = await this.resolveUserName(userId)

    // Strip bot mentions from text
    const rawText = event.text ?? ''
    const text = rawText.replace(/<@[A-Z0-9]+>/g, '').trim()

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
        await this.sendWhoami(chatId)
        return
      }
      if (delivery.previous) await delivery.previous
      if (this.shouldStop) return
      this.emit('command', { chatId, userId, userName, command: cmd })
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
      this.emit('message', { chatId, userId, userName, text, images, files })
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

  private async sendWhoami(chatId: string): Promise<void> {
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
      await this.sendMessage(chatId, message)
    } catch (err) {
      this.log.error('Failed to send whoami', {
        chatId,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }

  // ─── Message Sending (Web API) ──────────────────────────────

  // oxlint-disable-next-line no-unused-vars -- abstract method signature
  async sendMessage(chatId: string, text: string, _opts?: SendMessageOptions): Promise<void> {
    await this.removeReaction(chatId)

    await this.postChunks(chatId, splitMarkdownMessage(toSlackMarkdown(text), SLACK_MAX_LENGTH))
  }

  private async postChunks(chatId: string, chunks: string[], continuing = false): Promise<void> {
    for (let i = 0; i < chunks.length; i++) {
      if (continuing || i > 0) {
        await new Promise((resolve) => setTimeout(resolve, continuing ? SLACK_STREAM_THROTTLE_MS : 100))
      }
      await this.apiRequest('chat.postMessage', {
        channel: chatId,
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

  override async onTextUpdate(chatId: string, fullText: string): Promise<void> {
    let controller = this.streamingControllers.get(chatId)
    if (!controller || controller.completed) {
      controller = new SlackStreamingController(
        chatId,
        this.apiRequest.bind(this),
        (chunks) => this.postChunks(chatId, chunks, true),
        this.log
      )
      this.streamingControllers.set(chatId, controller)
    }
    await controller.onText(fullText)
  }

  override async onStreamComplete(chatId: string, finalText: string): Promise<boolean> {
    const controller = this.streamingControllers.get(chatId)
    if (!controller) return false
    try {
      await this.removeReaction(chatId)
      return await controller.complete(finalText)
    } finally {
      if (this.streamingControllers.get(chatId) === controller) this.streamingControllers.delete(chatId)
    }
  }

  override async onStreamError(chatId: string, error: string, _opts?: SendMessageOptions): Promise<boolean> {
    const controller = this.streamingControllers.get(chatId)
    if (!controller) return false
    try {
      await this.removeReaction(chatId)
      return await controller.error(error)
    } finally {
      if (this.streamingControllers.get(chatId) === controller) this.streamingControllers.delete(chatId)
    }
  }

  // ─── Reaction Acknowledgment ────────────────────────────────

  private async addReaction(chatId: string, ts: string): Promise<void> {
    try {
      await this.apiRequest('reactions.add', { channel: chatId, name: 'eyes', timestamp: ts })
      this.pendingReactions.set(chatId, ts)
    } catch {
      // Best-effort — don't fail message handling if reaction fails
    }
  }

  private async removeReaction(chatId: string): Promise<void> {
    const ts = this.pendingReactions.get(chatId)
    if (!ts) return
    this.pendingReactions.delete(chatId)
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
      throw new Error(`Slack API error ${method}: HTTP ${response.status} - ${errorText}`)
    }

    const data = (await response.json()) as { ok: boolean; error?: string }
    if (!data.ok) {
      throw new Error(`Slack API error ${method}: ${data.error ?? 'unknown error'}`)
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

  private abortReconnect(): void {
    this.reconnectAbort?.abort()
    this.reconnectAbort = null
  }

  private cleanup(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.closeActiveSocket()
  }

  private scheduleReconnect(): void {
    if (this.shouldStop || this.reconnectTimer) return

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.markDisconnected('Max reconnect attempts reached')
      this.log.error('Max reconnect attempts reached, giving up')
      return
    }

    const delay = this.reconnectDelays[Math.min(this.reconnectAttempts, this.reconnectDelays.length - 1)]
    this.reconnectAttempts++

    this.log.info(`Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`)

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.shouldStop && !this.isConnecting) {
        const controller = new AbortController()
        this.reconnectAbort = controller
        this.startSocketMode(controller.signal).catch((err) => {
          this.log.error('Reconnect failed', {
            error: err instanceof Error ? err.message : String(err)
          })
        })
      }
    }, delay)
  }
}

export function createSlackAdapter(config: ChannelAdapterConfig<'slack'>) {
  return new SlackAdapter({
    ...config
  })
}
