import { describe, expect, it, vi } from 'vitest'

import { ChannelAdapter, type ChannelAdapterConfig, ChannelAuthError, type ChannelRecovery } from '../ChannelAdapter'
import { ChannelRuntime, type ChannelRuntimeDesired, type ChannelRuntimeHooks } from '../ChannelRuntime'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

class ControlledAdapter extends ChannelAdapter {
  readonly started = deferred()
  readonly disconnectStarted = deferred()
  aborted = false
  connectCount = 0
  disconnectCount = 0

  constructor(
    config: ChannelAdapterConfig,
    readonly token: string,
    private readonly gate?: Promise<void>,
    private readonly connectError?: Error,
    private readonly qrUrl?: string,
    public disconnectError?: Error,
    private readonly disconnectGate?: Promise<void>
  ) {
    super(config)
  }

  protected async performConnect(signal: AbortSignal): Promise<void> {
    this.connectCount++
    this.started.resolve()
    if (this.qrUrl) this.emit('qr', this.qrUrl)
    if (this.connectError) throw this.connectError
    if (this.gate) {
      await Promise.race([
        this.gate,
        new Promise<never>((_, reject) => {
          const abort = () => {
            this.aborted = true
            reject(new Error('aborted'))
          }
          if (signal.aborted) abort()
          else signal.addEventListener('abort', abort, { once: true })
        })
      ])
    }
    this.markConnected()
  }

  loseConnection(recovery: ChannelRecovery = 'resume'): void {
    this.markDisconnected('transport lost', recovery)
  }

  protected async performDisconnect(): Promise<void> {
    this.disconnectCount++
    this.disconnectStarted.resolve()
    if (this.disconnectGate) await this.disconnectGate
    if (this.disconnectError) throw this.disconnectError
  }

  async sendMessage(): Promise<void> {}
  async sendTypingIndicator(): Promise<void> {}
}

const makeChannel = (token = 'old') => ({
  id: 'ch-1',
  type: 'telegram' as const,
  name: 'Test',
  agentId: 'agent-1',
  sessionId: null,
  workspace: { type: 'system' as const },
  config: { bot_token: token, allowed_chat_ids: [] },
  isActive: true,
  activeChatIds: [],
  permissionMode: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString()
})

function createHooks(
  readDesired: () => ChannelRuntimeDesired,
  loadAdapter: ChannelRuntimeHooks['loadAdapter']
): ChannelRuntimeHooks {
  return {
    readDesired,
    loadAdapter,
    onMessage: vi.fn(),
    onCommand: vi.fn(),
    onCredentials: vi.fn(),
    onQrLogin: vi.fn(),
    onDynamicChatId: vi.fn(),
    onLog: vi.fn(),
    onStatus: vi.fn(),
    onError: vi.fn()
  }
}

