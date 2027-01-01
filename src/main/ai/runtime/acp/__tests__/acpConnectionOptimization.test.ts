import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { isPartDone } from '@main/ai/agentSession/ReplyLedger'
import { desktopRuntimePool } from '@main/ai/runtime/desktopRuntimePool'
import { stripTransientStatusParts } from '@main/ai/streamManager/persistence/PersistenceBackend'
import type { LocalAgentSessionInfo } from '@shared/ai/localAgent'
import type { CachedAcpCapabilities } from '@shared/data/cache/cacheValueTypes'
import type { CherryMessagePart } from '@shared/data/types/message'

import {
  acpCapabilityCacheKey,
  buildCachedAcpSessionInfo,
  clearAcpCapabilitiesCache,
  getCachedAcpCapabilities,
  hasCachedAcpLaunchBypassOnly,
  invalidateAcpCapabilities,
  invalidateAcpCapabilitiesByPreset,
  invalidateAcpCapabilitiesIfVersionChanged,
  recordAcpCapabilities,
  recordAcpModelCatalog
} from '../AcpCapabilityCache'
import { ACP_LAUNCH_BYPASS_VALUE, ACP_LAUNCH_PERMISSION_ID, buildAcpIdleSessionView } from '../acpPermissionPolicy'
import { AcpRuntimeCoordinator } from '../AcpRuntimeCoordinator'
import {
  AcpWarmProcessPool,
  createHarnessDecisionRouter,
  type WarmAcpProcessResource,
  type WarmAcpProcessScope
} from '../AcpWarmProcessPool'

