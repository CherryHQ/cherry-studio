import { EventEmitter } from 'node:events'

import { defaultServiceInstances } from '@test-mocks/main/application'
import { MockMainCacheServiceExport } from '@test-mocks/main/CacheService'
import type { BrowserWindow } from 'electron'
import type { HttpError as GrammyHttpError } from 'grammy'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentChannelService as channelService } from '@data/services/AgentChannelService'
import { BaseService, Emitter, Injectable, ServiceContainer } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import { t } from '@main/i18n'

import { ChannelAdapter, type ChannelAdapterConfig } from '../ChannelAdapter'
import { loadChannelAdapter } from '../channelAdapterLoader'
import { ChannelManager } from '../ChannelManager'
import { channelMessageHandler } from '../ChannelMessageHandler'

const mocks = vi.hoisted(() => ({
  getAgent: vi.fn(),
  onAgentUpdated: vi.fn(),
  resumeListeners: new Set<() => void>(),
  onResume: vi.fn((listener: () => void) => {
    mocks.resumeListeners.add(listener)
    return { dispose: () => mocks.resumeListeners.delete(listener) }
  })
}))

vi.mock('../channelAdapterLoader', () => ({ loadChannelAdapter: vi.fn() }))

@Injectable('WindowManager')
class TestWindowManager {
  constructor() {
    Object.assign(this, defaultServiceInstances.WindowManager)
  }
}

@Injectable('FileManager')
class TestFileManager {
  constructor() {
    Object.assign(this, defaultServiceInstances.FileManager)
  }
}
@Injectable('VaultService')
class TestVaultService extends BaseService {}

@Injectable('PowerService')
class TestPowerService {}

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

vi.mock('@data/services/AgentService', () => ({
  agentService: {
    getAgent: mocks.getAgent,
    onAgentUpdated: mocks.onAgentUpdated
  }
}))

vi.mock('@data/services/AgentChannelService', () => ({
  agentChannelService: {
    listChannels: vi.fn().mockReturnValue([]),
    getChannelWithSecrets: vi.fn(),
    updateChannel: vi.fn(),
    addActiveChatId: vi.fn()
  }
}))

vi.mock('../ChannelMessageHandler', () => ({
  channelMessageHandler: {
    isWriteQuiesced: false,
    handleIncoming: vi.fn().mockResolvedValue(undefined),
    handleCommand: vi.fn().mockResolvedValue(undefined),
    clearSessionTracker: vi.fn(),
    pause: vi.fn(),
    drainInFlight: vi.fn(),
    listActiveWork: vi.fn()
  }
}))

class MockAdapter extends ChannelAdapter {
  connect = vi.fn().mockResolvedValue(undefined)
  disconnect = vi.fn().mockResolvedValue(undefined)
  sendMessage = vi.fn().mockResolvedValue(undefined)
  sendTypingIndicator = vi.fn().mockResolvedValue(undefined)
  handleSystemResume = vi.fn()

  protected async performConnect(): Promise<void> {}
  protected async performDisconnect(): Promise<void> {}

  constructor(config: ChannelAdapterConfig) {
    super(config)
  }
}

