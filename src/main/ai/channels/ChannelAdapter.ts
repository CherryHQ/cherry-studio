import { EventEmitter } from 'events'

import { loggerService } from '@logger'
import type { FileAttachment, ImageAttachment } from '@main/utils/downloadAsBase64'
import type { AgentChannelEntity, AgentChannelType } from '@shared/data/api/schemas/agentChannels'
import type { ChannelEventSchemas } from '@shared/ipc/schemas/channel'

import type { ChannelLogEntry, ChannelLogLevel, ChannelStatusEvent } from './types'

export const CHANNEL_HANDSHAKE_TIMEOUT_MS = 30_000

export type ChannelReconnectMode = 'resume' | 'restart'
export type ChannelRecovery = ChannelReconnectMode | 'manual'

type ChannelStatusOptions = { recovery: ChannelRecovery }

/** Only for an explicit rejection of configured credentials, never a temporary session token. */
export class ChannelAuthError extends Error {}

export function channelFailureRecovery(error: unknown, retry: ChannelReconnectMode): ChannelRecovery {
  return error instanceof ChannelAuthError ? 'manual' : retry
}

export type ChannelMessageEvent = {
  chatId: string
  /** Stable external conversation identity. Defaults to chatId for platforms without threads. */
  conversationId?: string
  userId: string
  userName: string
  text: string
  /**
   * Platform message id of the inbound message, carried so the reply can target it (e.g. QQ
   * passive reply, Telegram reply-to). Bound to the specific message being answered rather than
   * looked up from mutable per-chat state at send time. Adapters that don't need it omit it.
   */
  messageId?: string
  /** Keep a response to this message inside its platform thread when supported. */
  replyInThread?: boolean
  /** Pre-downloaded base64 images attached to the message. */
  images?: ImageAttachment[]
  /** Pre-downloaded base64 files attached to the message. */
  files?: FileAttachment[]
}

export type ChannelCommandEvent = {
  chatId: string
  /** Stable external conversation identity. Defaults to chatId for platforms without threads. */
  conversationId?: string
  userId: string
  userName: string
  command: 'new' | 'compact' | 'help' | 'whoami'
  args?: string
  /** Platform message id of the command message, so the reply can target it. See `ChannelMessageEvent.messageId`. */
  messageId?: string
  /** Keep a response to this command inside its platform thread when supported. */
  replyInThread?: boolean
}

export type SendMessageOptions = {
  parseMode?: 'MarkdownV2' | 'HTML'
  /** Inbound message id to reply against. String for QQ (passive `msg_id`); number for Telegram. */
  replyToMessageId?: string | number
  /** Keep the reply inside the inbound message's thread when the platform supports it. */
  replyInThread?: boolean
}

export type ChannelStreamOutcome = { status: 'success' | 'paused' }

export type ChannelQrLoginEvent =
  | { type: 'wechat'; data: ChannelEventSchemas['channel.wechat.qr_login'] }
  | { type: 'feishu'; data: ChannelEventSchemas['channel.feishu.qr_login'] }

/** Channel type → its config payload, projected from the `AgentChannelEntity` discriminated union. */
type ChannelConfigByType = {
  [T in AgentChannelType]: Extract<AgentChannelEntity, { type: T }>['config']
}

/** The config payload for a specific channel type. Indexing keeps `ChannelAdapterConfig` covariant in `T`. */
export type ChannelConfigForType<T extends AgentChannelType = AgentChannelType> = ChannelConfigByType[T]

export type ChannelAdapterConfig<T extends AgentChannelType = AgentChannelType> = {
  channelId: string
  channelType: T
  agentId: string
  channelConfig: ChannelConfigForType<T>
}

/**
 * Base class for all channel adapters.
 *
 * Unified connect lifecycle:
 *   connect()
 *     ├─ checkReady() → true  → await performConnect(signal)    [blocking]
 *     └─ checkReady() → false → performConnect(signal) in background [non-blocking]
 *
 *   disconnect()
 *     ├─ aborts any in-progress performConnect via AbortSignal
 *     └─ calls performDisconnect()
 *
 * Lifecycle hooks:
 *   - checkReady()         — can we connect right now? (e.g. credentials cached)
 *   - performConnect(signal) — do the actual connection (login, QR flow, WebSocket, etc.)
 *   - performReconnect(signal) — retry without resetting the session (defaults to performConnect)
 *   - performDisconnect()  — tear down connection resources
 */
export abstract class ChannelAdapter extends EventEmitter {
  readonly channelId: string
  readonly channelType: AgentChannelType
  readonly agentId: string
  /**
   * Chat IDs that this adapter can send notifications/task results to.
   * Initialized from allowed_chat_ids config + DB activeChatIds.
   */
  notifyChatIds: string[] = []

  private readonly inbound = new Map<string, Promise<void>>()
  private connectAbort: AbortController | null = null
  private handshakeTimer?: ReturnType<typeof setTimeout>
  private _connected = false