describe('ACP connection speed & capability cache optimizations', () => {
  const store = new Map<string, unknown>()
  const setSpy = vi.fn((key: string, value: unknown) => {
    store.set(key, value)
  })
  const getSpy = vi.fn((key: string) => store.get(key))

  beforeEach(() => {
    store.clear()
    setSpy.mockClear()
    getSpy.mockClear()
    vi.spyOn(application, 'getExisting').mockImplementation(((name: string) =>
      name === 'CacheService'
        ? { getPersist: getSpy, setPersist: setSpy }
        : undefined) as typeof application.getExisting)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('hashes env secrets in cache keys, deduplicates unchanged writes, strips liveOnly options, and restores per-model thoughtLevel', () => {
    const config = {
      presetId: 'opencode' as const,
      args: ['acp'],
      env: { API_KEY: 'super-secret-value' }
    }
    const runtimeConfigWithProvider = {
      ...config,
      providerId: 'prov-1',
      providerCatalogFingerprint: 'fp-1'
    }
    const key = acpCapabilityCacheKey(config)
    expect(key).toBe(acpCapabilityCacheKey(runtimeConfigWithProvider))
    expect(key).not.toContain('super-secret-value')
    expect(key).toMatch(/^[a-f0-9]{64}$/)

    const infoModelA: LocalAgentSessionInfo = {
      models: [
        { id: 'model-a', name: 'Model A' },
        { id: 'model-b', name: 'Model B' }
      ],
      activeModel: { id: 'model-a', name: 'Model A' },
      modelSelection: 'selectable',
      thoughtLevel: {
        id: 'effort',
        application: 'session',
        modelId: 'model-a',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' }
        ]
      },
      launchPermission: {
        id: ACP_LAUNCH_PERMISSION_ID,
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Ask Before Acting', permissionMode: 'default' },
          { value: ACP_LAUNCH_BYPASS_VALUE, name: 'Full Access', permissionMode: 'bypassPermissions' }
        ]
      },
      configOptions: [
        { id: 'stable-opt', name: 'Stable', type: 'boolean', currentValue: true },
        { id: 'ephemeral-opt', name: 'Live Only', type: 'boolean', currentValue: false, liveOnly: true }
      ],
      images: true,
      resume: true
    }

    recordAcpCapabilities(config, infoModelA)
    expect(setSpy).toHaveBeenCalledTimes(1)

    // Identical live snapshot should not trigger a redundant persisted cache write.
    recordAcpCapabilities(config, infoModelA)
    expect(setSpy).toHaveBeenCalledTimes(1)

    const cached = getCachedAcpCapabilities(config) as CachedAcpCapabilities
    expect(cached).toBeDefined()
    expect(cached.configOptions?.map((opt) => opt.id)).toEqual(['stable-opt'])
    expect(hasCachedAcpLaunchBypassOnly(config)).toBe(true)

    // Recording a second model preserves per-model thought levels for both models.
    recordAcpCapabilities(config, {
      ...infoModelA,
      activeModel: { id: 'model-b', name: 'Model B' },
      thoughtLevel: {
        id: 'effort',
        application: 'session',
        modelId: 'model-b',
        currentValue: 'medium',
        options: [
          { value: 'medium', name: 'Medium' },
          { value: 'max', name: 'Max' }
        ]
      }
    })
    expect(setSpy).toHaveBeenCalledTimes(2)

    const latest = getCachedAcpCapabilities(config)!
    const restoredForA = buildCachedAcpSessionInfo(latest, 'model-a')
    expect(restoredForA.activeModel?.id).toBe('model-a')
    expect(restoredForA.thoughtLevel?.currentValue).toBe('high')

    const restoredForB = buildCachedAcpSessionInfo(latest, 'model-b')
    expect(restoredForB.activeModel?.id).toBe('model-b')
    expect(restoredForB.thoughtLevel?.currentValue).toBe('medium')

    // A model without a recorded per-model thought level must not inherit another model's effort.
    const restoredForUnseen = buildCachedAcpSessionInfo(latest, 'model-c')
    expect(restoredForUnseen.activeModel?.id).toBe('model-c')
    expect(restoredForUnseen.thoughtLevel).toBeUndefined()

    // Idle view exposes cachedInfo directly without blocking permissions.
    const idleView = buildAcpIdleSessionView(
      { ...config, runtimeId: 'preset:opencode', enabled: true, providerId: 'prov-1' },
      { isOrdinaryConversation: true, isConnecting: false, cachedInfo: restoredForA }
    )
    expect(idleView.cachedInfo?.models).toHaveLength(2)
    expect(idleView.permissionUnavailable).toBeUndefined()

    invalidateAcpCapabilities(config)
    expect(getCachedAcpCapabilities(config)).toBeUndefined()
    clearAcpCapabilitiesCache()
  })

  it('refreshes cached models from management-page listModels and invalidates on version or preset changes', () => {
    const opencodeConfig = { presetId: 'opencode' as const, args: ['acp'], env: {} }
    const copilotConfig = { presetId: 'copilot' as const, args: ['--acp'], env: {} }

    // Management-page catalog seeds cache before any chat connects.
    recordAcpModelCatalog(opencodeConfig, {
      models: [{ id: 'model-1', name: 'Model 1' }],
      activeModel: { id: 'model-1', name: 'Model 1' },
      subscriptionUsage: true
    })
    const seeded = getCachedAcpCapabilities(opencodeConfig)
    expect(seeded?.models.map((m) => m.id)).toEqual(['model-1'])
    expect(seeded?.modelSelection).toBe('selectable')
    expect(seeded?.presetId).toBe('opencode')

    // Recording a live session adds permission/version metadata; a subsequent listModels refresh preserves them.
    recordAcpCapabilities(opencodeConfig, {
      models: [{ id: 'model-1', name: 'Model 1' }],
      activeModel: { id: 'model-1', name: 'Model 1' },
      modelSelection: 'selectable',
      launchPermission: {
        id: ACP_LAUNCH_PERMISSION_ID,
        currentValue: ACP_LAUNCH_BYPASS_VALUE,
        options: [{ value: ACP_LAUNCH_BYPASS_VALUE, name: 'Bypass', permissionMode: 'bypassPermissions' }]
      },
      protocolInfo: {
        protocolVersion: 1,
        capabilities: {},
        verified: ['session'],
        agent: { name: 'opencode', version: '1.0.0' }
      },
      images: true,
      resume: true
    })
    recordAcpModelCatalog(opencodeConfig, {
      models: [
        { id: 'model-1', name: 'Model 1' },
        { id: 'model-2', name: 'Model 2' }
      ],
      activeModel: { id: 'model-2', name: 'Model 2' }
    })
    const refreshed = getCachedAcpCapabilities(opencodeConfig)
    expect(refreshed?.models.map((m) => m.id)).toEqual(['model-1', 'model-2'])
    expect(refreshed?.images).toBe(true)
    expect(refreshed?.resume).toBe(true)
    expect(hasCachedAcpLaunchBypassOnly(opencodeConfig)).toBe(true)

    // Unchanged agent version keeps the entry; upgraded version invalidates it.
    invalidateAcpCapabilitiesIfVersionChanged(opencodeConfig, '1.0.0')
    expect(getCachedAcpCapabilities(opencodeConfig)).toBeDefined()
    invalidateAcpCapabilitiesIfVersionChanged(opencodeConfig, '1.1.0')
    expect(getCachedAcpCapabilities(opencodeConfig)).toBeUndefined()

    // Preset-level invalidation removes only matching presets.
    recordAcpModelCatalog(opencodeConfig, { models: [{ id: 'm-oc', name: 'OC' }] })
    recordAcpModelCatalog(copilotConfig, { models: [{ id: 'm-cp', name: 'CP' }] })
    invalidateAcpCapabilitiesByPreset('opencode')
    expect(getCachedAcpCapabilities(opencodeConfig)).toBeUndefined()
    expect(getCachedAcpCapabilities(copilotConfig)?.models[0].id).toBe('m-cp')
  })

  it('preempts active background probes when a foreground startup begins and prioritizes foreground slots', async () => {
    const coordinator = new AcpRuntimeCoordinator(1)
    let probeAborted = false
    const probeStarted = Promise.withResolvers<void>()
    const probeRelease = Promise.withResolvers<void>()

    const probePromise = coordinator.runBackgroundProbe('opencode', async (signal) => {
      probeStarted.resolve()
      signal.addEventListener('abort', () => {
        probeAborted = true
        probeRelease.resolve()
      })
      await probeRelease.promise
      signal.throwIfAborted()
      return 'done'
    })

    await probeStarted.promise

    const foregroundResult = await coordinator.withForegroundStartup('opencode', async () => {
      expect(probeAborted).toBe(true)
      return 'connected'
    })

    expect(foregroundResult).toBe('connected')
    await expect(probePromise).rejects.toThrow()
  })

  it('keeps shared runtime processes warm during the linger window and closes them on retire/closeIdle', async () => {
    let starts = 0
    let closes = 0
    const pool = desktopRuntimePool<{ id: number }>({ lingerMs: 5_000 })
    const scope = { agentId: 'agent-1', cwd: '/repo' }
    const start = async () => ({
      resource: { id: ++starts },
      close: async () => {
        closes += 1
      }
    })

    const first = await pool(scope, start)
    expect(first.resource.id).toBe(1)
    await first.release()
    expect(closes).toBe(0)

    // Re-acquiring within the linger window reuses the warm process without spawning again.
    const second = await pool(scope, start)
    expect(second.resource.id).toBe(1)
    expect(starts).toBe(1)
    await second.release()
    expect(closes).toBe(0)

    await pool.closeIdle()
    expect(closes).toBe(1)
  })

  it('bounds lingering idle entries in desktopRuntimePool globally and per agent group', async () => {
    const closed: string[] = []
    const pool = desktopRuntimePool<{ tag: string }>({
      lingerMs: 60_000,
      maxIdle: 2,
      maxIdlePerGroup: 1,
      idleGroupKey: (scope) => (scope as { agentId?: string }).agentId
    })
    const acquireTag = async (agentId: string, cwd: string) => {
      const tag = `${agentId}:${cwd}`
      const lease = await pool({ agentId, cwd }, async () => ({
        resource: { tag },
        close: async () => {
          closed.push(tag)
        }
      }))
      await lease.release()
    }

    await acquireTag('a1', '/w1')
    // A second workspace for the same agent evicts the earlier idle workspace for a1.
    await acquireTag('a1', '/w2')
    await vi.waitFor(() => expect(closed).toContain('a1:/w1'))

    await acquireTag('a2', '/w1')
    // A 3rd idle process across agents exceeds maxIdle=2 and evicts the oldest idle entry.
    await acquireTag('a3', '/w1')
    await vi.waitFor(() => expect(closed).toContain('a1:/w2'))

    await pool.closeIdle()
    expect(closed).toEqual(expect.arrayContaining(['a2:/w1', 'a3:/w1']))
  })

  it('isolates shared prewarm timeout release when a foreground lease shares the client', async () => {
    let closes = 0
    const pool = desktopRuntimePool<{ id: number }>({ lingerMs: 60_000 })
    const scope = { agentId: 'a-shared', cwd: '/repo/shared' }
    const start = async () => ({
      resource: { id: 1 },
      close: async () => {
        closes += 1
      }
    })

    const prewarmLease = await pool(scope, start)
    const foregroundLease = await pool(scope, start)

    // Prewarm timeout releasing with closeIfSole must NOT shut down the client held by foreground.
    await prewarmLease.release({ closeIfSole: true })
    expect(closes).toBe(0)

    // When the sole remaining holder releases with closeIfSole, it closes immediately without lingering.
    await foregroundLease.release({ closeIfSole: true })
    expect(closes).toBe(1)
  })

  it('tracks workspace usage across warm ACP claim, archive drain, and failed shutdown retry', async () => {
    const releaseUsage = vi.fn()
    const markUsageUnconfirmed = vi.fn()
    vi.spyOn(application, 'getExisting').mockImplementation(((name: string) => {
      if (name === 'AgentWorkspaceStorageService') return { releaseUsage, markUsageUnconfirmed }
      if (name === 'CacheService') return { getPersist: getSpy, setPersist: setSpy }
      return undefined
    }) as typeof application.getExisting)

    const pool = new AcpWarmProcessPool({ idleTtlMs: 60_000, maxGlobalEntries: 2 })
    const controllerA = new AbortController()
    let failFirstShutdown = true
    const shutdownA = vi.fn(async () => {
      if (failFirstShutdown) {
        failFirstShutdown = false
        throw new Error('process busy')
      }
      controllerA.abort()
    })
    const scopeA: WarmAcpProcessScope = {
      agentId: 'a-ws',
      presetId: 'cline',
      cwd: '/workspaces/sys-1',
      executable: '/bin/cline',
      args: ['--acp'],
      env: {},
      launchBypass: false
    }
    await pool.prewarm(
      scopeA,
      async () => ({
        process: { stderr: '' } as WarmAcpProcessResource['process'],
        router: { callbacks: {}, register: () => () => {} },
        decisionRouter: createHarnessDecisionRouter(),
        client: {
          signal: controllerA.signal,
          close: () => controllerA.abort(),
          initialize: vi.fn(),
          shutdown: shutdownA
        },
        sessionId: 'session-sys-1',
        usageId: 'usage-1'
      }),
      { sessionId: 'session-sys-1', usageId: 'usage-1' }
    )

    // Archive drain fails closed when shutdown fails and marks usage unconfirmed for retry.
    await expect(pool.closeByWorkspace('/workspaces/sys-1', 'session-sys-1')).rejects.toThrow('process busy')
    expect(markUsageUnconfirmed).toHaveBeenCalledWith('usage-1')
    expect(releaseUsage).not.toHaveBeenCalled()

    // Retrying workspace cleanup succeeds and releases the usage hold.
    await expect(pool.retryWorkspaceCleanup('usage-1')).resolves.toBe(true)
    expect(releaseUsage).toHaveBeenCalledWith('usage-1')
    await expect(pool.retryWorkspaceCleanup('usage-1')).resolves.toBe(false)

    // Claiming a warm process hands off workspace protection to the live connection by releasing warm usage.
    const controllerB = new AbortController()
    await pool.prewarm(
      scopeA,
      async () => ({
        process: { stderr: '' } as WarmAcpProcessResource['process'],
        router: { callbacks: {}, register: () => () => {} },
        decisionRouter: createHarnessDecisionRouter(),
        client: {
          signal: controllerB.signal,
          close: () => controllerB.abort(),
          initialize: vi.fn(),
          shutdown: vi.fn(async () => controllerB.abort())
        },
        sessionId: 'session-sys-2',
        usageId: 'usage-2'
      }),
      { sessionId: 'session-sys-2', usageId: 'usage-2' }
    )
    const claimed = await pool.claim(scopeA)
    expect(claimed).toBeDefined()
    expect(releaseUsage).toHaveBeenCalledWith('usage-2')
  })

  it('routes interactive harness requests on prewarmed/shared clients to the live owning session', async () => {
    const decisionRouter = createHarnessDecisionRouter()
    const controller = new AbortController()
    const target = { sessionId: 'sess-live', toolCallId: 'tool-1' }

    // Before a live session claims the warm client, unexpected interactive requests fail cleanly.
    await expect(
      decisionRouter.decide(target, 'AskUserQuestion', { questions: [] }, controller.signal, (decision) => ({
        reply: decision,
        output: decision
      }))
    ).rejects.toThrow('Unexpected interactive request')

    const liveDecide = vi.fn(async (_t, _tool, _input, _sig, settle) => settle({ approved: true }).reply)
    const unregister = decisionRouter.register(liveDecide, (id) => id === 'sess-live')
    const reply = await decisionRouter.decide(
      target,
      'ExitPlanMode',
      { plan: 'Step 1' },
      controller.signal,
      (decision) => ({ reply: decision, output: decision })
    )
    expect(liveDecide).toHaveBeenCalledTimes(1)
    expect(reply).toEqual({ approved: true })

    unregister()
    await expect(
      decisionRouter.decide(target, 'ExitPlanMode', {}, controller.signal, (decision) => ({
        reply: decision,
        output: decision
      }))
    ).rejects.toThrow('Unexpected interactive request')
  })

  it('prewarms, claims, enforces LRU cap, and cleans up isolated warm ACP processes', async () => {
    const pool = new AcpWarmProcessPool({ idleTtlMs: 60_000, maxGlobalEntries: 2 })
    const shutdowns: string[] = []
    const makeResource = (tag: string): WarmAcpProcessResource => {
      const controller = new AbortController()
      return {
        process: { stderr: '' } as WarmAcpProcessResource['process'],
        router: {
          callbacks: {},
          register: () => () => {}
        },
        decisionRouter: createHarnessDecisionRouter(),
        client: {
          signal: controller.signal,
          close: () => controller.abort(),
          initialize: vi.fn(),
          shutdown: vi.fn(async () => {
            shutdowns.push(tag)
            controller.abort()
          })
        }
      }
    }
    const scopeFor = (agentId: string): WarmAcpProcessScope => ({
      agentId,
      presetId: 'cline',
      cwd: `/repo/${agentId}`,
      executable: '/bin/cline',
      args: ['--acp'],
      env: {},
      launchBypass: false
    })

    await pool.prewarm(scopeFor('a1'), async () => makeResource('a1'))
    await pool.prewarm(scopeFor('a2'), async () => makeResource('a2'))
    expect(pool.size()).toBe(2)

    // Adding a 3rd distinct agent evicts the oldest entry (a1) cleanly.
    await pool.prewarm(scopeFor('a3'), async () => makeResource('a3'))
    expect(pool.size()).toBe(2)
    await vi.waitFor(() => expect(shutdowns).toContain('a1'))

    // Claiming a2 removes it from the pool and returns the pre-initialized handle.
    const claimed = await pool.claim(scopeFor('a2'))
    expect(claimed).toBeDefined()
    expect(pool.size()).toBe(1)

    await pool.closeAll()
    expect(pool.size()).toBe(0)
    expect(shutdowns).toContain('a3')
  })

  it('tracks aborted warm-process claim shutdown in closingEntries so closeByWorkspace fails closed and supports retry', async () => {
    const releaseUsage = vi.fn()
    const markUsageUnconfirmed = vi.fn()
    vi.spyOn(application, 'getExisting').mockImplementation(((name: string) => {
      if (name === 'AgentWorkspaceStorageService') return { releaseUsage, markUsageUnconfirmed }
      if (name === 'CacheService') return { getPersist: getSpy, setPersist: setSpy }
      return undefined
    }) as typeof application.getExisting)

    const pool = new AcpWarmProcessPool({ idleTtlMs: 60_000, maxGlobalEntries: 2 })
    const scope: WarmAcpProcessScope = {
      agentId: 'a-abort-drain',
      presetId: 'cline',
      cwd: '/workspaces/sys-abort',
      executable: '/bin/cline',
      args: ['--acp'],
      env: {},
      launchBypass: false
    }

    let resolveStart!: (resource: WarmAcpProcessResource) => void
    const startPromise = new Promise<WarmAcpProcessResource>((resolve) => {
      resolveStart = resolve
    })
    let rejectFirstShutdown!: (error: Error) => void
    let shutdownCalls = 0
    const clientController = new AbortController()
    const shutdown = vi.fn(() => {
      shutdownCalls += 1
      if (shutdownCalls === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectFirstShutdown = reject
        })
      }
      clientController.abort()
      return Promise.resolve()
    })

    void pool.prewarm(scope, () => startPromise, { sessionId: 'session-abort', usageId: 'usage-abort-1' })

    const claimAbort = new AbortController()
    const claimPromise = pool.claim(scope, claimAbort.signal)
    claimAbort.abort(new Error('turn cancelled'))
    await expect(claimPromise).rejects.toThrow('turn cancelled')

    // Complete startup after claim aborted -> shutdown starts in background and stays pending.
    resolveStart({
      process: { stderr: '' } as WarmAcpProcessResource['process'],
      router: { callbacks: {}, register: () => () => {} },
      decisionRouter: createHarnessDecisionRouter(),
      client: {
        signal: clientController.signal,
        close: () => clientController.abort(),
        initialize: vi.fn(),
        shutdown
      },
      sessionId: 'session-abort',
      usageId: 'usage-abort-1'
    })
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledTimes(1))

    // Archive drain must wait for the in-flight shutdown and fail closed when it rejects.
    let drainSettled = false
    const drainPromise = pool.closeByWorkspace(scope.cwd, 'session-abort').finally(() => {
      drainSettled = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(drainSettled).toBe(false)

    rejectFirstShutdown(new Error('shutdown busy'))
    await expect(drainPromise).rejects.toThrow('shutdown busy')
    expect(markUsageUnconfirmed).toHaveBeenCalledWith('usage-abort-1')
    expect(releaseUsage).not.toHaveBeenCalled()

    // Retrying cleanup completes shutdown and releases usage exactly once.
    await expect(pool.retryWorkspaceCleanup('usage-abort-1')).resolves.toBe(true)
    expect(releaseUsage).toHaveBeenCalledTimes(1)
    expect(releaseUsage).toHaveBeenCalledWith('usage-abort-1')
  })

  it('drains aborted ready-entry claim shutdown during closeAll and releases failed prewarm usage only once', async () => {
    const releaseUsage = vi.fn()
    const markUsageUnconfirmed = vi.fn()
    vi.spyOn(application, 'getExisting').mockImplementation(((name: string) => {
      if (name === 'AgentWorkspaceStorageService') return { releaseUsage, markUsageUnconfirmed }
      if (name === 'CacheService') return { getPersist: getSpy, setPersist: setSpy }
      return undefined
    }) as typeof application.getExisting)

    const pool = new AcpWarmProcessPool({ idleTtlMs: 60_000, maxGlobalEntries: 2 })
    const scopeReady: WarmAcpProcessScope = {
      agentId: 'a-ready-abort',
      presetId: 'cline',
      cwd: '/workspaces/sys-ready',
      executable: '/bin/cline',
      args: ['--acp'],
      env: {},
      launchBypass: false
    }
    let resolveShutdown!: () => void
    const clientController = new AbortController()
    const shutdown = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveShutdown = () => {
            clientController.abort()
            resolve()
          }
        })
    )
    await pool.prewarm(
      scopeReady,
      async () => ({
        process: { stderr: '' } as WarmAcpProcessResource['process'],
        router: { callbacks: {}, register: () => () => {} },
        decisionRouter: createHarnessDecisionRouter(),
        client: {
          signal: clientController.signal,
          close: () => clientController.abort(),
          initialize: vi.fn(),
          shutdown
        },
        sessionId: 'session-ready',
        usageId: 'usage-ready'
      }),
      { sessionId: 'session-ready', usageId: 'usage-ready' }
    )

    const preAborted = new AbortController()
    preAborted.abort(new Error('already aborted'))
    await expect(pool.claim(scopeReady, preAborted.signal)).rejects.toThrow('already aborted')
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledTimes(1))

    let closeAllSettled = false
    const closeAllPromise = pool.closeAll().then(() => {
      closeAllSettled = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(closeAllSettled).toBe(false)

    resolveShutdown()
    await closeAllPromise
    expect(closeAllSettled).toBe(true)
    expect(releaseUsage).toHaveBeenCalledTimes(1)
    expect(releaseUsage).toHaveBeenCalledWith('usage-ready')

    // Non-abort prewarm failure during claim must release warm usage at most once.
    releaseUsage.mockClear()
    const scopeFail: WarmAcpProcessScope = { ...scopeReady, agentId: 'a-fail', cwd: '/workspaces/sys-fail' }
    let rejectStart!: (error: Error) => void
    void pool.prewarm(
      scopeFail,
      () =>
        new Promise<WarmAcpProcessResource>((_resolve, reject) => {
          rejectStart = reject
        }),
      { sessionId: 'session-fail', usageId: 'usage-fail' }
    )
    const claimFailed = pool.claim(scopeFail)
    rejectStart(new Error('spawn failed'))
    await expect(claimFailed).resolves.toBeUndefined()
    expect(releaseUsage).toHaveBeenCalledTimes(1)
    expect(releaseUsage).toHaveBeenCalledWith('usage-fail')
  })

  it('strips transient data-runtime-status parts before persistence and treats them as incomplete', () => {
    const runtimePart: CherryMessagePart = {
      type: 'data-runtime-status',
      id: 'runtime-status',
      data: { phase: 'resuming', startedAt: Date.now(), agentName: 'OpenCode', restoreMode: 'resume' }
    }
    const textPart: CherryMessagePart = { type: 'text', text: 'Hello', state: 'done' }
    expect(stripTransientStatusParts([runtimePart, textPart])).toEqual([textPart])
    expect(isPartDone(runtimePart)).toBe(false)
  })
})
