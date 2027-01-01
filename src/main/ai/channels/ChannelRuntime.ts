import { createLatestReconciler, type LatestReconciler } from '@main/core/concurrency/latestReconciler'
import { computeBackoff } from '@main/core/job/runtime/backoff'
import { t } from '@main/i18n'
import type { AgentChannelEntity } from '@shared/data/api/schemas/agentChannels'

import {
  type ChannelAdapter,
  type ChannelCommandEvent,
  channelFailureRecovery,
  type ChannelMessageEvent,
  type ChannelQrLoginEvent,
  type ChannelReconnectMode,
  type ChannelRecovery
} from './ChannelAdapter'
import type { ChannelAdapterLoader } from './channelAdapterLoader'
import type { ChannelLogEntry, ChannelStatusEvent } from './types'
import { formatChannelError } from './utils'

const FAST_RETRY_POLICY = {
  maxAttempts: 10,
  backoff: 'exponential',
  baseDelayMs: 1_000,
  maxDelayMs: 60_000
} as const
const STABLE_CONNECTION_MS = 30_000
const RETRY_ATTENTION_AFTER_MS = 2 * 60 * 60_000

function retryDelayMs(failures: number): number {
  if (failures >= FAST_RETRY_POLICY.maxAttempts) return Math.round((10 + Math.random() * 2) * 60_000)
  return Math.round(computeBackoff(FAST_RETRY_POLICY, failures) * (1 - Math.random() * 0.1))
}

export type ChannelRuntimeDesired =
  | { kind: 'disconnected' }
  | { kind: 'connected'; channel: AgentChannelEntity; agentId: string }

type ChannelRuntimeTarget = ChannelRuntimeDesired & { revision: number }

export interface ChannelRuntimeHooks {
  readDesired: (channelId: string) => ChannelRuntimeDesired
  loadAdapter: ChannelAdapterLoader
  onMessage: (adapter: ChannelAdapter, event: ChannelMessageEvent) => void
  onCommand: (adapter: ChannelAdapter, event: ChannelCommandEvent) => void
  onCredentials: (agentId: string, channelId: string, credentials: { appId: string; appSecret: string }) => void
  onQrLogin: (event: ChannelQrLoginEvent) => void
  onDynamicChatId: (channelId: string, chatId: string) => void
  onLog: (entry: ChannelLogEntry) => void
  onStatus: (status: ChannelStatusEvent) => void
  onError: (channelId: string, error: unknown) => void
}

interface AdapterOwnership {
  adapter: ChannelAdapter
  revision: number
  dynamicChatIds: boolean
  retired: boolean
  stableAt?: number
}