  /**
   * Dual-destination logger: writes to the file logger AND emits to the UI log panel.
   * Subclasses should use `this.log.*` instead of a module-level `logger.*` so that
   * gateway-level details are visible in the channel log modal.
   */
  protected readonly log: Record<ChannelLogLevel, (message: string, meta?: Record<string, unknown>) => void>

  constructor(protected readonly config: ChannelAdapterConfig) {
    super()
    this.channelId = config.channelId
    this.channelType = config.channelType
    this.agentId = config.agentId

    const fileLogger = loggerService.withContext(`Channel:${config.channelType}`)
    const baseMeta = { agentId: config.agentId, channelId: config.channelId }

    this.log = (['debug', 'info', 'warn', 'error'] as const).reduce(
      (acc, level) => {
        acc[level] = (message: string, meta?: Record<string, unknown>) => {
          fileLogger[level](message, { ...baseMeta, ...meta })
          // Append error detail from meta so the UI log shows the reason
          const errorDetail = meta?.error ? `: ${typeof meta.error === 'string' ? meta.error : String(meta.error)}` : ''
          this.emitLog(level, `${message}${errorDetail}`)
        }
        return acc
      },
      {} as Record<ChannelLogLevel, (message: string, meta?: Record<string, unknown>) => void>
    )
  }

  /** Whether the transport has confirmed readiness and has not since disconnected. */
  get connected(): boolean {
    return this._connected
  }

  /** Whether this instance still owns a stream subscription, including recoverable transport loss. */
  isStreamListenerAlive(): boolean {
    return this.connected
  }

  /** Bound gateway discovery and the socket handshake together, until protocol readiness. */
  protected watchHandshake(signal: AbortSignal, onTimeout: () => void): AbortSignal {
    clearTimeout(this.handshakeTimer)
    const timeout = new AbortController()
    this.handshakeTimer = setTimeout(() => {
      timeout.abort()
      onTimeout()
    }, CHANNEL_HANDSHAKE_TIMEOUT_MS)
    this.handshakeTimer.unref?.()
    return AbortSignal.any([signal, timeout.signal])
  }

  /** Leave recovery unspecified while an SDK or an interactive login still owns the attempt. */
  protected markDisconnected(error?: string, recovery?: ChannelRecovery): void {
    clearTimeout(this.handshakeTimer)
    this._connected = false
    this.emitStatusChange(false, error, recovery && this.connectAbort ? { recovery } : undefined)
  }

  protected markConnected(): void {
    clearTimeout(this.handshakeTimer)
    this._connected = true
    this.emitStatusChange(true)
  }

  async reconnect(): Promise<void> {
    const signal = this.connectAbort?.signal
    if (signal) await this.performReconnect(signal)
  }

  protected performReconnect(signal: AbortSignal): Promise<void> {
    return this.performConnect(signal)
  }

  /** Reserve before async preparation. An idle chat can still dispatch synchronously. */
  protected reserveInbound(chatId: string) {
    const previous = this.inbound.get(chatId)
    const { promise, resolve } = Promise.withResolvers<void>()
    this.inbound.set(chatId, promise)
    const release = () => {
      if (this.inbound.get(chatId) === promise) this.inbound.delete(chatId)
      resolve()
    }
    return {
      previous,
      // A skipped or failed message must not let later events overtake an earlier download.
      [Symbol.dispose]() {
        if (previous) void previous.then(release)
        else release()
      }
    }
  }

  /** Emit a log event for this channel. */
  protected emitLog(level: ChannelLogLevel, message: string): void {
    this.emit('log', { timestamp: Date.now(), level, message, channelId: this.channelId })
  }

  private emitStatusChange(connected: boolean, error?: string, options?: ChannelStatusOptions): void {
    const event: ChannelStatusEvent = { channelId: this.channelId, connected }
    if (error) event.error = error
    if (options) this.emit('statusChange', event, options)
    else this.emit('statusChange', event)
  }

  /**
   * Connect the adapter. If checkReady() returns true, awaits performConnect.
   * Otherwise, runs performConnect in the background so connect() returns immediately.
   *
   * The base class does NOT set connected state. Subclasses must call
   * markConnected() / markDisconnected() themselves.
   */
  async connect(): Promise<void> {
    this.connectAbort = new AbortController()
    const signal = this.connectAbort.signal

    const ready = await this.checkReady()
    if (ready) {
      await this.performConnect(signal)
    } else {
      this.performConnect(signal).catch((err) => {
        if (!signal.aborted) {
          this.markDisconnected(err instanceof Error ? err.message : String(err))
        }
      })
    }
  }

  /**
   * Disconnect the adapter. Aborts any in-progress connect, then calls performDisconnect.
   */
  async disconnect(): Promise<void> {
    this.abortConnect()
    this._connected = false
    await this.performDisconnect()
  }

