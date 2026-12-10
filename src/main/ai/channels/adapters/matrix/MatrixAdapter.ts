import { setTimeout as delay } from 'node:timers/promises'

import { LRUCache } from 'lru-cache'

import { t } from '@main/i18n'

import { ChannelAdapter, type ChannelAdapterConfig, type ChannelCommandEvent } from '../../ChannelAdapter'
import { isSlashCommand } from '../../constants'
import { isRoomEncrypted, MatrixClient, type MatrixRoom, roomEvents, splitMatrixText } from './MatrixClient'
import { matrixCredentialStore } from './MatrixCredentialStore'
import { MatrixClientError, matrixNetworkError } from './matrixErrors'

const MAX_GAP_PAGES = 10
const retryDelays = [1000, 2000, 5000, 10_000, 30_000, 60_000]

export class MatrixAdapter extends ChannelAdapter {
  private readonly homeserverUrl: string
  private readonly userId?: string
  private readonly roomId?: string
  private readonly seen = new LRUCache<string, true>({ max: 1000, ttl: 10 * 60_000 })
  private roomEligible = false
  private sendPermissionDenied = false
  private since?: string
  private session?: { client: MatrixClient; signal: AbortSignal; stop: AbortController }
  private pollLoopPromise?: Promise<void>
  private pollAbort?: AbortController

  constructor(config: ChannelAdapterConfig<'matrix'>) {
    super(config)
    const { homeserver_url, user_id, room_id } = config.channelConfig
    this.homeserverUrl = homeserver_url
    this.userId = user_id
    this.roomId = room_id
    this.notifyChatIds = this.roomId ? [this.roomId] : []
  }

  protected async performConnect(signal: AbortSignal): Promise<void> {
    if (!this.homeserverUrl || !this.userId || !this.roomId) {
      throw new MatrixClientError('CHANNEL_CONFIG_INVALID')
    }
    const { accessToken } = await matrixCredentialStore.load(this.channelId, {
      homeserverUrl: this.homeserverUrl,
      userId: this.userId
    })
    signal.throwIfAborted()
    const client = new MatrixClient(this.homeserverUrl, accessToken)
    const initial = await client.syncRoom(this.roomId, undefined, signal)
    signal.throwIfAborted()
    const room = initial.rooms?.join?.[this.roomId]
    this.establishBaseline(initial.next_batch, room)
    this.roomEligible = true
    this.notifyChatIds = [this.roomId]
    const stop = new AbortController()
    const sessionSignal = AbortSignal.any([signal, stop.signal])
    this.session = { client, signal: sessionSignal, stop }
    this.markConnected()
    this.pollLoopPromise = this.runSyncLoop(client, this.roomId, this.userId, sessionSignal)
  }

  private establishBaseline(cursor: string, room: MatrixRoom | undefined): void {
    if (!room) throw new MatrixClientError('MATRIX_ROOM_OPERATION_FAILED')
    if (isRoomEncrypted(room)) throw new MatrixClientError('MATRIX_ROOM_ENCRYPTED')
    for (const { event_id } of room.timeline?.events ?? []) {
      if (event_id) this.seen.set(event_id, true)
    }
    this.since = cursor
  }

  private assertRoomEligible(room: MatrixRoom | undefined, userId: string): void {
    if (isRoomEncrypted(room)) throw new MatrixClientError('MATRIX_ROOM_ENCRYPTED')
    if (
      roomEvents(room).some(
        (event) => event.type === 'm.room.member' && event.state_key === userId && event.content?.membership !== 'join'
      )
    ) {
      throw new MatrixClientError('MATRIX_ROOM_OPERATION_FAILED')
    }
  }

  private async recoverTimeline(client: MatrixClient, roomId: string, from: string, to: string, signal: AbortSignal) {
    const events: Awaited<ReturnType<MatrixClient['getRoomMessages']>>['chunk'] = []
    let cursor = from
    for (let pageIndex = 0; pageIndex < MAX_GAP_PAGES; pageIndex++) {
      const page = await client.getRoomMessages(roomId, cursor, to, signal)
      events.push(...page.chunk)
      if (!page.end || page.end === to || page.end === cursor) return events.reverse()
      cursor = page.end
    }
    this.emitLog('warn', t('common.matrix_gap_truncated'))
    return events.reverse()
  }

