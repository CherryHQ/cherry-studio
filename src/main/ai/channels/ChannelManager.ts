import { application } from '@application'
import { agentChannelService as channelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { loggerService } from '@logger'
import { type CherryInternalEventPublisher, internalEventRegistry } from '@main/ai/mcp/events/internalEventRegistry'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import { t } from '@main/i18n'
import { isQrLoginChannel } from '@shared/data/api/schemas/agentChannels'
import type { ChannelConfig } from '@shared/data/types/channel'
import type { IpcEventName } from '@shared/ipc/schemas/ipcSchemas'
import type { EventPayload, WindowId } from '@shared/ipc/types'

import type { ChannelAdapter, ChannelCommandEvent, ChannelMessageEvent, ChannelQrLoginEvent } from './ChannelAdapter'
import { loadChannelAdapter } from './channelAdapterLoader'
import { ChannelLogBuffer } from './ChannelLogBuffer'
import { channelMessageHandler } from './ChannelMessageHandler'
import { ChannelRegistration } from './ChannelRegistration'
import { ChannelRuntime, type ChannelRuntimeDesired } from './ChannelRuntime'
import type { ChannelLogEntry, ChannelStatusEvent } from './types'
import { formatChannelError } from './utils'

const logger = loggerService.withContext('ChannelManager')

declare module '@main/ai/mcp/events/internalEventRegistry' {
  interface CherryInternalEventRegistry {
    'channel.connected': { channelId: string; agentId?: string; channelType?: string }
  }
}

type QrLogin = { owner: WindowId; requestId: string; dispose: () => void }

@Injectable('ChannelManager')
@ServicePhase(Phase.WhenReady)
@DependsOn(['WindowManager', 'FileManager', 'PowerService', 'VaultService'])
export class ChannelManager extends BaseService {
  readonly registration = new ChannelRegistration()
  private readonly runtimes = new Map<string, ChannelRuntime>()
  private readonly qrLogins = new Map<string, QrLogin>()
  private readonly channelLogs = new ChannelLogBuffer()
  private channelConnectedPublisher?: CherryInternalEventPublisher<{
    channelId: string
    agentId?: string
    channelType?: string
  }>
  private acceptingConnections = false

  protected override onInit(): void {
    this.channelConnectedPublisher = internalEventRegistry.registerEvent({
      name: 'channel.connected',
      title: 'Agent Channel Connected',
      description: 'Emitted when a configured external messaging channel enters a connected state.',
      delivery: ['push', 'poll'],
      defaultPollIntervalMs: 5_000
    })
    this.registerDisposable(this.channelConnectedPublisher)
  }

  protected async onReady(): Promise<void> {
    this.registerDisposable(application.get('PowerService').onResume(() => this.handleSystemResume()))
    this.registerDisposable(
      application.get('CacheService').subscribeSharedChange('network.online', (online, previous) => {
        if (online && previous === false) {
          for (const runtime of this.runtimes.values()) runtime.retryNow()
        }
      })
    )
    this.registerDisposable(
      agentService.onAgentUpdated(({ agentId, updates }) => {
        if (updates.localRuntime?.enabled !== undefined) this.reconcileAgent(agentId, !updates.localRuntime.enabled)
      })
    )
    await this.start()
  }

  protected async onStop(): Promise<void> {
    await this.stop()
  }

  pause(reason?: string): Disposable {
    return channelMessageHandler.pause(reason)
  }

  drainInFlight(opts: { timeoutMs: number }): Promise<{ stragglerIds: string[] }> {
    return channelMessageHandler.drainInFlight(opts)
  }

  listActiveWork(): Array<{ id: string; summary: string }> {
    return channelMessageHandler.listActiveWork()
  }

  async start(): Promise<void> {
    if (application.getExisting('VaultService')?.canAccessSecrets === false) return
    this.acceptingConnections = true
    let channels: ReturnType<typeof channelService.listChannels>
    try {
      channels = channelService.listChannels()
    } catch (error) {
      logger.error('Failed to list channels during startup', {
        error: error instanceof Error ? error.message : String(error)
      })
      return
    }

    for (const channel of channels) this.requestReconcile(channel.id)
    logger.info('Channel manager started', { channelCount: channels.length })
  }

  async stop(): Promise<void> {
    this.acceptingConnections = false
    this.registration.dispose()
    for (const [channelId, login] of this.qrLogins) {
      this.cancelQrLogin(login.owner, channelId, login.requestId)
    }
    logger.info('Stopping channel manager')
    const runtimes = [...this.runtimes.values()]
    for (const runtime of runtimes) runtime.requestReconcile()
    await Promise.allSettled(runtimes.map((runtime) => runtime.flush()))
    await Promise.allSettled(runtimes.map((runtime) => runtime.dispose()))
    this.runtimes.clear()
    logger.info('Channel manager stopped')
  }

  requestReconcile(channelId: string): void {
    this.getOrCreateRuntime(channelId).requestReconcile()
  }

  async reconcileChannel(channelId: string): Promise<void> {
    await this.getOrCreateRuntime(channelId).reconcile()
  }

  waitForQrAndReconcile(agentId: string, channelId: string, timeoutMs = 30_000): Promise<string> {
    const runtime = this.getOrCreateRuntime(channelId)
    const qrUrl = runtime.waitForQrUrl(agentId, timeoutMs)
    runtime.requestReconcile()
    return qrUrl
  }

  beginQrLogin(owner: WindowId | null, channelId: string, requestId: string): boolean {
    application.getExisting('VaultService')?.assertWritable()
    if (!owner || !this.acceptingConnections || this.qrLogins.has(channelId)) return false
    const channel = channelService.getChannelWithSecrets(channelId)
    const window = application.get('WindowManager').getWindow(owner)
    if (
      !window ||
      window.isDestroyed() ||
      !channel?.agentId ||
      channel.isActive ||
      !isQrLoginChannel(channel) ||
      !this.canConnectAgent(channel.agentId)
    ) {
      return false
    }
    const close = () => this.cancelQrLogin(owner, channelId, requestId)
    window.once('closed', close)
    this.qrLogins.set(channelId, { owner, requestId, dispose: () => window.removeListener('closed', close) })
    try {
      channelService.updateChannel(channelId, { isActive: true })
      this.requestReconcile(channelId)
      return true
    } catch (error) {
      this.finishQrLogin(channelId)
      throw error
    }
  }

  cancelQrLogin(owner: WindowId | null, channelId: string, requestId: string): void {
    const login = this.qrLogins.get(channelId)
    if (!login || login.owner !== owner || login.requestId !== requestId) return
    this.finishQrLogin(channelId)
    try {
      if (channelService.updateChannel(channelId, { isActive: false })) this.requestReconcile(channelId)
    } catch (error) {
      this.logRuntimeError(channelId, error)
    }
  }

  private finishQrLogin(channelId: string): void {
    const login = this.qrLogins.get(channelId)
    this.qrLogins.delete(channelId)
    login?.dispose()
  }

  private publishQrLogin(event: ChannelQrLoginEvent): void {
    const { channelId, url, status } = event.data
    const login = this.qrLogins.get(channelId)
    if (login) {
      if (status === 'confirmed') this.finishQrLogin(channelId)
      application.get('IpcApiService').send(login.owner, 'channel.qr_login.status', {
        channelId,
        requestId: login.requestId,
        url,
        status
      })
    } else if (event.type === 'wechat') {
      this.sendToRenderer('channel.wechat.qr_login', event.data)
    } else {
      this.sendToRenderer('channel.feishu.qr_login', { channelId, url, status, appId: event.data.appId })
    }
  }

  async removeChannel(channelId: string): Promise<void> {
    this.finishQrLogin(channelId)
    const runtime = this.runtimes.get(channelId)
    this.runtimes.delete(channelId)
    this.channelLogs.remove(channelId)
    if (runtime) {
      runtime.requestReconcile()
      await runtime.flush().catch((error) => this.logRuntimeError(channelId, error))
      await runtime.dispose()
    }
    application.get('CacheService').deleteShared(`channel.status.${channelId}`)
  }

  getAdapterStatuses(agentId: string): Array<{ channelId: string; connected: boolean }> {
    const result: Array<{ channelId: string; connected: boolean }> = []
    for (const [channelId, runtime] of this.runtimes) {
      const adapter = runtime.adapter
      if (adapter?.agentId === agentId) result.push({ channelId, connected: adapter.connected })
    }
    return result
  }

  getAgentAdapters(agentId: string): ChannelAdapter[] {
    return [...this.runtimes.values()]
      .map((runtime) => runtime.adapter)
      .filter((adapter): adapter is ChannelAdapter => adapter?.agentId === agentId)
  }

  getAdapter(channelId: string): ChannelAdapter | undefined {
    return this.runtimes.get(channelId)?.adapter
  }

  /** Managed QR attempts report only to their owner, never through legacy replay. */
  getLegacyPendingFeishuQr(channelId: string) {
    if (this.qrLogins.has(channelId)) return null
    const adapter = this.getAdapter(channelId)
    return adapter?.channelType === 'feishu' ? adapter.getPendingQrLogin() : null
  }

  getChannelLogs(channelId: string): ChannelLogEntry[] {
    return this.channelLogs.get(channelId)
  }

  private handleSystemResume(): void {
    for (const runtime of this.runtimes.values()) {
      if (!runtime.adapter?.handleSystemResume()) runtime.retryNow()
    }
  }

  private getOrCreateRuntime(channelId: string): ChannelRuntime {
    const existing = this.runtimes.get(channelId)
    if (existing) return existing

    const runtime = new ChannelRuntime(channelId, {
      readDesired: (id) => this.readDesired(id),
      loadAdapter: loadChannelAdapter,
      onMessage: (adapter, event) => this.handleMessage(adapter, event),
      onCommand: (adapter, event) => this.handleCommand(adapter, event),
      onCredentials: (agentId, id, credentials) => this.saveCredentials(agentId, id, credentials),
      onQrLogin: (event) => this.publishQrLogin(event),
      onDynamicChatId: (id, chatId) => this.persistDynamicChatId(id, chatId),
      onLog: (entry) => this.publishLog(entry),
      onStatus: (status) => this.publishStatus(status),
      onError: (id, error) => this.logRuntimeError(id, error)
    })
    this.runtimes.set(channelId, runtime)
    return runtime
  }

  private canConnectAgent(agentId: string): boolean {
    const agent = agentService.getAgent(agentId)
    return !!agent && (agent.type !== 'local' || agent.localRuntime?.enabled === true)
  }

  private readDesired(channelId: string): ChannelRuntimeDesired {
    if (!this.acceptingConnections || application.getExisting('VaultService')?.canAccessSecrets === false)
      return { kind: 'disconnected' }
    const channel = channelService.getChannelWithSecrets(channelId)
    if (!channel?.isActive || !channel.agentId) return { kind: 'disconnected' }
    if (!this.canConnectAgent(channel.agentId)) return { kind: 'disconnected' }
    return { kind: 'connected', channel, agentId: channel.agentId }
  }

  reconcileAgent(agentId: string, clearSessionTracker = false): void {
    if (clearSessionTracker) channelMessageHandler.clearSessionTracker(agentId)
    const channelIds = new Set<string>()
    for (const [channelId, runtime] of this.runtimes) {
      if (runtime.ownerAgentId === agentId) channelIds.add(channelId)
    }
    try {
      for (const channel of channelService.listChannels({ agentId })) channelIds.add(channel.id)
    } catch (error) {
      logger.warn('Failed to list Agent channels during lifecycle reconciliation', {
        agentId,
        error: error instanceof Error ? error.message : String(error)
      })
    }
    for (const channelId of channelIds) this.requestReconcile(channelId)
  }

  private handleMessage(adapter: ChannelAdapter, event: ChannelMessageEvent): void {
    if (channelMessageHandler.isWriteQuiesced) {
      logger.warn('Channel message dropped: intake is write-quiesced', {
        agentId: adapter.agentId,
        channelId: adapter.channelId
      })
      return
    }
    this.runtimes.get(adapter.channelId)?.trackDynamicChatId(adapter, event.chatId)
    channelMessageHandler.handleIncoming(adapter, event).catch((error) => {
      logger.error('Unhandled error in message handler', {
        agentId: adapter.agentId,
        channelId: adapter.channelId,
        error: error instanceof Error ? error.message : String(error)
      })
      adapter
        .sendMessage(event.chatId, t('common.channel_message_processing_error'), {
          replyToMessageId: event.messageId,
          ...(event.replyInThread && { replyInThread: true })
        })
        .catch(() => undefined)
    })
  }

  private handleCommand(adapter: ChannelAdapter, event: ChannelCommandEvent): void {
    if (channelMessageHandler.isWriteQuiesced) {
      logger.warn('Channel command dropped: intake is write-quiesced', {
        agentId: adapter.agentId,
        channelId: adapter.channelId
      })
      return
    }
    this.runtimes.get(adapter.channelId)?.trackDynamicChatId(adapter, event.chatId)
    channelMessageHandler.handleCommand(adapter, event).catch((error) => {
      logger.error('Unhandled error in command handler', {
        agentId: adapter.agentId,
        channelId: adapter.channelId,
        error: error instanceof Error ? error.message : String(error)
      })
      adapter
        .sendMessage(event.chatId, t('common.channel_command_processing_error'), {
          replyToMessageId: event.messageId,
          ...(event.replyInThread && { replyInThread: true })
        })
        .catch(() => undefined)
    })
  }

  private persistDynamicChatId(channelId: string, chatId: string): void {
    try {
      channelService.addActiveChatId(channelId, chatId)
    } catch (error) {
      logger.warn('Failed to persist activeChatId', {
        channelId,
        chatId,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private saveCredentials(agentId: string, channelId: string, credentials: { appId: string; appSecret: string }): void {
    try {
      const channel = channelService.getChannelWithSecrets(channelId)
      if (!channel || channel.agentId !== agentId) return
      const config = channel.config as ChannelConfig & Record<string, unknown>
      channelService.updateChannel(channelId, {
        config: { ...config, app_id: credentials.appId, app_secret: credentials.appSecret }
      })
      // Let the current adapter emit its confirmation before this revision is replaced.
      queueMicrotask(() => this.requestReconcile(channelId))
    } catch (error) {
      logger.error('Failed to save channel credentials', {
        agentId,
        channelId,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private publishLog(entry: ChannelLogEntry): void {
    this.channelLogs.append(entry.channelId, entry)
    this.sendToRenderer('channel.log', entry)
  }

  private publishStatus(status: ChannelStatusEvent): void {
    application.get('CacheService').setShared(`channel.status.${status.channelId}`, status)
    if (status.connected) {
      const runtime = this.runtimes.get(status.channelId)
      this.channelConnectedPublisher?.emit({
        channelId: status.channelId,
        ...(runtime?.ownerAgentId ? { agentId: runtime.ownerAgentId } : {}),
        ...(runtime?.adapter?.channelType ? { channelType: runtime.adapter.channelType } : {})
      })
    }
  }

  private sendToRenderer<E extends IpcEventName>(event: E, data: EventPayload<E>): void {
    application.get('IpcApiService').broadcastToType(WindowType.Main, event, data)
  }

  private logRuntimeError(channelId: string, error: unknown): void {
    logger.error('Channel runtime reconciliation failed', {
      channelId,
      ...formatChannelError(error)
    })
  }
}
