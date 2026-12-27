import { loggerService } from '@logger'
import {
  type ChannelAdapter,
  sanitizeChannelOutput,
  sanitizeChannelOutputSilently,
  type SendMessageOptions
} from '@main/ai/channels'
import { t } from '@main/i18n'
import type { CherryUIMessage } from '@shared/data/types/message'

import type { StreamDoneResult, StreamErrorResult, StreamListener, StreamPausedResult } from '../types'
import { StreamReplyText } from './StreamReplyText'

const logger = loggerService.withContext('ChannelAdapterListener')
const INCOMPLETE_CITATION_MARKER_PATTERN = /[ \t]?\[(?:c(?:i(?:t(?:e(?::[\w-]*)?)?)?)?)?$/
// Sanitizing re-scans the whole reply, so coalesce deltas instead of paying that per chunk.
const LIVE_UPDATE_INTERVAL_MS = 250
// Coalesces short adjacent parts, and leaves a reply's last part to the terminal delivery.
const PARTIAL_REPLY_DELAY_MS = 1000
// Each partial is a permanent message, so a tool-heavy turn must not flood the chat.
const MAX_PARTIAL_REPLIES = 4

/** IM-channel sink (Discord / Slack / Feishu / Telegram / etc). */
export class ChannelAdapterListener implements StreamListener {
  readonly id: string
  private readonly reply = new StreamReplyText()
  private lastLiveText = ''
  private liveUpdateTimer: ReturnType<typeof setTimeout> | undefined
  private settled = false
  /** Raw reply prefix already delivered through `sendPartialReply`. */
  private sentText = ''
  private partialReplyCount = 0
  private partialReplyTimer: ReturnType<typeof setTimeout> | undefined
  private partialReplyInFlight: Promise<void> | undefined
  private partialRepliesEnabled: boolean

  constructor(
    private readonly adapter: ChannelAdapter,
    private readonly platformChatId: string,
    /** Response context for the inbound message, including thread placement where supported. */
    private readonly responseOptions?: SendMessageOptions,
    /** Send finished text parts as they arrive, on platforms that cannot show a live preview. */
    options: { partialReplies?: boolean } = {}
  ) {
    this.partialRepliesEnabled =
      options.partialReplies === true && !adapter.onTextUpdate && adapter.sendPartialReply !== undefined
    const responseKey = this.responseOptions?.replyToMessageId ?? 'unthreaded'
    this.id = `channel:${adapter.channelId}:${this.platformChatId}:${responseKey}`
  }

  /** Deliver a final message using the inbound message's response context. */
  private deliver(text: string): Promise<void> {
    return this.adapter.sendMessage(this.platformChatId, text, this.responseOptions)
  }

  private completeStream(text: string, status: 'success' | 'paused'): Promise<boolean> {
    return this.adapter.onStreamComplete(this.platformChatId, text, this.responseOptions, { status })
  }

  onChunk(): void {}

  readonly content: NonNullable<StreamListener['content']> = {
    snapshot: (message) => {
      if (this.settled) return
      this.reply.reset(message)
      this.scheduleUpdate()
    },
    part: (change) => {
      if (!this.settled && this.reply.apply(change)) this.scheduleUpdate()
    }
  }

  private scheduleUpdate(): void {
    this.schedulePartialReply()
    if (this.adapter.onTextUpdate && !this.liveUpdateTimer) {
      this.liveUpdateTimer = setTimeout(() => this.pushLiveUpdate(), LIVE_UPDATE_INTERVAL_MS)
    }
  }

  private pushLiveUpdate(): void {
    this.liveUpdateTimer = undefined
    // The stream manager prunes a retired adapter without a terminal callback, so this timer can outlive it.
    if (!this.isAlive()) return
    // Best-effort streaming update; adapter chooses to throttle. Sanitize here — this is
    // the live delivery path that reaches the IM platform, so secrets (keys/tokens) must
    // be redacted before they leave.
    const text = sanitizeChannelOutputSilently(this.reply.read()).text.replace(INCOMPLETE_CITATION_MARKER_PATTERN, '')
    if (text === this.lastLiveText) return
    this.lastLiveText = text
    void this.adapter.onTextUpdate?.(this.platformChatId, text, this.responseOptions)?.catch(() => {})
  }

  private schedulePartialReply(): void {
    if (!this.partialRepliesEnabled || this.partialReplyTimer || this.partialReplyInFlight) return
    if (this.reply.readFinished().length <= this.sentText.length) return
    this.partialReplyTimer = setTimeout(() => this.sendPartialReply(), PARTIAL_REPLY_DELAY_MS)
  }

  private sendPartialReply(): void {
    this.partialReplyTimer = undefined
    if (!this.isAlive()) return
    const finished = this.reply.readFinished()
    if (!finished.startsWith(this.sentText)) return
    const text = sanitizeChannelOutput(finished.slice(this.sentText.length)).text.trim()
    if (!text) return
    this.partialReplyInFlight = this.deliverPartialReply(text, finished).finally(() => {
      this.partialReplyInFlight = undefined
      if (!this.settled) this.schedulePartialReply()
    })
  }

  /** An undelivered part stays out of `sentText`, so the terminal delivery still carries it. */
  private async deliverPartialReply(text: string, finished: string): Promise<void> {
    try {
      const sent = await this.adapter.sendPartialReply?.(this.platformChatId, text, this.responseOptions)
      if (sent) {
        this.sentText = finished
        this.partialReplyCount += 1
      }
      if (!sent || this.partialReplyCount >= MAX_PARTIAL_REPLIES) this.partialRepliesEnabled = false
    } catch (err) {
      this.partialRepliesEnabled = false
      logger.warn('Failed to deliver partial reply to channel', {
        channelId: this.adapter.channelId,
        chatId: this.platformChatId,
        err
      })
    }
  }

  /** The reply text the chat has not received; all of it when delivered text was later corrected. */
  private readUnsent(): string {
    const text = this.reply.read()
    return text.startsWith(this.sentText) ? text.slice(this.sentText.length) : text
  }

  private settle(): void {
    this.settled = true
    clearTimeout(this.liveUpdateTimer)
    clearTimeout(this.partialReplyTimer)
  }

  async onDone(result: StreamDoneResult): Promise<void> {
    await this.finish(result.status, result.finalMessage)
  }

  async onPaused(result: StreamPausedResult): Promise<void> {
    await this.finish('paused', result.finalMessage)
  }

  private async finish(status: 'success' | 'paused', message?: CherryUIMessage): Promise<void> {
    if (this.settled) return
    this.settle()
    if (message) this.reply.reset(message)
    // Keeps message order, and decides what is still unsent only once the last partial landed.
    await this.partialReplyInFlight
    const text = sanitizeChannelOutput(this.readUnsent()).text.trim()

    try {
      const handled = await this.completeStream(text, status)
      if (handled) return
      const stopped = status === 'paused' && (text || this.sentText) ? `_(${t('common.channel_stopped')})_` : ''
      const finalText = [text, stopped].filter(Boolean).join('\n\n')
      if (finalText) await this.deliver(finalText)
    } catch (err) {
      logger.error('Failed to deliver terminal message to channel', {
        channelId: this.adapter.channelId,
        chatId: this.platformChatId,
        err
      })
    }
  }

  async onError(result: StreamErrorResult): Promise<void> {
    if (this.settled) return
    this.settle()
    await this.partialReplyInFlight
    try {
      const error = sanitizeChannelOutput(result.error.message ?? t('common.channel_message_processing_error')).text
      const handled = await this.adapter.onStreamError(this.platformChatId, error, this.responseOptions)
      if (!handled) {
        await this.deliver(t('common.channel_error', { error }))
      }
    } catch (err) {
      logger.error('Failed to deliver error to channel', {
        channelId: this.adapter.channelId,
        chatId: this.platformChatId,
        err
      })
    }
  }

  isAlive(): boolean {
    return this.adapter.isStreamListenerAlive()
  }
}