interface QrWaiter {
  agentId: string
  resolve: (url: string) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class ChannelRuntime {
  private readonly reconciler: LatestReconciler
  private requestedRevision = 0
  private appliedRevision = -1
  private ownership?: AdapterOwnership
  private qrWaiter?: QrWaiter
  private lastAgentId?: string
  private attempt?: 'requested' | 'connecting' | 'retry-on-failure'
  private retry?: { failures: number; since: number; timer?: ReturnType<typeof setTimeout> }
  private disposePromise?: Promise<void>

  constructor(
    readonly channelId: string,
    private readonly hooks: ChannelRuntimeHooks
  ) {
    this.reconciler = createLatestReconciler<ChannelRuntimeTarget>({
      name: `channel:${channelId}`,
      getSnapshot: () => {
        const desired = this.hooks.readDesired(channelId)
        if (desired.kind === 'connected') this.lastAgentId = desired.agentId
        return { ...desired, revision: this.requestedRevision }
      },
      isSettled: (target) => this.isSettled(target),
      apply: (target) => this.apply(target),
      onError: (error, target) => {
        // A failed intent read consumes a queued retry. A convergence read leaves a pending handshake alone.
        if (this.attempt && (target || this.attempt === 'requested')) {
          if (!target) this.attempt = undefined
          const mode = this.adapter ? 'resume' : 'restart'
          this.handleFailure(channelFailureRecovery(error, mode), formatChannelError(error).error)
        }
        this.hooks.onError(channelId, error)
      }
    })
  }

  get adapter(): ChannelAdapter | undefined {
    return this.ownership && this.isCurrent(this.ownership) ? this.ownership.adapter : undefined
  }

  get ownerAgentId(): string | undefined {
    return this.ownership?.adapter.agentId ?? this.lastAgentId
  }

  retryNow(): void {
    if (this.reconciler.isDisposed) return
    if (this.retry?.timer) {
      this.clearRetryTimer()
      this.attempt = 'requested'
      this.reconciler.request()
    } else if (this.attempt === 'connecting') {
      this.attempt = 'retry-on-failure'
    }
  }

  requestReconcile(): void {
    if (this.reconciler.isDisposed) return
    this.resetRecovery()
    const previousRevision = this.requestedRevision++
    if (this.ownership?.revision === previousRevision) {
      this.ownership.adapter.abortConnect()
      this.hooks.onStatus({ channelId: this.channelId, connected: false })
    }
    this.reconciler.request()
  }

  async reconcile(): Promise<void> {
    this.requestReconcile()
    await this.flush()
  }

  async flush(): Promise<void> {
    await this.reconciler.flush()
    const error = this.reconciler.getLastError()
    if (error) throw error
  }

  waitForQrUrl(agentId: string, timeoutMs: number): Promise<string> {
    this.cancelQrWaiter(new Error('QR wait superseded'))
    if (this.reconciler.isDisposed) return Promise.reject(new Error('Channel runtime disposed'))
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.qrWaiter?.timer === timer) this.qrWaiter = undefined
        reject(new Error('Timed out waiting for QR code'))
      }, timeoutMs)
      timer.unref?.()
      this.qrWaiter = { agentId, resolve, reject, timer }
    })
  }

  trackDynamicChatId(adapter: ChannelAdapter, chatId: string): void {
    const ownership = this.ownership
    if (!ownership || ownership.adapter !== adapter || !this.isCurrent(ownership)) return
    this.trackChatId(ownership, chatId)
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.performDispose()
    return this.disposePromise
  }

  private async performDispose(): Promise<void> {
    this.resetRecovery()
    this.cancelQrWaiter(new Error('Channel runtime disposed'))
    this.requestedRevision++
    this.reconciler.dispose()
    this.ownership?.adapter.abortConnect()
    await this.reconciler.flush()
    if (this.ownership) await this.disconnectOwnership(this.ownership)
  }

  private isSettled(target: ChannelRuntimeTarget): boolean {
    if (this.appliedRevision !== target.revision || this.attempt === 'requested') return false
    if (target.kind === 'disconnected') return !this.ownership && !this.retry
    return this.ownership?.revision === target.revision
  }

  private isStaleAttempt(revision: number): boolean {
    return this.reconciler.isDisposed || revision !== this.requestedRevision
  }

  private async apply(target: ChannelRuntimeTarget): Promise<void> {
    const current = this.ownership
    if (target.kind === 'disconnected') {
      this.resetRecovery()
      if (current) await this.disconnectOwnership(current)
      else this.hooks.onStatus({ channelId: this.channelId, connected: false })
      this.appliedRevision = target.revision
      return
    }

    // One attempt spans teardown and loading, and may outlive connect() until protocol readiness.
    this.attempt = 'connecting'
    if (current && this.isCurrent(current) && current.adapter.agentId === target.agentId) {
      return this.connect(current, 'resume')
    }

    if (current) await this.disconnectOwnership(current)
    if (this.isStaleAttempt(target.revision)) return
    const adapter = await this.hooks.loadAdapter(target.channel, target.agentId)
    if (this.isStaleAttempt(target.revision)) {
      await adapter.disconnect().catch(() => undefined)
      return
    }

    const ownership: AdapterOwnership = {
      adapter,
      revision: target.revision,
      dynamicChatIds: adapter.notifyChatIds.length === 0,
      retired: false
    }
    if (ownership.dynamicChatIds) adapter.notifyChatIds = [...(target.channel.activeChatIds ?? [])]
    this.bindAdapterEvents(ownership)
    this.ownership = ownership
    if (!this.retry) this.hooks.onStatus({ channelId: this.channelId, connected: adapter.connected })
    if (this.isStaleAttempt(target.revision)) return this.disconnectOwnership(ownership)

    await this.connect(ownership, 'restart')
  }

  private async connect(ownership: AdapterOwnership, mode: ChannelReconnectMode): Promise<void> {
    const { adapter, revision } = ownership
    try {
      if (mode === 'resume') await adapter.reconnect()
      else await adapter.connect()
    } catch (error) {
      if (mode === 'restart' || this.isStaleAttempt(revision)) await this.disconnectOwnership(ownership)
      if (this.isStaleAttempt(revision)) return
      throw error
    }

    if (this.isStaleAttempt(revision)) return this.disconnectOwnership(ownership)
    this.appliedRevision = revision
  }

  private handleFailure(recovery: ChannelRecovery, error?: string): void {
    if (this.ownership && recovery !== 'resume') this.ownership.retired = true
    if (recovery === 'manual') {
      this.resetRecovery()
      this.hooks.onStatus({ channelId: this.channelId, connected: false, error })
      return
    }
    // A later loss can retire the adapter without postponing a retry already due.
    if (this.retry?.timer || this.attempt === 'requested') return
    const retryImmediately = this.attempt === 'retry-on-failure'
    this.attempt = undefined
    const now = Date.now()
    this.retry ??= { failures: 0, since: now }
    this.retry.failures++
    const delayMs = retryImmediately ? 0 : retryDelayMs(this.retry.failures)
    this.retry.timer = setTimeout(() => this.retryNow(), delayMs)
    this.retry.timer.unref?.()

    const message =
      now - this.retry.since >= RETRY_ATTENTION_AFTER_MS
        ? t('common.channel_retry_attention', { error: error ?? '' })
        : error
    this.hooks.onStatus({ channelId: this.channelId, connected: false, error: message })
  }

  private resetRecovery(): void {
    this.clearRetryTimer()
    this.attempt = undefined
    this.retry = undefined
  }

  private clearRetryTimer(): void {
    if (!this.retry?.timer) return
    clearTimeout(this.retry.timer)
    this.retry.timer = undefined
  }

  private bindAdapterEvents(ownership: AdapterOwnership): void {
    const { adapter } = ownership
    adapter.on('message', (event) => {
      if (!this.isCurrent(ownership)) return
      this.hooks.onMessage(adapter, event)
    })
    adapter.on('command', (event) => {
      if (!this.isCurrent(ownership)) return
      this.hooks.onCommand(adapter, event)
    })
    adapter.on('qr', (url) => {
      if (!this.isCurrent(ownership)) return
      const waiter = this.qrWaiter
      if (!waiter || waiter.agentId !== adapter.agentId) return
      clearTimeout(waiter.timer)
      this.qrWaiter = undefined
      waiter.resolve(url)
    })
    adapter.on('credentials', (credentials) => {
      if (!this.isCurrent(ownership)) return
      this.hooks.onCredentials(adapter.agentId, this.channelId, credentials)
    })
    adapter.on('qrLogin', (event: ChannelQrLoginEvent) => {
      if (this.isCurrent(ownership)) this.hooks.onQrLogin(event)
    })
    adapter.on('log', (entry) => {
      if (this.isCurrent(ownership)) this.hooks.onLog(entry)
    })
    adapter.on('statusChange', (status, options) => {
      if (!this.isCurrent(ownership)) return
      if (status.connected) {
        this.attempt = undefined
        this.clearRetryTimer()
        ownership.stableAt ??= Date.now() + STABLE_CONNECTION_MS
      } else {
        // Check stability on loss so short-lived handshakes cannot reset the backoff.
        if (ownership.stableAt !== undefined && Date.now() >= ownership.stableAt) this.retry = undefined
        ownership.stableAt = undefined
        if (options?.recovery) return this.handleFailure(options.recovery, status.error)
        if (this.attempt && this.retry) return
      }
      this.hooks.onStatus(status)
    })
  }

  private trackChatId(ownership: AdapterOwnership, chatId: string): void {
    if (!ownership.dynamicChatIds || ownership.adapter.notifyChatIds.includes(chatId)) return
    ownership.adapter.notifyChatIds.push(chatId)
    this.hooks.onDynamicChatId(this.channelId, chatId)
  }

  private isCurrent(ownership: AdapterOwnership): boolean {
    return this.ownership === ownership && !ownership.retired && !this.isStaleAttempt(ownership.revision)
  }

  private async disconnectOwnership(ownership: AdapterOwnership): Promise<void> {
    ownership.retired = true
    let disconnected = false
    try {
      await ownership.adapter.disconnect()
      disconnected = true
    } catch (error) {
      if (!this.reconciler.isDisposed) throw error
      this.hooks.onError(this.channelId, error)
    } finally {
      if (disconnected || this.reconciler.isDisposed) {
        if (this.ownership === ownership) this.ownership = undefined
        ownership.adapter.removeAllListeners()
      }
      if (!this.attempt || !this.retry) this.hooks.onStatus({ channelId: this.channelId, connected: false })
    }
  }

  private cancelQrWaiter(error: Error): void {
    const waiter = this.qrWaiter
    if (!waiter) return
    clearTimeout(waiter.timer)
    this.qrWaiter = undefined
    waiter.reject(error)
  }
}