  private async runSyncLoop(client: MatrixClient, roomId: string, userId: string, signal: AbortSignal): Promise<void> {
    let failures = 0
    while (!signal.aborted) {
      const pollAbort = new AbortController()
      this.pollAbort = pollAbort
      try {
        const pollSignal = AbortSignal.any([signal, pollAbort.signal])
        const since = this.since
        const batch = await client.syncRoom(roomId, since, pollSignal)
        pollSignal.throwIfAborted()
        const room = batch.rooms?.join?.[roomId]
        if (since === undefined) {
          this.establishBaseline(batch.next_batch, room)
          this.markConnected()
          failures = 0
          continue
        }
        if (batch.rooms?.leave?.[roomId]) {
          throw new MatrixClientError('MATRIX_ROOM_OPERATION_FAILED')
        }
        this.assertRoomEligible(room, userId)
        const timeline = room?.timeline
        const gap =
          timeline?.limited && timeline.prev_batch
            ? await this.recoverTimeline(client, roomId, timeline.prev_batch, since, pollSignal)
            : []
        pollSignal.throwIfAborted()
        this.assertRoomEligible({ timeline: { events: gap } }, userId)
        if (!this.connected) this.markConnected()
        for (const event of [...gap, ...(timeline?.events ?? [])]) {
          pollSignal.throwIfAborted()
          const { sender, event_id: messageId, content } = event
          if (!messageId || this.seen.has(messageId)) continue
          this.seen.set(messageId, true)
          if (
            event.type !== 'm.room.message' ||
            !sender ||
            sender === userId ||
            content?.msgtype !== 'm.text' ||
            typeof content.body !== 'string' ||
            !content.body.trim()
          )
            continue
          const relation = content['m.relates_to'] as { rel_type?: string } | undefined
          if (relation?.rel_type === 'm.replace') continue
          const text = content.body.trim()
          const source = { chatId: roomId, userId: sender, userName: sender, messageId }
          if (isSlashCommand(text)) {
            const command = /^\/(\w+)/.exec(text)?.[1] as ChannelCommandEvent['command']
            if (command === 'whoami') {
              void this.sendMessage(roomId, roomId).catch(() => undefined)
            } else {
              this.emit('command', { ...source, command })
            }
          } else {
            this.emit('message', { ...source, text })
          }
        }
        pollSignal.throwIfAborted()
        this.since = batch.next_batch
        failures = 0
      } catch (error) {
        this.pollAbort = undefined
        if (signal.aborted) return
        if (pollAbort.signal.aborted) continue
        const failure = error instanceof MatrixClientError ? error : matrixNetworkError(error, [])
        if (!failure.retry) {
          this.stopDelivery(failure)
          return
        }
        this.markDisconnected(failure.message)
        const wait = failure.retryAfterMs ?? retryDelays[Math.min(failures++, retryDelays.length - 1)]
        await delay(wait, undefined, { signal }).catch(() => undefined)
      }
    }
  }

  private stopDelivery(error: MatrixClientError): void {
    this.roomEligible = false
    this.notifyChatIds = []
    this.session?.stop.abort(error)
    this.markDisconnected(error.message)
  }

  override isStreamListenerAlive(): boolean {
    return this.roomEligible && Boolean(this.session && !this.session.signal.aborted)
  }

  override handleSystemResume(): void {
    if (!this.isStreamListenerAlive()) return
    this.since = undefined
    if (this.connected) this.markDisconnected()
    this.pollAbort?.abort()
  }

  protected async performDisconnect(): Promise<void> {
    this.roomEligible = false
    this.session?.stop.abort()
    await this.pollLoopPromise
    this.pollLoopPromise = undefined
    this.pollAbort = undefined
    this.sendPermissionDenied = false
    this.session = undefined
    this.since = undefined
    this.seen.clear()
  }

  async sendMessage(chatId: string, text: string): Promise<void> {
    const session = this.session
    if (!this.roomEligible || chatId !== this.roomId || !session) {
      throw new MatrixClientError('MATRIX_ROOM_OPERATION_FAILED')
    }
    const assertConnected = () => {
      session.signal.throwIfAborted()
      if (!this.connected) throw new MatrixClientError('MATRIX_HOMESERVER_UNREACHABLE')
    }
    const checkEncryption = async () => {
      try {
        await session.client.assertRoomUnencrypted(chatId, session.signal)
      } catch (error) {
        if (
          !session.signal.aborted &&
          error instanceof MatrixClientError &&
          (error.code === 'MATRIX_ROOM_ENCRYPTED' ||
            error.code === 'MATRIX_ROOM_OPERATION_FAILED' ||
            error.code === 'MATRIX_AUTH_FAILED')
        ) {
          this.stopDelivery(error)
        }
        throw error
      }
    }
    try {
      for (const chunk of splitMatrixText(text)) {
        await session.client.sendText(chatId, chunk, session.signal, { assertConnected, checkEncryption })
      }
      if (this.sendPermissionDenied && this.connected) {
        this.sendPermissionDenied = false
        this.markConnected()
      }
    } catch (error) {
      if (!session.signal.aborted && error instanceof MatrixClientError) {
        if (error.code === 'MATRIX_AUTH_FAILED') this.stopDelivery(error)
        if (error.code === 'MATRIX_ROOM_PERMISSION_DENIED' && this.connected) {
          this.sendPermissionDenied = true
          this.emit('statusChange', { channelId: this.channelId, connected: true, error: error.message })
        }
      }
      throw error
    }
  }

  async sendTypingIndicator(): Promise<void> {}
}

export function createMatrixAdapter(config: ChannelAdapterConfig<'matrix'>): MatrixAdapter {
  return new MatrixAdapter(config)
}