describe('ChannelManager', () => {
  let rows: any[]
  let adapters: MockAdapter[]
  let manager: ChannelManager
  let qrOnConnect: string | undefined

  const makeChannel = (overrides: Record<string, unknown> = {}) => ({
    id: 'ch-1',
    type: 'telegram' as const,
    name: 'Test',
    agentId: 'agent-1',
    sessionId: null,
    workspace: { type: 'system' as const },
    config: { bot_token: 'token', allowed_chat_ids: [] },
    isActive: true,
    activeChatIds: [],
    permissionMode: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides
  })

  beforeEach(() => {
    BaseService.resetInstances()
    ServiceContainer.reset()
    vi.clearAllMocks()
    mocks.getAgent.mockReturnValue({ type: 'pi-durable' })
    mocks.onAgentUpdated.mockReturnValue({ dispose: vi.fn() })
    mocks.resumeListeners.clear()
    vi.mocked(application.get).mockImplementation((name: string) => {
      if (name === 'PowerService') return { onResume: mocks.onResume } as never
      if (name in defaultServiceInstances) {
        return defaultServiceInstances[name as keyof typeof defaultServiceInstances] as never
      }
      throw new Error(`Unexpected application.get(${name})`)
    })
    rows = []
    adapters = []
    qrOnConnect = undefined
    vi.mocked(channelService.listChannels).mockImplementation((filters) =>
      filters?.agentId ? rows.filter((row) => row.agentId === filters.agentId) : rows
    )
    vi.mocked(channelService.getChannelWithSecrets).mockImplementation(
      (channelId) => rows.find((row) => row.id === channelId) ?? null
    )
    vi.mocked(loadChannelAdapter).mockImplementation(async (channel, agentId) => {
      const adapter = new MockAdapter({
        channelId: channel.id,
        channelType: channel.type,
        agentId,
        channelConfig: channel.config
      })
      adapter.connect.mockImplementation(async () => {
        if (qrOnConnect) adapter.emit('qr', qrOnConnect)
      })
      adapters.push(adapter)
      return adapter
    })
    const container = ServiceContainer.getInstance()
    container.register(TestWindowManager)
    container.register(TestFileManager)
    container.register(TestPowerService)
    container.register(TestVaultService)
    container.register(ChannelManager)
    manager = container.get(ChannelManager)
  })

  afterEach(async () => {
    if (manager && !manager.isStopped) await manager._doStop()
    BaseService.resetInstances()
    ServiceContainer.reset()
  })

  it('keeps saved channels offline when the vault is locked at startup', async () => {
    const vault = { canAccessSecrets: false }
    const existing = vi
      .spyOn(application, 'getExisting')
      .mockImplementation((name) => (name === 'VaultService' ? (vault as never) : undefined))
    try {
      rows = [makeChannel({ isActive: true })]
      await manager._doInit()
      expect(loadChannelAdapter).not.toHaveBeenCalled()
    } finally {
      existing.mockRestore()
    }
  })

  it('does not activate a QR channel while its local runtime is disabled', async () => {
    const window = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    vi.mocked(application.get('WindowManager').getWindow).mockReturnValueOnce(window as unknown as BrowserWindow)
    rows = [makeChannel({ type: 'wechat', config: { token_path: '', allowed_chat_ids: [] }, isActive: false })]
    mocks.getAgent.mockReturnValue({ type: 'local', localRuntime: { enabled: false } })
    await manager.start()

    expect(manager.beginQrLogin('first-window', 'ch-1', 'first-attempt')).toBe(false)
    expect(channelService.updateChannel).not.toHaveBeenCalled()
    expect(window.listenerCount('closed')).toBe(0)
  })

  it('routes each QR attempt to its sole owner and ignores other windows and stale cancellations', async () => {
    const window = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    vi.mocked(application.get('WindowManager').getWindow).mockReturnValueOnce(window as unknown as BrowserWindow)
    rows = [makeChannel({ type: 'wechat', config: { token_path: '', allowed_chat_ids: [] }, isActive: false })]
    vi.mocked(channelService.updateChannel).mockImplementation((_id, updates) => {
      rows[0] = { ...rows[0], ...updates }
      return rows[0]
    })
    await manager.start()
    const send = application.get('IpcApiService').send
    const showCode = (adapter: MockAdapter, status: 'pending' | 'confirmed') => {
      adapter.emit('qrLogin', { type: 'wechat', data: { channelId: 'ch-1', url: 'qr', status } })
    }

    expect(manager.beginQrLogin('first-window', 'ch-1', 'first-attempt')).toBe(true)
    expect(manager.beginQrLogin('second-window', 'ch-1', 'another-attempt')).toBe(false)
    manager.cancelQrLogin('second-window', 'ch-1', 'first-attempt')
    expect(rows[0].isActive).toBe(true)
    await vi.waitFor(() => expect(manager.getAdapter('ch-1')).toBeDefined())
    showCode(adapters[0], 'pending')
    expect(send).toHaveBeenCalledExactlyOnceWith('first-window', 'channel.qr_login.status', {
      channelId: 'ch-1',
      requestId: 'first-attempt',
      url: 'qr',
      status: 'pending'
    })

    window.emit('closed')
    expect(rows[0].isActive).toBe(false)
    vi.mocked(application.get('WindowManager').getWindow).mockReturnValueOnce(window as unknown as BrowserWindow)
    expect(manager.beginQrLogin('second-window', 'ch-1', 'second-attempt')).toBe(true)
    manager.cancelQrLogin('second-window', 'ch-1', 'first-attempt')
    showCode(adapters[0], 'confirmed')
    expect(rows[0].isActive).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(adapters).toHaveLength(2))
    showCode(adapters[1], 'confirmed')
    expect(send).toHaveBeenLastCalledWith('second-window', 'channel.qr_login.status', {
      channelId: 'ch-1',
      requestId: 'second-attempt',
      url: 'qr',
      status: 'confirmed'
    })
    manager.cancelQrLogin('second-window', 'ch-1', 'second-attempt')
    expect(rows[0].isActive).toBe(true)
    expect(window.listenerCount('closed')).toBe(0)
  })

  it('suppresses legacy Feishu replay while a managed login owns the channel', async () => {
    const window = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    vi.mocked(application.get('WindowManager').getWindow).mockReturnValueOnce(window as unknown as BrowserWindow)
    rows = [makeChannel({ type: 'feishu', config: {}, isActive: false })]
    vi.mocked(channelService.updateChannel).mockImplementation((_id, updates) => {
      rows[0] = { ...rows[0], ...updates }
      return rows[0]
    })
    await manager.start()
    expect(manager.beginQrLogin('first-window', 'ch-1', 'attempt')).toBe(true)
    await vi.waitFor(() => expect(manager.getAdapter('ch-1')).toBeDefined())
    const pending = { url: 'https://example.com/qr', expiresAt: Date.now() + 60_000 }
    const read = vi.fn(() => pending)
    Object.assign(adapters[0], { getPendingQrLogin: read })
    expect(manager.getLegacyPendingFeishuQr('ch-1')).toBeNull()
    expect(read).not.toHaveBeenCalled()
    adapters[0].emit('qrLogin', { type: 'feishu', data: { channelId: 'ch-1', url: pending.url, status: 'confirmed' } })
    expect(manager.getLegacyPendingFeishuQr('ch-1')).toEqual(pending)
    expect(read).toHaveBeenCalledOnce()
  })

  it('publishes unclaimed Feishu QR confirmations without credentials', async () => {
    rows = [makeChannel({ type: 'feishu', config: {} })]
    await manager.start()
    await vi.waitFor(() => expect(manager.getAdapter('ch-1')).toBeDefined())

    const data = { channelId: 'ch-1', status: 'confirmed', url: '', appId: 'app-id', appSecret: 'app-secret' } as const
    adapters[0].emit('qrLogin', { type: 'feishu', data })

    expect(application.get('IpcApiService').broadcastToType).toHaveBeenCalledWith(
      WindowType.Main,
      'channel.feishu.qr_login',
      { channelId: data.channelId, status: data.status, url: data.url, appId: data.appId }
    )
  })

  it('connects only when both channel intent and Agent lifecycle are active', async () => {
    rows = [makeChannel(), makeChannel({ id: 'ch-paused', isActive: false })]
    mocks.getAgent.mockImplementation((agentId) => (agentId === 'agent-1' ? { type: 'pi-durable' } : null))

    await manager.start()
    await vi.waitFor(() => expect(adapters).toHaveLength(1))

    expect(adapters[0].channelId).toBe('ch-1')
    expect(adapters[0].connect).toHaveBeenCalledOnce()
  })

  it('follows effective local runtime availability without turning on manually paused channels', async () => {
    const updates = new Emitter<{ agentId: string; updates: { localRuntime: { enabled: boolean } } }>()
    mocks.onAgentUpdated.mockImplementation(updates.event)
    const setEnabled = (enabled: boolean) => {
      mocks.getAgent.mockReturnValue({ type: 'local', localRuntime: { enabled } })
      updates.fire({ agentId: 'agent-1', updates: { localRuntime: { enabled } } })
    }
    rows = [makeChannel(), makeChannel({ id: 'ch-paused', isActive: false })]
    setEnabled(false)
    await manager._doInit()
    await manager.reconcileChannel('ch-1')
    expect(adapters).toHaveLength(0)

    setEnabled(true)
    await vi.waitFor(() => expect(adapters).toHaveLength(1))
    expect(adapters[0].channelId).toBe('ch-1')
    setEnabled(false)
    await vi.waitFor(() => expect(adapters[0].disconnect).toHaveBeenCalledOnce())
    expect(channelService.updateChannel).not.toHaveBeenCalled()
    setEnabled(true)
    await vi.waitFor(() => expect(adapters).toHaveLength(2))
    expect(adapters[1].channelId).toBe('ch-1')
    updates.dispose()
  })

  it('forwards system resume to active adapters and unregisters on stop', async () => {
    rows = [makeChannel()]
    await manager._doInit()
    await vi.waitFor(() => expect(adapters).toHaveLength(1))
    adapters[0].emit('statusChange', { channelId: 'ch-1', connected: true })

    expect(mocks.resumeListeners.size).toBe(1)
    for (const listener of mocks.resumeListeners) listener()
    expect(adapters[0].handleSystemResume).toHaveBeenCalledOnce()

    await manager._doStop()
    expect(mocks.resumeListeners.size).toBe(0)
  })

  it('wakes Telegram during polling startup and waits for the old poll before restarting', async () => {
    const { loadChannelAdapter: loadRealAdapter } = await vi.importActual<{
      loadChannelAdapter: typeof loadChannelAdapter
    }>('../channelAdapterLoader')
    vi.mocked(loadChannelAdapter).mockImplementation(loadRealAdapter)
    rows = [makeChannel()]
    const startup = Promise.withResolvers<Response>()
    const registrations: AbortSignal[] = []
    const ok = (result: unknown) => Response.json({ ok: true, result })
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/getMe')) return ok({ id: 1, is_bot: true, first_name: 'Test', username: 'test_bot' })
      if (url.endsWith('/deleteWebhook')) {
        registrations.push(init.signal!)
        if (registrations.length === 1) return startup.promise
      }
      if (url.endsWith('/getUpdates')) {
        if (!JSON.parse(String(init.body)).timeout) return ok([])
        return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('stopped'))))
      }
      return ok(true)
    })
    try {
      await manager._doInit()
      await vi.waitFor(() => expect(registrations).toHaveLength(1))
      expect(manager.getAdapter('ch-1')?.connected).toBe(false)
      expect(registrations[0].aborted).toBe(false)
      for (const listener of mocks.resumeListeners) {
        listener()
        listener()
      }
      expect(registrations[0].aborted).toBe(true)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(registrations).toHaveLength(1)
      startup.resolve(ok(true))
      await vi.waitFor(() => expect(manager.getAdapter('ch-1')?.connected).toBe(true))
      expect(registrations).toHaveLength(2)
      expect(loadChannelAdapter).toHaveBeenCalledOnce()
    } finally {
      startup.resolve(ok(true))
      await manager._doStop()
      vi.unstubAllGlobals()
    }
  })

  function simulateOutage() {
    rows = [makeChannel()]
    const connect = vi.fn().mockRejectedValue(new Error('offline'))
    vi.mocked(loadChannelAdapter).mockImplementation(async (channel, agentId) => {
      const adapter = new MockAdapter({
        channelId: channel.id,
        channelType: channel.type,
        agentId,
        channelConfig: channel.config
      })
      adapter.connect = connect
      return adapter
    })
    return connect
  }

  it.each([
    { signal: 'network', failures: 9 },
    { signal: 'wake', failures: 10 }
  ])('advances one pending retry on $signal without resetting backoff', async ({ signal, failures }) => {
    vi.useFakeTimers()
    try {
      const connect = simulateOutage()
      const cache = MockMainCacheServiceExport.cacheService
      await manager._doInit()
      await vi.advanceTimersByTimeAsync(0)
      for (let i = 1; i < failures; i++) await vi.advanceTimersToNextTimerAsync()
      expect(connect).toHaveBeenCalledTimes(failures)
      expect(rows[0].isActive).toBe(true)
      expect(cache.getShared('channel.status.ch-1')).toMatchObject({ connected: false, error: 'offline' })

      const online = cache.subscribeSharedChange.mock.calls.find(([key]) => key === 'network.online')![1]
      online(true, true, 'network.online')
      online(false, true, 'network.online')
      await vi.advanceTimersByTimeAsync(0)
      expect(connect).toHaveBeenCalledTimes(failures)
      for (let i = 0; i < 2; i++) {
        if (signal === 'network') {
          online(true, false, 'network.online')
        } else {
          for (const listener of mocks.resumeListeners) listener()
        }
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(connect).toHaveBeenCalledTimes(failures + 1)

      connect.mockResolvedValue(undefined)
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1)
      expect(connect).toHaveBeenCalledTimes(failures + 1)
      await vi.advanceTimersByTimeAsync(2 * 60_000 + 1)
      expect(connect).toHaveBeenCalledTimes(failures + 2)
      online(true, false, 'network.online')
      await vi.advanceTimersByTimeAsync(12 * 60_000)
      expect(connect).toHaveBeenCalledTimes(failures + 2)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['network', 'wake'])(
    'remembers one %s signal during a slow retry until that attempt fails',
    async (signal) => {
      vi.useFakeTimers()
      const attempt = Promise.withResolvers<void>()
      try {
        const connect = simulateOutage()
        await manager._doInit()
        await vi.advanceTimersByTimeAsync(5 * 60_000)
        expect(connect).toHaveBeenCalledTimes(10)
        connect.mockReturnValueOnce(attempt.promise)
        await vi.advanceTimersToNextTimerAsync()
        const cache = MockMainCacheServiceExport.cacheService
        const online = cache.subscribeSharedChange.mock.calls.find(([key]) => key === 'network.online')![1]
        for (let i = 0; i < 2; i++) {
          if (signal === 'network') {
            online(true, false, 'network.online')
          } else {
            for (const listener of mocks.resumeListeners) listener()
          }
        }
        await vi.advanceTimersByTimeAsync(1)
        expect(connect).toHaveBeenCalledTimes(11)

        attempt.reject(new Error('stale request'))
        await vi.advanceTimersByTimeAsync(1)
        expect(connect).toHaveBeenCalledTimes(12)
        await vi.advanceTimersByTimeAsync(9 * 60_000)
        expect(connect).toHaveBeenCalledTimes(12)
        await vi.advanceTimersByTimeAsync(3 * 60_000)
        expect(connect).toHaveBeenCalledTimes(13)
      } finally {
        attempt.resolve()
        vi.useRealTimers()
      }
    }
  )

  it('warns on the first failure after two hours without moving the next retry', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    const pending = Promise.withResolvers<void>()
    try {
      const connect = simulateOutage()
      const status = () => MockMainCacheServiceExport.cacheService.getShared('channel.status.ch-1')
      await manager._doInit()
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
      expect(status()).toMatchObject({ connected: false, error: 'offline' })
      const attempts = connect.mock.calls.length

      connect.mockReturnValueOnce(pending.promise)
      // The initial nine waits total 243 seconds. Ten-minute waits keep that offset.
      await vi.advanceTimersByTimeAsync(243_000 - 1)
      expect(connect).toHaveBeenCalledTimes(attempts)
      await vi.advanceTimersByTimeAsync(1)
      expect(connect).toHaveBeenCalledTimes(attempts + 1)
      expect(status()).toMatchObject({ error: 'offline' })
      pending.reject(new Error('DNS unavailable'))
      await vi.advanceTimersByTimeAsync(0)
      expect(status()).toMatchObject({ error: t('common.channel_retry_attention', { error: 'DNS unavailable' }) })

      await vi.advanceTimersByTimeAsync(23 * 60 * 60_000)
      const afterOneDay = connect.mock.calls.length
      connect.mockResolvedValue(undefined)
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(connect).toHaveBeenCalledTimes(afterOneDay + 1)
      const adapter = manager.getAdapter('ch-1')!
      expect(status()).toMatchObject({ error: t('common.channel_retry_attention', { error: 'offline' }) })
      adapter.emit('statusChange', { channelId: 'ch-1', connected: true })
      expect(status()).toEqual({ channelId: 'ch-1', connected: true })
      await vi.advanceTimersByTimeAsync(30_000)
      adapter.emit('statusChange', { channelId: 'ch-1', connected: false, error: 'dropped' }, { recovery: 'resume' })
      expect(status()).toMatchObject({ connected: false, error: 'dropped' })
    } finally {
      pending.resolve()
      random.mockRestore()
      vi.useRealTimers()
    }
  })

  it('rechecks agent lifecycle before retrying even when an archive event was missed', async () => {
    vi.useFakeTimers()
    try {
      rows = [makeChannel()]
      await manager._doInit()
      await vi.advanceTimersByTimeAsync(0)
      const adapter = adapters[0]
      const reconnect = vi.spyOn(adapter, 'reconnect')
      adapter.emit('statusChange', { channelId: 'ch-1', connected: false }, { recovery: 'resume' })
      mocks.getAgent.mockReturnValue(null)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(adapter.disconnect).toHaveBeenCalledOnce()
      expect(reconnect).not.toHaveBeenCalled()
      expect(adapters).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('treats archive and restore events as hints and preserves channel intent', async () => {
    rows = [makeChannel()]
    await manager._doInit()
    await vi.waitFor(() => expect(adapters).toHaveLength(1))

    mocks.getAgent.mockReturnValue(null)
    manager.reconcileAgent('agent-1', true)
    await vi.waitFor(() => expect(adapters[0].disconnect).toHaveBeenCalledOnce())

    expect(rows[0].isActive).toBe(true)
    expect(rows[0].agentId).toBe('agent-1')
    expect(channelService.updateChannel).not.toHaveBeenCalled()
    expect(channelMessageHandler.clearSessionTracker).toHaveBeenCalledWith('agent-1')

    mocks.getAgent.mockReturnValue({ type: 'pi-durable' })
    manager.reconcileAgent('agent-1')
    await vi.waitFor(() => expect(adapters).toHaveLength(2))
    expect(adapters[1].connect).toHaveBeenCalledOnce()
  })

  it('disconnects after purge even though the Agent foreign key was already cleared', async () => {
    rows = [makeChannel()]
    await manager._doInit()
    await vi.waitFor(() => expect(adapters).toHaveLength(1))

    rows[0] = makeChannel({ agentId: null })
    manager.reconcileAgent('agent-1', true)

    await vi.waitFor(() => expect(adapters[0].disconnect).toHaveBeenCalledOnce())
    expect(rows[0].isActive).toBe(true)
    expect(adapters).toHaveLength(1)
  })

  it('clears runtime state, status, logs, and adapters when the channel entity is deleted', async () => {
    rows = [makeChannel()]
    await manager.start()
    await vi.waitFor(() => expect(adapters).toHaveLength(1))
    adapters[0].emit('log', { timestamp: 1, level: 'info', message: 'connected', channelId: 'ch-1' })
    adapters[0].emit('statusChange', { channelId: 'ch-1', connected: true })
    expect(manager.getChannelLogs('ch-1')).toHaveLength(1)

    rows = []
    await manager.removeChannel('ch-1')

    expect(manager.getAdapter('ch-1')).toBeUndefined()
    expect(manager.getChannelLogs('ch-1')).toEqual([])
    expect(MockMainCacheServiceExport.cacheService.getShared('channel.status.ch-1')).toBeUndefined()
  })

  it('installs the QR waiter before starting reconciliation', async () => {
    rows = [makeChannel({ type: 'wechat', config: { token_path: '', allowed_chat_ids: [] } })]
    await manager.start()
    await vi.waitFor(() => expect(adapters).toHaveLength(1))

    qrOnConnect = 'https://example.com/qr'
    await expect(manager.waitForQrAndReconcile('agent-1', 'ch-1')).resolves.toBe('https://example.com/qr')
  })

  it('logs structured error code, errno, syscall, and redacted cause when runtime reconciliation fails', async () => {
    const { HttpError } = await vi.importActual<{ HttpError: typeof GrammyHttpError }>('grammy')
    const socketErr = Object.assign(
      new Error('request to https://api.telegram.org/bot123456:SECRET_TOKEN/setMyCommands failed'),
      { code: 'ECONNRESET', errno: -54, syscall: 'read' }
    )
    const httpError = new HttpError("Network request for 'setMyCommands' failed!", socketErr)

    await manager.start()
    rows = [makeChannel()]
    vi.mocked(loadChannelAdapter).mockImplementationOnce(async (channel, agentId) => {
      const adapter = new MockAdapter({
        channelId: channel.id,
        channelType: channel.type,
        agentId,
        channelConfig: channel.config
      })
      adapter.connect.mockRejectedValueOnce(httpError)
      adapters.push(adapter)
      return adapter
    })

    await expect(manager.reconcileChannel('ch-1')).rejects.toBe(httpError)

    const call = loggerMocks.error.mock.calls.find(([msg]) => msg === 'Channel runtime reconciliation failed')
    expect(call).toBeDefined()
    const meta = call![1] as Record<string, unknown>
    expect(meta.channelId).toBe('ch-1')
    expect(meta.errorCode).toBe('ECONNRESET')
    expect(meta.errno).toBe(-54)
    expect(meta.syscall).toBe('read')
    expect(meta.cause).toBeDefined()

    const serialized = JSON.stringify(meta)
    expect(serialized).toContain('/bot<redacted>')
    expect(serialized).not.toContain('SECRET_TOKEN')
  })
})