  /** Abort in-progress connection work before the owning runtime reconciles a newer target. */
  abortConnect(): void {
    clearTimeout(this.handshakeTimer)
    this.connectAbort?.abort()
    this.connectAbort = null
  }

  /** Return true when the transport handles the wake itself, including an ongoing restart. */
  handleSystemResume(): boolean {
    return false
  }

  /**
   * Check if the adapter has everything it needs to connect immediately.
   * Return true if credentials/config are available (e.g. cached token exists).
   * Return false to trigger background connect (e.g. needs QR scan).
   * Default: true (most adapters connect immediately or fail fast).
   */
  protected async checkReady(): Promise<boolean> {
    return true
  }

  /**
   * Perform the actual connection. May include login, QR scan, WebSocket setup, etc.
   * Must respect the AbortSignal — check signal.aborted periodically and abort early.
   */
  protected abstract performConnect(signal: AbortSignal): Promise<void>

  /**
   * Tear down the connection. Release resources, stop polling, close sockets.
   */
  protected abstract performDisconnect(): Promise<void>

  abstract sendMessage(chatId: string, text: string, opts?: SendMessageOptions): Promise<void>
  abstract sendTypingIndicator(chatId: string, opts?: SendMessageOptions): Promise<void>

  /**
   * Send a file to a chat. Non-abstract so adapters can adopt outbound file
   * forwarding incrementally — the default rejects with a clear reason for
   * adapters whose platform upload isn't wired yet.
   */
  // oxlint-disable-next-line no-unused-vars
  async sendFile(_chatId: string, _file: FileAttachment): Promise<void> {
    throw new Error(`Channel type "${this.channelType}" does not support sending files`)
  }

  /**
   * Called with live text updates during streaming. The adapter decides
   * internally when/how to flush to the platform (throttle, mutex, etc.).
   * Adapters that cannot stream leave it undefined so callers skip preview work.
   * @param fullText - The full cumulative response text so far.
   */
  onTextUpdate?(chatId: string, fullText: string, opts?: SendMessageOptions): Promise<void>

  /**
   * Deliver one finished part of a reply that is still running, as its own message. For adapters
   * without `onTextUpdate`, whose users would otherwise see nothing until the turn ends.
   * @returns false when the adapter withheld the part; the caller then keeps it for the final message.
   */
  sendPartialReply?(chatId: string, text: string, opts?: SendMessageOptions): Promise<boolean>

  /** Release an inbound response superseded by batching without sending a reply. */
  // oxlint-disable-next-line no-unused-vars
  discardResponse(_chatId: string, _opts?: SendMessageOptions): void {}

  /**
   * Called when the stream is complete. The adapter should finalize the
   * streaming UI (close streaming card, send final message, etc.).
   * @returns true if the adapter handled the final delivery (e.g. updated the card).
   *          false means the caller should fall back to sendMessage().
   */
  /* oxlint-disable no-unused-vars */
  async onStreamComplete(
    _chatId: string,
    _finalText: string,
    _opts?: SendMessageOptions,
    _outcome?: ChannelStreamOutcome
  ): Promise<boolean> {
    return false
  }

  /**
   * Called when the stream errors out. The adapter can update the streaming
   * UI to show an error state. Return true when error delivery is handled.
   */
  async onStreamError(_chatId: string, _error: string, _opts?: SendMessageOptions): Promise<boolean> {
    return false
  }

  /* oxlint-enable no-unused-vars */

  // Typed event emitter overrides
  override emit(event: 'message', data: ChannelMessageEvent): boolean
  override emit(event: 'command', data: ChannelCommandEvent): boolean
  override emit(event: 'qr', url: string): boolean
  override emit(event: 'qrLogin', data: ChannelQrLoginEvent): boolean
  override emit(event: 'credentials', data: { appId: string; appSecret: string }): boolean
  override emit(event: 'log', data: ChannelLogEntry): boolean
  override emit(event: 'statusChange', data: ChannelStatusEvent, options?: ChannelStatusOptions): boolean
  override emit(event: string, ...args: unknown[]): boolean {
    return super.emit(event, ...args)
  }

  override on(event: 'message', listener: (data: ChannelMessageEvent) => void): this
  override on(event: 'command', listener: (data: ChannelCommandEvent) => void): this
  override on(event: 'qr', listener: (url: string) => void): this
  override on(event: 'qrLogin', listener: (data: ChannelQrLoginEvent) => void): this
  override on(event: 'credentials', listener: (data: { appId: string; appSecret: string }) => void): this
  override on(event: 'log', listener: (data: ChannelLogEntry) => void): this
  override on(event: 'statusChange', listener: (data: ChannelStatusEvent, options?: ChannelStatusOptions) => void): this
  override on(event: string, listener: (...args: any[]) => void): this {
    return super.on(event, listener)
  }
}