describe('ChannelRuntime', () => {
  it('captures the owner while reading intent so a post-commit purge can still find the runtime', async () => {
    const channel = makeChannel()
    const adapter = new ControlledAdapter(
      {
        channelId: channel.id,
        channelType: channel.type,
        agentId: 'agent-1',
        channelConfig: channel.config
      },
      channel.config.bot_token
    )
    const hooks = createHooks(
      () => ({ kind: 'connected', channel, agentId: 'agent-1' }),
      async () => adapter
    )
    const runtime = new ChannelRuntime('ch-1', hooks)

    runtime.requestReconcile()

    expect(runtime.ownerAgentId).toBe('agent-1')
    await runtime.flush()
    await runtime.dispose()
  })

  it('aborts a superseded connect and converges to only the latest channel row', async () => {
    const firstGate = deferred()
    let desired: ChannelRuntimeDesired = { kind: 'connected', channel: makeChannel('old'), agentId: 'agent-1' }
    const adapters: ControlledAdapter[] = []
    const hooks = createHooks(
      () => desired,
      async (channel, agentId) => {
        const adapter = new ControlledAdapter(
          {
            channelId: channel.id,
            channelType: channel.type,
            agentId,
            channelConfig: channel.config
          },
          channel.type === 'telegram' ? channel.config.bot_token : '',
          adapters.length === 0 ? firstGate.promise : undefined
        )
        adapters.push(adapter)
        return adapter
      }
    )
    const runtime = new ChannelRuntime('ch-1', hooks)

    runtime.requestReconcile()
    await vi.waitFor(() => expect(adapters).toHaveLength(1))
    await adapters[0].started.promise
    desired = { kind: 'connected', channel: makeChannel('new'), agentId: 'agent-1' }
    runtime.requestReconcile()
    adapters[0].emit('message', { chatId: 'stale', userId: 'u', userName: 'U', text: 'ignored' })
    await runtime.flush()

    expect(adapters[0].aborted).toBe(true)
    expect(adapters[0].disconnectCount).toBeGreaterThan(0)
    expect(adapters).toHaveLength(2)
    expect(adapters[1].token).toBe('new')
    expect(runtime.adapter).toBe(adapters[1])
    expect(hooks.onMessage).not.toHaveBeenCalled()
    await runtime.dispose()
  })

  it('retries failed connections with exponential backoff and exposes disconnected status', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const connectError = new Error('offline')
    let attempt = 0
    const hooks = createHooks(
      () => ({ kind: 'connected', channel: makeChannel(), agentId: 'agent-1' }),
      async (channel, agentId) => {
        attempt++
        return new ControlledAdapter(
          {
            channelId: channel.id,
            channelType: channel.type,
            agentId,
            channelConfig: channel.config
          },
          channel.type === 'telegram' ? channel.config.bot_token : '',
          undefined,
          attempt < 3 ? connectError : undefined
        )
      }
    )
    const runtime = new ChannelRuntime('ch-1', hooks)

    try {
      runtime.requestReconcile()
      await expect(runtime.flush()).rejects.toBe(connectError)
      expect(attempt).toBe(1)
      expect(hooks.onStatus).toHaveBeenLastCalledWith({
        channelId: 'ch-1',
        connected: false,
        error: 'offline'
      })

      await vi.advanceTimersByTimeAsync(949)
      expect(attempt).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      await expect(runtime.flush()).rejects.toBe(connectError)
      expect(attempt).toBe(2)

      await vi.advanceTimersByTimeAsync(1_899)
      expect(attempt).toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      await runtime.flush()
      expect(attempt).toBe(3)
      expect(runtime.adapter?.connected).toBe(true)
    } finally {
      random.mockRestore()
      await runtime.dispose()
      vi.useRealTimers()
    }
  })

  it('keeps a rejected credential error terminal even if connect throws before publishing status', async () => {
    vi.useFakeTimers()
    const channel = makeChannel()
    const error = new ChannelAuthError('credentials rejected')
    const adapter = new ControlledAdapter(
      { channelId: channel.id, channelType: channel.type, channelConfig: channel.config, agentId: channel.agentId },
      'old',
      undefined,
      error
    )
    const hooks = createHooks(
      () => ({ kind: 'connected', channel, agentId: channel.agentId }),
      async () => adapter
    )
    const runtime = new ChannelRuntime(channel.id, hooks)
    try {
      await expect(runtime.reconcile()).rejects.toBe(error)
      await vi.advanceTimersByTimeAsync(600_000)
      runtime.retryNow()
      await vi.advanceTimersByTimeAsync(0)
      expect(adapter.connectCount).toBe(1)
      expect(hooks.onStatus).toHaveBeenLastCalledWith({ channelId: channel.id, connected: false, error: error.message })
    } finally {
      await runtime.dispose()
      vi.useRealTimers()
    }
  })

  it('consumes a recovery signal only for the pending handshake, even after connect resolves', async () => {
    vi.useFakeTimers()
    const channel = makeChannel()
    const adapter = new ControlledAdapter(
      { channelId: channel.id, channelType: channel.type, channelConfig: channel.config, agentId: channel.agentId },
      'old'
    )
    const hooks = createHooks(
      () => ({ kind: 'connected', channel, agentId: channel.agentId }),
      async () => adapter
    )
    const runtime = new ChannelRuntime(channel.id, hooks)
    const reconnect = vi.spyOn(adapter, 'reconnect').mockResolvedValue(undefined)
    try {
      await runtime.reconcile()
      adapter.loseConnection()
      await vi.advanceTimersByTimeAsync(1_000)
      runtime.retryNow()
      runtime.retryNow()
      await vi.advanceTimersByTimeAsync(1)
      expect(reconnect).toHaveBeenCalledOnce()
      adapter.loseConnection()
      await vi.advanceTimersByTimeAsync(1)
      expect(reconnect).toHaveBeenCalledTimes(2)

      runtime.retryNow()
      adapter.emit('statusChange', { channelId: channel.id, connected: true })
      adapter.loseConnection()
      await vi.advanceTimersByTimeAsync(3_599)
      expect(reconnect).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(401)
      expect(reconnect).toHaveBeenCalledTimes(3)

      runtime.retryNow()
      adapter.emit('statusChange', { channelId: channel.id, connected: false }, { recovery: 'manual' })
      await vi.advanceTimersByTimeAsync(12 * 60_000)
      expect(reconnect).toHaveBeenCalledTimes(3)
    } finally {
      await runtime.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['load', 'cleanup'])('remembers one signal during %s until the failed attempt has retired', async (phase) => {
    vi.useFakeTimers()
    const gate = deferred()
    const channel = makeChannel()
    const config = {
      channelId: channel.id,
      channelType: channel.type,
      channelConfig: channel.config,
      agentId: channel.agentId
    }
    const failed = new ControlledAdapter(
      config,
      'first',
      undefined,
      new Error('offline'),
      undefined,
      undefined,
      phase === 'cleanup' ? gate.promise : undefined
    )
    const replacement = new ControlledAdapter(config, 'second')
    const load = vi
      .fn(async () => replacement)
      .mockImplementationOnce(async () => {
        if (phase === 'load') await gate.promise
        return failed
      })
    const runtime = new ChannelRuntime(
      channel.id,
      createHooks(() => ({ kind: 'connected', channel, agentId: channel.agentId }), load)
    )
    try {
      runtime.requestReconcile()
      await vi.advanceTimersByTimeAsync(0)
      expect(load).toHaveBeenCalledOnce()
      runtime.retryNow()
      runtime.retryNow()
      await vi.advanceTimersByTimeAsync(1)
      expect(replacement.connectCount).toBe(0)
      gate.resolve()
      await vi.advanceTimersByTimeAsync(1)
      expect(failed.disconnectCount).toBe(1)
      expect(runtime.adapter).toBe(replacement)
      expect(replacement.connected).toBe(true)
      await vi.advanceTimersByTimeAsync(12 * 60_000)
      expect(load).toHaveBeenCalledTimes(2)
    } finally {
      gate.resolve()
      await runtime.dispose()
      vi.useRealTimers()
    }
  })

  function createRuntimeWithReplacement() {
    const channel = makeChannel()
    const config = {
      channelId: channel.id,
      channelType: channel.type,
      channelConfig: channel.config,
      agentId: channel.agentId
    }
    const first = new ControlledAdapter(config, 'first')
    const next = new ControlledAdapter(config, 'next')
    const read = vi.fn(() => ({ kind: 'connected' as const, channel, agentId: channel.agentId }))
    const load = vi.fn(async () => next).mockResolvedValueOnce(first)
    const hooks = createHooks(read, load)
    return { runtime: new ChannelRuntime(channel.id, hooks), hooks, first, next, read, load }
  }

  it('keeps retrying a restart through teardown, loading and intent read failures without overlapping transports', async () => {
    vi.useFakeTimers()
    const { runtime, hooks, first, next, read, load } = createRuntimeWithReplacement()
    load.mockRejectedValueOnce(new Error('load failed'))
    try {
      await runtime.reconcile()
      first.disconnectError = new Error('still closing')
      first.loseConnection('restart')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(first.disconnectCount).toBe(1)
      expect(hooks.onError).toHaveBeenCalledOnce()
      expect(load).toHaveBeenCalledOnce()
      expect(runtime.adapter).toBeUndefined()
      first.disconnectError = undefined
      await vi.advanceTimersByTimeAsync(2_000)
      expect(first.disconnectCount).toBe(2)
      expect(hooks.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ error: 'load failed' }))
      read.mockImplementationOnce(() => {
        throw new Error('store unavailable')
      })
      await vi.advanceTimersByTimeAsync(4_000)
      expect(hooks.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ error: 'store unavailable' }))
      expect(next.connectCount).toBe(0)
      await vi.advanceTimersByTimeAsync(8_000)
      expect(next.connectCount).toBe(1)
      expect(runtime.adapter?.connected).toBe(true)
    } finally {
      await runtime.dispose()
      vi.useRealTimers()
    }
  })

  it('coalesces losses, slows down at ten failures and resets only after 30 stable seconds', async () => {
    vi.useFakeTimers()
    const channel = makeChannel()
    const adapter = new ControlledAdapter(
      { channelId: channel.id, channelType: channel.type, channelConfig: channel.config, agentId: channel.agentId },
      'old'
    )
    const hooks = createHooks(
      () => ({ kind: 'connected', channel, agentId: channel.agentId }),
      async () => adapter
    )
    const runtime = new ChannelRuntime(channel.id, hooks)
    const reconnect = vi.spyOn(adapter, 'reconnect')
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      await runtime.reconcile()
      adapter.loseConnection()
      adapter.loseConnection()
      expect(hooks.onStatus).toHaveBeenLastCalledWith({
        channelId: channel.id,
        connected: false,
        error: 'transport lost'
      })

      for (const delay of [1, 2, 4, 8, 16, 32, 60, 60]) {
        reconnect.mockRejectedValueOnce(new Error('offline'))
        const attempts = reconnect.mock.calls.length
        await vi.advanceTimersByTimeAsync(delay * 1_000 - 1)
        expect(reconnect).toHaveBeenCalledTimes(attempts)
        await vi.advanceTimersByTimeAsync(1)
        expect(reconnect).toHaveBeenCalledTimes(attempts + 1)
        expect(hooks.onStatus).toHaveBeenLastCalledWith({ channelId: channel.id, connected: false, error: 'offline' })
      }
      await vi.advanceTimersByTimeAsync(60_000)
      expect(adapter.connected).toBe(true)
      await vi.advanceTimersByTimeAsync(29_999)
      adapter.loseConnection()
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1)
      expect(reconnect).toHaveBeenCalledTimes(9)
      await vi.advanceTimersByTimeAsync(1)
      expect(adapter.connected).toBe(true)

      random.mockReturnValue(0.5)
      adapter.loseConnection()
      await vi.advanceTimersByTimeAsync(11 * 60_000 - 1)
      expect(reconnect).toHaveBeenCalledTimes(10)
      await vi.advanceTimersByTimeAsync(1)
      expect(adapter.connected).toBe(true)

      await vi.advanceTimersByTimeAsync(30_000)
      adapter.loseConnection()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(adapter.connected).toBe(true)
      expect(adapter.disconnectCount).toBe(0)
    } finally {
      random.mockRestore()
      await runtime.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['resume', 'restart', 'manual'] as const)(
    'honors %s while an immediate retry is queued',
    async (recovery) => {
      const { runtime, first, next } = createRuntimeWithReplacement()
      try {
        await runtime.reconcile()
        first.loseConnection()
        runtime.retryNow()
        first.loseConnection(recovery)
        await runtime.flush()

        expect(first.connectCount).toBe(recovery === 'resume' ? 2 : 1)
        expect(next.connectCount).toBe(recovery === 'restart' ? 1 : 0)
        expect(runtime.adapter).toBe({ resume: first, restart: next, manual: undefined }[recovery])
      } finally {
        await runtime.dispose()
      }
    }
  )

  it.each(['restart', 'manual'] as const)(
    'ignores late events from an adapter retired for %s recovery',
    async (recovery) => {
      vi.useFakeTimers()
      const { runtime, hooks, first, next } = createRuntimeWithReplacement()
      try {
        await runtime.reconcile()
        first.loseConnection()
        first.loseConnection(recovery)
        first.emit('message', { chatId: 'stale', userId: 'u', userName: 'U', text: 'ignored' })
        first.emit('statusChange', { channelId: first.channelId, connected: true })
        await vi.advanceTimersByTimeAsync(1_000)
        expect(hooks.onMessage).not.toHaveBeenCalled()
        if (recovery === 'manual') {
          expect(runtime.adapter).toBeUndefined()
          await runtime.reconcile()
        }
        expect(runtime.adapter).toBe(next)
        expect(runtime.adapter?.connected).toBe(true)
      } finally {
        await runtime.dispose()
        vi.useRealTimers()
      }
    }
  )

  it('cancels the pending retry and clears the last error when the channel is disabled', async () => {
    vi.useFakeTimers()
    let desired: ChannelRuntimeDesired = { kind: 'connected', channel: makeChannel(), agentId: 'agent-1' }
    let attempt = 0
    const hooks = createHooks(
      () => desired,
      async (channel, agentId) => {
        attempt++
        return new ControlledAdapter(
          {
            channelId: channel.id,
            channelType: channel.type,
            agentId,
            channelConfig: channel.config
          },
          channel.type === 'telegram' ? channel.config.bot_token : '',
          undefined,
          new Error('network unavailable')
        )
      }
    )
    const runtime = new ChannelRuntime('ch-1', hooks)

    try {
      runtime.requestReconcile()
      await expect(runtime.flush()).rejects.toThrow('network unavailable')
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
      const attemptsBeforeDisable = attempt
      desired = { kind: 'disconnected' }
      await runtime.reconcile()
      expect(hooks.onStatus).toHaveBeenLastCalledWith({ channelId: 'ch-1', connected: false })
      vi.mocked(hooks.onStatus).mockClear()

      await vi.advanceTimersByTimeAsync(12 * 60_000)
      expect(hooks.onStatus).not.toHaveBeenCalled()
      expect(attempt).toBe(attemptsBeforeDisable)
      expect(runtime.adapter).toBeUndefined()
    } finally {
      await runtime.dispose()
      vi.useRealTimers()
    }
  })

  it('does not create a replacement transport until the old one disconnects', async () => {
    const disconnectError = new Error('transport teardown failed')
    let desired: ChannelRuntimeDesired = { kind: 'connected', channel: makeChannel('old'), agentId: 'agent-1' }
    const adapters: ControlledAdapter[] = []
    const hooks = createHooks(
      () => desired,
      async (channel, agentId) => {
        const adapter = new ControlledAdapter(
          {
            channelId: channel.id,
            channelType: channel.type,
            agentId,
            channelConfig: channel.config
          },
          channel.type === 'telegram' ? channel.config.bot_token : '',
          undefined,
          undefined,
          undefined,
          adapters.length === 0 ? disconnectError : undefined
        )
        adapters.push(adapter)
        return adapter
      }
    )
    const runtime = new ChannelRuntime('ch-1', hooks)
    await runtime.reconcile()

    desired = { kind: 'connected', channel: makeChannel('new'), agentId: 'agent-1' }
    await expect(runtime.reconcile()).rejects.toBe(disconnectError)
    expect(adapters).toHaveLength(1)
    expect(runtime.adapter).toBeUndefined()

    adapters[0].disconnectError = undefined
    await runtime.reconcile()
    expect(adapters).toHaveLength(2)
    expect(runtime.adapter).toBe(adapters[1])
    await runtime.dispose()
  })

  it('captures a QR emitted synchronously by connect because the waiter is installed first', async () => {
    const hooks = createHooks(
      () => ({ kind: 'connected', channel: makeChannel(), agentId: 'agent-1' }),
      async (channel, agentId) =>
        new ControlledAdapter(
          {
            channelId: channel.id,
            channelType: channel.type,
            agentId,
            channelConfig: channel.config
          },
          channel.type === 'telegram' ? channel.config.bot_token : '',
          undefined,
          undefined,
          'https://example.com/qr'
        )
    )
    const runtime = new ChannelRuntime('ch-1', hooks)
    const qrUrl = runtime.waitForQrUrl('agent-1', 1_000)

    runtime.requestReconcile()

    await expect(qrUrl).resolves.toBe('https://example.com/qr')
    await runtime.flush()
    await runtime.dispose()
  })

  it('does not connect or schedule retries when disposed while loadAdapter is in flight', async () => {
    vi.useFakeTimers()
    const loadStarted = deferred()
    const loadGate = deferred()
    const adapters: ControlledAdapter[] = []
    const hooks = createHooks(
      () => ({ kind: 'connected', channel: makeChannel(), agentId: 'agent-1' }),
      async (channel, agentId) => {
        loadStarted.resolve()
        await loadGate.promise
        const adapter = new ControlledAdapter(
          {
            channelId: channel.id,
            channelType: channel.type,
            agentId,
            channelConfig: channel.config
          },
          channel.type === 'telegram' ? channel.config.bot_token : '',
          undefined,
          new Error('should not connect')
        )
        adapters.push(adapter)
        return adapter
      }
    )
    const runtime = new ChannelRuntime('ch-1', hooks)

    try {
      runtime.requestReconcile()
      await loadStarted.promise
      const disposePromise = runtime.dispose()
      loadGate.resolve()
      await disposePromise
      await runtime.flush().catch(() => undefined)

      await vi.advanceTimersByTimeAsync(60_000)
      expect(adapters).toHaveLength(1)
      expect(adapters[0].connectCount).toBe(0)
      expect(adapters[0].disconnectCount).toBe(1)
      expect(runtime.adapter).toBeUndefined()
      expect(hooks.onStatus).not.toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(String) }))
    } finally {
      await runtime.dispose()
      vi.useRealTimers()
    }
  })

  it('waits for an in-flight connect to abort and disconnects once across concurrent dispose calls', async () => {
    const connectGate = deferred()
    const disconnectGate = deferred()
    const channel = makeChannel()
    const adapter = new ControlledAdapter(
      {
        channelId: channel.id,
        channelType: channel.type,
        agentId: 'agent-1',
        channelConfig: channel.config
      },
      channel.config.bot_token,
      connectGate.promise,
      undefined,
      undefined,
      undefined,
      disconnectGate.promise
    )
    const hooks = createHooks(
      () => ({ kind: 'connected', channel, agentId: 'agent-1' }),
      async () => adapter
    )
    const runtime = new ChannelRuntime('ch-1', hooks)

    runtime.requestReconcile()
    await adapter.started.promise

    let settled = 0
    const firstDispose = runtime.dispose().then(() => {
      settled++
    })
    const secondDispose = runtime.dispose().then(() => {
      settled++
    })

    await adapter.disconnectStarted.promise
    await Promise.resolve()
    expect(settled).toBe(0)
    expect(adapter.aborted).toBe(true)
    expect(adapter.disconnectCount).toBe(1)

    disconnectGate.resolve()
    await Promise.all([firstDispose, secondDispose])
    await runtime.flush().catch(() => undefined)

    expect(settled).toBe(2)
    expect(adapter.disconnectCount).toBe(1)
    expect(runtime.adapter).toBeUndefined()
    adapter.emit('message', { chatId: 'stale', userId: 'u', userName: 'U', text: 'ignored' })
    expect(hooks.onMessage).not.toHaveBeenCalled()
  })

  it('does not load a replacement adapter when disposed while disconnecting the previous adapter', async () => {
    const disconnectGate = deferred()
    let desired: ChannelRuntimeDesired = { kind: 'connected', channel: makeChannel('old'), agentId: 'agent-1' }
    const adapters: ControlledAdapter[] = []
    const hooks = createHooks(
      () => desired,
      async (channel, agentId) => {
        const adapter = new ControlledAdapter(
          {
            channelId: channel.id,
            channelType: channel.type,
            agentId,
            channelConfig: channel.config
          },
          channel.type === 'telegram' ? channel.config.bot_token : '',
          undefined,
          undefined,
          undefined,
          undefined,
          adapters.length === 0 ? disconnectGate.promise : undefined
        )
        adapters.push(adapter)
        return adapter
      }
    )
    const runtime = new ChannelRuntime('ch-1', hooks)

    await runtime.reconcile()
    expect(adapters).toHaveLength(1)

    desired = { kind: 'connected', channel: makeChannel('new'), agentId: 'agent-1' }
    runtime.requestReconcile()
    await adapters[0].disconnectStarted.promise

    const disposePromise = runtime.dispose()
    disconnectGate.resolve()
    await disposePromise
    await runtime.flush().catch(() => undefined)

    expect(adapters).toHaveLength(1)
    expect(adapters[0].disconnectCount).toBe(1)
    expect(runtime.adapter).toBeUndefined()
  })

  it('suppresses stale error status and retry when disposed during failed-connect teardown', async () => {
    vi.useFakeTimers()
    const loaded = deferred()
    const disconnectGate = deferred()
    let attempt = 0
    const adapters: ControlledAdapter[] = []
    const hooks = createHooks(
      () => ({ kind: 'connected', channel: makeChannel(), agentId: 'agent-1' }),
      async (channel, agentId) => {
        attempt++
        const adapter = new ControlledAdapter(
          {
            channelId: channel.id,
            channelType: channel.type,
            agentId,
            channelConfig: channel.config
          },
          channel.type === 'telegram' ? channel.config.bot_token : '',
          undefined,
          new Error('network unavailable'),
          undefined,
          undefined,
          disconnectGate.promise
        )
        adapters.push(adapter)
        loaded.resolve()
        return adapter
      }
    )
    const runtime = new ChannelRuntime('ch-1', hooks)

    try {
      runtime.requestReconcile()
      await loaded.promise
      await adapters[0].disconnectStarted.promise

      const disposePromise = runtime.dispose()
      disconnectGate.resolve()
      await disposePromise
      await runtime.flush().catch(() => undefined)

      await vi.advanceTimersByTimeAsync(60_000)
      expect(attempt).toBe(1)
      expect(adapters[0].disconnectCount).toBe(1)
      expect(runtime.adapter).toBeUndefined()
      expect(hooks.onStatus).not.toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(String) }))
    } finally {
      disconnectGate.resolve()
      await runtime.dispose()
      vi.useRealTimers()
    }
  })

  it('rejects waitForQrUrl immediately and ignores requestReconcile after dispose', async () => {
    vi.useFakeTimers()
    const loadAdapter = vi.fn(async () => {
      throw new Error('should not load')
    })
    const hooks = createHooks(() => ({ kind: 'connected', channel: makeChannel(), agentId: 'agent-1' }), loadAdapter)
    const runtime = new ChannelRuntime('ch-1', hooks)

    try {
      await runtime.dispose()

      let error: unknown
      void runtime.waitForQrUrl('agent-1', 5_000).catch((err) => {
        error = err
      })
      await Promise.resolve()
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe('Channel runtime disposed')

      runtime.requestReconcile()
      await runtime.flush()
      expect(loadAdapter).not.toHaveBeenCalled()
      expect(hooks.onStatus).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
