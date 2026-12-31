import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { packWorkspaceDirectory, unpackWorkspaceArchive } from '@main/ai/agents/agentWorkspaceStorage'
import { BaseService, LifecycleManager, ServiceContainer } from '@main/core/lifecycle'
import { deriveRootSpanId } from '@shared/data/types/trace'

import { prepareClaudeBranch } from '../claudeContext'
import * as diagnostics from '../processExitDiagnostics'

const { startupMock, buildWarmRequestMock, traceModeEnabledMock, prepareTraceMock, preferenceGetMock } = vi.hoisted(
  () => ({
    preferenceGetMock: vi.fn(),
    startupMock: vi.fn(),
    buildWarmRequestMock: vi.fn(),
    traceModeEnabledMock: vi.fn(),
    prepareTraceMock: vi.fn()
  })
)

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  startup: startupMock
}))

vi.mock('../agentSessionWarmup', () => ({
  buildClaudeCodeWarmQueryRequestForAgentSession: buildWarmRequestMock
}))
const { ClaudeCodeWarmQueryManager, createClaudeCodeWarmQuerySignature } = await import('../ClaudeCodeWarmQueryManager')

function warmQuery(cleanup: Promise<void> = Promise.resolve()) {
  const close = vi.fn()
  return {
    query: vi.fn(),
    close,
    [Symbol.asyncDispose]: vi.fn(async () => {
      close()
      await cleanup
    })
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

describe('ClaudeCodeWarmQueryManager', () => {
  const dbh = setupTestDatabase()
  beforeEach(() => {
    LifecycleManager.reset()
    ServiceContainer.reset()
    BaseService.resetInstances()
    vi.clearAllMocks()
    vi.useFakeTimers()
    preferenceGetMock.mockImplementation((key: string) => (key === 'agent.session.idle_ttl_minutes' ? 5 : null))
    MockApplicationUtils.setService('PreferenceService', { get: preferenceGetMock })
    MockApplicationUtils.setService('ClaudeCodeTraceBridgeService', {
      isTraceModeEnabled: traceModeEnabledMock,
      prepareTrace: prepareTraceMock
    })
    startupMock.mockReset()
    buildWarmRequestMock.mockReset()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace-1', name: 'Work', type: 'user', path: '/test/work', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-1', workspaceId: 'workspace-1', name: 'Root', orderKey: 'a0' })
      .run()
    traceModeEnabledMock.mockReturnValue(false)
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
    vi.useRealTimers()
  })

  it('consumes a matching warm query once', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const warm = warmQuery()
    const abortController = new AbortController()
    startupMock.mockResolvedValueOnce(warm)

    await manager.prewarm({ key: 'session-1', options: { model: 'sonnet', resume: 'sdk-1', abortController } })

    const consumed = await manager.consume({ key: 'session-1', options: { model: 'sonnet', resume: 'sdk-1' } })
    const second = await manager.consume({ key: 'session-1', options: { model: 'sonnet', resume: 'sdk-1' } })

    expect(consumed?.warmQuery).toBe(warm)
    expect(second).toBeUndefined()

    expect(warm.close).not.toHaveBeenCalled()
  })

  it('keeps process diagnostics isolated between warm queries', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    startupMock.mockResolvedValueOnce(warmQuery()).mockResolvedValueOnce(warmQuery())

    await manager.prewarm({ key: 'session-1', options: { model: 'sonnet' } })
    await manager.prewarm({ key: 'session-2', options: { model: 'sonnet' } })
    const first = await manager.consume({ key: 'session-1', options: { model: 'sonnet' } })
    const second = await manager.consume({ key: 'session-2', options: { model: 'sonnet' } })

    expect(first?.processDiagnostics).not.toBe(second?.processDiagnostics)
    expect(first?.processDiagnostics.reference).not.toBe(second?.processDiagnostics.reference)
  })

  it('waits for every warm cleanup in closeAll', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const firstCleanup = createDeferred<void>()
    const secondCleanup = createDeferred<void>()
    const firstWarm = warmQuery(firstCleanup.promise)
    const secondWarm = warmQuery(secondCleanup.promise)
    startupMock.mockResolvedValueOnce(firstWarm).mockResolvedValueOnce(secondWarm)
    await manager.prewarm({ key: 'session-1', options: { model: 'sonnet' } })
    await manager.prewarm({ key: 'session-2', options: { model: 'opus' } })
    await Promise.resolve()

    const closing = manager.closeAll()
    let settled = false
    void closing.then(() => {
      settled = true
    })
    await Promise.resolve()

    expect(firstWarm[Symbol.asyncDispose]).toHaveBeenCalledOnce()
    expect(secondWarm[Symbol.asyncDispose]).toHaveBeenCalledOnce()
    firstCleanup.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)

    secondCleanup.resolve()
    await expect(closing).resolves.toBeUndefined()
  })

  it('closes every warm entry on service stop', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const warm = warmQuery()
    startupMock.mockResolvedValueOnce(warm)
    await manager.prewarm({ key: 'session-1', options: { model: 'sonnet' } })
    await Promise.resolve()

    await expect(manager._doStop()).resolves.toBeUndefined()
    expect(warm[Symbol.asyncDispose]).toHaveBeenCalledOnce()
  })

  it('does not reject stop when a warm cleanup fails', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const cleanupFailure = Promise.reject(new Error('dispose failed'))
    // Park a handler: prewarm yields to the SDK import before the dispose chain attaches the real
    // one, so the bare rejection would otherwise be reported as unhandled.
    cleanupFailure.catch(() => undefined)
    const warm = warmQuery(cleanupFailure)
    startupMock.mockResolvedValueOnce(warm)
    await manager.prewarm({ key: 'session-1', options: { model: 'sonnet' } })
    await Promise.resolve()

    await expect(manager._doStop()).resolves.toBeUndefined()
    expect(warm[Symbol.asyncDispose]).toHaveBeenCalledOnce()
  })

  it('closes a stale warm query when session options change', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const stale = warmQuery()
    const current = warmQuery()
    startupMock.mockResolvedValueOnce(stale).mockResolvedValueOnce(current)

    await manager.prewarm({ key: 'session-1', options: { model: 'sonnet', resume: 'sdk-1' } })
    await manager.prewarm({ key: 'session-1', options: { model: 'opus', resume: 'sdk-1' } })

    await Promise.resolve()
    const consumed = await manager.consume({ key: 'session-1', options: { model: 'opus', resume: 'sdk-1' } })

    expect(stale.close).toHaveBeenCalledOnce()
    expect(consumed?.warmQuery).toBe(current)
  })

  it('does not consume a warm query with different notification authority', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const warm = warmQuery()
    startupMock.mockResolvedValueOnce(warm)
    const sourceContext = {
      sourceChannel: { id: 'channel-1', type: 'telegram' as const },
      channels: [{ id: 'channel-1', type: 'telegram' as const }],
      allowAnyOwnedChannel: true
    }

    await manager.prewarm({ key: 'session-1', options: { model: 'sonnet' }, notificationContext: sourceContext })
    const consumed = await manager.consume({
      key: 'session-1',
      options: { model: 'sonnet' },
      notificationContext: {
        sourceChannel: null,
        channels: [{ id: 'channel-2', type: 'feishu' }],
        allowAnyOwnedChannel: false
      }
    })

    expect(consumed).toBeUndefined()
    expect(warm.close).toHaveBeenCalledOnce()
  })

  it('uses the same signature with or without abortController', () => {
    const withAbort = createClaudeCodeWarmQuerySignature({
      model: 'sonnet',
      resume: 'sdk-1',
      abortController: new AbortController()
    })
    const withoutAbort = createClaudeCodeWarmQuerySignature({ model: 'sonnet', resume: 'sdk-1' })

    expect(withAbort).toBe(withoutAbort)
  })

  it('uses the same signature across rotated credential env values', () => {
    const keyA = createClaudeCodeWarmQuerySignature({
      model: 'sonnet',
      env: { ANTHROPIC_API_KEY: 'key-a', ANTHROPIC_AUTH_TOKEN: 'key-a', ANTHROPIC_BASE_URL: 'https://api.example.com' }
    })
    const keyB = createClaudeCodeWarmQuerySignature({
      model: 'sonnet',
      env: { ANTHROPIC_API_KEY: 'key-b', ANTHROPIC_AUTH_TOKEN: 'key-b', ANTHROPIC_BASE_URL: 'https://api.example.com' }
    })

    expect(keyA).toBe(keyB)
  })

  it('hashes custom headers in the signature without retaining their raw values', () => {
    const tenantA = createClaudeCodeWarmQuerySignature({
      model: 'sonnet',
      env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Tenant-Token: tenant-secret-a' }
    })
    const tenantB = createClaudeCodeWarmQuerySignature({
      model: 'sonnet',
      env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Tenant-Token: tenant-secret-b' }
    })

    expect(tenantA).not.toBe(tenantB)
    expect(tenantA).not.toContain('tenant-secret-a')
  })

  // The driver has no trace branch around `consume`: a traced turn simply asks with the OTEL env
  // merged in, and this divergence is what keeps it off a query parked without tracing. Telemetry
  // env is fixed at spawn, so reusing such a park would silently produce an untraced turn.
  it('changes the signature when Claude Code trace env is present', () => {
    const traceless = createClaudeCodeWarmQuerySignature({
      model: 'sonnet',
      env: { ANTHROPIC_BASE_URL: 'https://api.example.com' }
    })
    const traced = createClaudeCodeWarmQuerySignature({
      model: 'sonnet',
      env: {
        ANTHROPIC_BASE_URL: 'https://api.example.com',
        CLAUDE_CODE_ENABLE_TELEMETRY: '1',
        TRACEPARENT: `00-${'0'.repeat(32)}-${'1'.repeat(16)}-01`
      }
    })

    expect(traced).not.toBe(traceless)
  })

  it('does not mutate the caller env when stripping credentials for the signature', () => {
    const options = { model: 'sonnet', env: { ANTHROPIC_API_KEY: 'key-a' } } as any

    createClaudeCodeWarmQuerySignature(options)

    expect(options.env.ANTHROPIC_API_KEY).toBe('key-a')
  })

  it('changes the signature when the credentials fingerprint changes', () => {
    const setA = createClaudeCodeWarmQuerySignature({ model: 'sonnet' }, 'fingerprint-a')
    const setB = createClaudeCodeWarmQuerySignature({ model: 'sonnet' }, 'fingerprint-b')

    expect(setA).not.toBe(setB)
  })

  it('fingerprints knowledge-base bindings as a set', () => {
    const bound = createClaudeCodeWarmQuerySignature({ model: 'sonnet' }, undefined, ['kb-b', 'kb-a'])
    const reordered = createClaudeCodeWarmQuerySignature({ model: 'sonnet' }, undefined, ['kb-a', 'kb-b'])
    const unbound = createClaudeCodeWarmQuerySignature({ model: 'sonnet' }, undefined, [])

    expect(reordered).toBe(bound)
    expect(unbound).not.toBe(bound)
  })

  it('consumes a warm query whose rotated key differs but whose fingerprint matches', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const warm = warmQuery()
    startupMock.mockResolvedValueOnce(warm)

    await manager.prewarm({
      key: 'session-1',
      options: { model: 'sonnet', env: { ANTHROPIC_API_KEY: 'key-a' } },
      credentialsFingerprint: 'set-1'
    })
    const consumed = await manager.consume({
      key: 'session-1',
      options: { model: 'sonnet', env: { ANTHROPIC_API_KEY: 'key-b' } },
      credentialsFingerprint: 'set-1'
    })

    expect(consumed?.warmQuery).toBe(warm)
    expect(warm.close).not.toHaveBeenCalled()
  })

  it('returns the receipt captured by the warm process instead of the separately rotated consume request', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const warm = warmQuery()
    startupMock.mockResolvedValueOnce(warm)

    await manager.prewarm({
      key: 'session-1',
      options: { model: 'sonnet', env: { ANTHROPIC_API_KEY: 'key-a' } },
      credentialsFingerprint: 'set-1',
      usageCapture: {
        owner: 'agent-sdk',
        credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'key-***' },
        providerId: 'anthropic',
        providerName: 'Anthropic',
        source: null,
        frozenModels: [
          { modelId: 'sonnet', apiModelId: 'sonnet', modelName: 'Sonnet', pricingSnapshot: null, aliases: ['sonnet'] }
        ]
      }
    })
    const consumed = await manager.consume({
      key: 'session-1',
      options: { model: 'sonnet', env: { ANTHROPIC_API_KEY: 'key-b' } },
      credentialsFingerprint: 'set-1',
      usageCapture: {
        owner: 'agent-sdk',
        credentialReceipt: { attribution: 'explicit', id: 'key-b', masked: 'key-***' },
        providerId: 'anthropic',
        providerName: 'Anthropic',
        source: null,
        frozenModels: [
          { modelId: 'sonnet', apiModelId: 'sonnet', modelName: 'Sonnet', pricingSnapshot: null, aliases: ['sonnet'] }
        ]
      }
    })

    expect(consumed).toMatchObject({
      warmQuery: warm,
      usageCapture: {
        owner: 'agent-sdk',
        credentialReceipt: { attribution: 'explicit', id: 'key-a' }
      }
    })
  })

  it('discards a warm query when the enabled key set changed between park and consume', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const warm = warmQuery()
    startupMock.mockResolvedValueOnce(warm)

    await manager.prewarm({
      key: 'session-1',
      options: { model: 'sonnet' },
      credentialsFingerprint: 'set-1'
    })
    const consumed = await manager.consume({
      key: 'session-1',
      options: { model: 'sonnet' },
      credentialsFingerprint: 'set-2'
    })

    expect(consumed).toBeUndefined()
    await Promise.resolve()
    expect(warm.close).toHaveBeenCalledOnce()
  })

  it('discards a warm query when the connection rebuild signature changes', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const warm = warmQuery()
    startupMock.mockResolvedValueOnce(warm)

    await manager.prewarm({
      key: 'session-1',
      options: { model: 'sonnet' },
      connectionRebuildSignature: 'session-generation-1'
    })
    const consumed = await manager.consume({
      key: 'session-1',
      options: { model: 'sonnet' },
      connectionRebuildSignature: 'session-generation-2'
    })

    expect(consumed).toBeUndefined()
    await Promise.resolve()
    expect(warm.close).toHaveBeenCalledOnce()
  })

  it('discards a warm query when knowledge bindings change between park and consume', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const warm = warmQuery()
    startupMock.mockResolvedValueOnce(warm)

    await manager.prewarm({
      key: 'session-1',
      options: { model: 'sonnet' },
      knowledgeBaseIds: []
    })
    const consumed = await manager.consume({
      key: 'session-1',
      options: { model: 'sonnet' },
      knowledgeBaseIds: ['kb-1']
    })

    expect(consumed).toBeUndefined()
    await Promise.resolve()
    expect(warm.close).toHaveBeenCalledOnce()
  })

  it.each(['session', 'all'] as const)(
    '%s close drains delayed workspace preparation before archiving',
    async (scope) => {
      const manager = new ClaudeCodeWarmQueryManager()
      const root = await mkdtemp(path.join(os.tmpdir(), 'warm-archive-'))
      const workspace = path.join(root, 'session-1')
      const entered = createDeferred<void>()
      const resume = createDeferred<void>()
      buildWarmRequestMock.mockImplementationOnce(async () => {
        entered.resolve()
        await resume.promise
        await mkdir(workspace, { recursive: true })
        await writeFile(path.join(workspace, 'settings.txt'), 'prepared before archive')
        return { key: 'session-1', options: { model: 'sonnet' } }
      })
      startupMock.mockResolvedValueOnce(warmQuery())
      const preparing = manager.prewarmAgentSession('session-1')
      await entered.promise
      const storage = application.get('AgentWorkspaceStorageService')
      expect(storage.acquireUsage).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'session-1', cwd: '/test/work' })
      )
      expect(storage.releaseUsage).not.toHaveBeenCalled()
      let closed = false
      const closing = (scope === 'all' ? manager.closeAll() : manager.close('session-1')).then(() => {
        closed = true
      })
      try {
        await Promise.resolve()
        expect(closed).toBe(false)
        resume.resolve()
        await preparing
        await closing
        expect(storage.releaseUsage).toHaveBeenCalledOnce()
        expect(await manager.consume({ key: 'session-1', options: { model: 'sonnet' } })).toBeUndefined()
        await packWorkspaceDirectory(workspace, `${workspace}.tar.gz`)
        await rm(workspace, { recursive: true })
        expect(existsSync(workspace)).toBe(false)
        await mkdir(workspace)
        await unpackWorkspaceArchive(`${workspace}.tar.gz`, workspace)
        expect(await readFile(path.join(workspace, 'settings.txt'), 'utf8')).toBe('prepared before archive')
      } finally {
        resume.resolve()
        await preparing
        await closing
        await manager.closeAll()
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it('reads the current idle TTL when arming each warm entry', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const first = warmQuery()
    const second = warmQuery()
    let ttl = 12
    preferenceGetMock.mockImplementation(() => ttl)
    startupMock.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    await manager.prewarm({ key: 'session-1', options: { model: 'sonnet' } })
    vi.advanceTimersByTime(5 * 60_000)
    expect(first.close).not.toHaveBeenCalled()
    ttl = 2
    await manager.prewarm({ key: 'session-2', options: { model: 'sonnet' } })
    vi.advanceTimersByTime(2 * 60_000 - 1)
    expect(second.close).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    await Promise.resolve()
    expect(second.close).toHaveBeenCalledOnce()
    expect(first.close).not.toHaveBeenCalled()
    await manager.closeAll()
  })

  it.each(['idle', 'replacement', 'mismatch', 'manual'] as const)(
    'drains %s disposal after the warm entry has been detached',
    async (reason) => {
      const manager = new ClaudeCodeWarmQueryManager()
      const disposal = createDeferred<void>()
      const warm = warmQuery(disposal.promise)
      startupMock.mockResolvedValueOnce(warm)
      if (reason === 'replacement') startupMock.mockResolvedValueOnce(warmQuery())
      await manager.prewarm({ key: 'session-1', options: { model: 'sonnet' } })
      let initialClose: Promise<void> | undefined
      if (reason === 'idle') vi.advanceTimersByTime(5 * 60 * 1000)
      else if (reason === 'replacement') await manager.prewarm({ key: 'session-1', options: { model: 'opus' } })
      else if (reason === 'mismatch') await manager.consume({ key: 'session-1', options: { model: 'opus' } })
      else initialClose = manager.close('session-1')
      let drained = false
      const closing = manager.close('session-1').then(() => {
        drained = true
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(drained).toBe(false)
      disposal.resolve()
      await closing
      await initialClose
      expect(drained).toBe(true)
      expect(await manager.consume({ key: 'session-1', options: { model: 'sonnet' } })).toBeUndefined()
    }
  )

  it.each([false, true])('holds the workspace until CLI exit after startup rejection=%s', async (reject) => {
    const manager = new ClaudeCodeWarmQueryManager()
    const exit = createDeferred<void>()
    const warm = warmQuery()
    const storage = application.get('AgentWorkspaceStorageService')
    vi.spyOn(diagnostics, 'createClaudeCodeProcessDiagnostics').mockReturnValueOnce({
      reference: 'delayed',
      exited: exit.promise
    })
    buildWarmRequestMock.mockResolvedValueOnce({ key: 'session-1', options: { model: 'sonnet' } })
    if (reject) startupMock.mockRejectedValueOnce(new Error('startup failed'))
    else startupMock.mockResolvedValueOnce(warm)
    await manager.prewarmAgentSession('session-1')
    const closing = manager.close('session-1')
    await vi.advanceTimersByTimeAsync(0)
    if (!reject) expect(warm.close).toHaveBeenCalled()
    expect(storage.releaseUsage).not.toHaveBeenCalled()
    exit.resolve()
    await closing
    expect(storage.releaseUsage).toHaveBeenCalledOnce()
  })

  it('blocks storage shutdown after failed disposal and retries the same resource', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const warm = warmQuery()
    warm[Symbol.asyncDispose].mockRejectedValueOnce(new Error('process still alive'))
    startupMock.mockResolvedValueOnce(warm)
    buildWarmRequestMock.mockResolvedValueOnce({ key: 'session-1', options: { model: 'sonnet' } })
    await manager.prewarmAgentSession('session-1')
    const storage = application.get('AgentWorkspaceStorageService')
    const usage = await vi.mocked(storage.acquireUsage).mock.results[0].value
    await expect(manager.close('session-1')).rejects.toThrow('process still alive')
    expect(storage.markUsageUnconfirmed).toHaveBeenCalledWith(usage)
    expect(storage.releaseUsage).not.toHaveBeenCalled()
    expect(await manager.retryWorkspaceCleanup(usage)).toBe(true)
    expect(storage.releaseUsage).toHaveBeenCalledWith(usage)
    expect(warm[Symbol.asyncDispose]).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['pending', { sessionId: 'native-root', resume: undefined }],
    ['bound', { sessionId: undefined, resume: 'native-root' }]
  ] as const)('prewarms a %s native identity with the matching SDK operation', async (state, expected) => {
    const manager = new ClaudeCodeWarmQueryManager()
    const context = prepareClaudeBranch('session-1', '/test/claude', 'native-root')
    if (state === 'bound') contexts.activateContext(context.id, 'native-root', { supersedeSession: false })
    buildWarmRequestMock.mockResolvedValueOnce({
      key: 'session-1',
      options: { model: 'sonnet', env: { CLAUDE_CONFIG_DIR: '/test/claude' } }
    })
    startupMock.mockResolvedValueOnce(warmQuery())
    try {
      await manager.prewarmAgentSession('session-1')
      const options = startupMock.mock.calls[0]?.[0].options
      expect(options).toBeDefined()
      expect({ sessionId: options.sessionId, resume: options.resume }).toStrictEqual(expected)
    } finally {
      await manager.close('session-1')
    }
  })

  it('prewarms a fresh identity when the resume token has no branch binding', async () => {
    const manager = new ClaudeCodeWarmQueryManager()
    const warm = warmQuery()
    const env = { CLAUDE_CONFIG_DIR: '/test/claude' }
    buildWarmRequestMock.mockResolvedValueOnce({
      key: 'session-1',
      options: { model: 'sonnet', resume: 'stale-token', env },
      initializeTimeoutMs: 100
    })
    startupMock.mockResolvedValueOnce(warm)

    await manager.prewarmAgentSession('session-1')
    const context = prepareClaudeBranch('session-1', '/test/claude')
    const consumed = await manager.consume({
      key: 'session-1',
      options: { model: 'sonnet', sessionId: context.nativeThreadId!, env }
    })

    expect(context.nativeThreadId).not.toBe('stale-token')
    expect(consumed?.warmQuery).toBe(warm)
  })

  // Telemetry env is fixed at spawn and is part of the warm signature, so the park is only reusable
  // by a traced turn if it was spawned with the very env that turn will ask with.
  it('bakes the session trace env into the park so a traced turn can consume it', async () => {
    traceModeEnabledMock.mockReturnValue(true)
    const traceId = '0'.repeat(31) + 'a'
    dbh.db.update(agentSessionTable).set({ traceId }).where(eq(agentSessionTable.id, 'session-1')).run()
    const traceEnv = {
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      TRACEPARENT: `00-${traceId}-${deriveRootSpanId(traceId)}-01`
    }
    prepareTraceMock.mockResolvedValue(traceEnv)
    const resume = 'e659f18e-cfec-4a88-b4eb-f78a73103922'
    const env = { CLAUDE_CONFIG_DIR: '/test/claude', ANTHROPIC_BASE_URL: 'https://api.example.com' }
    const context = prepareClaudeBranch('session-1', '/test/claude', resume)
    contexts.activateContext(context.id, resume, { supersedeSession: false })
    const manager = new ClaudeCodeWarmQueryManager()
    const warm = warmQuery()
    buildWarmRequestMock.mockResolvedValueOnce({
      key: 'session-1',
      options: { model: 'sonnet', resume, env }
    })
    startupMock.mockResolvedValueOnce(warm)

    await manager.prewarmAgentSession('session-1')

    expect(startupMock).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          env: { ...env, ...traceEnv }
        })
      })
    )

    // What the driver asks with for a traced turn: same options, trace env merged.
    const consumed = await manager.consume({
      key: 'session-1',
      options: {
        model: 'sonnet',
        resume,
        env: { ...env, ...traceEnv }
      }
    })
    expect(consumed?.warmQuery).toBe(warm)
  })

  // sessionId validation (empty / non-string) now lives in the IpcApi router's zod parse of
  // `ai.agent.session.prewarm` / `ai.agent.session.close_warm`, not in this service — so it is no
  // longer unit-tested here (a thin schema contract; see ipc-usage.md "Testing"). The
  // prewarm/close methods are exercised directly above and below.

  it('drops the live MCP server instance when building the warm-query signature', () => {
    const fakeInstance = { connect: vi.fn() }
    // Reference itself so the live instance is circular, matching real SDK objects.
    ;(fakeInstance as any).self = fakeInstance

    const withInstance = createClaudeCodeWarmQuerySignature({
      model: 'sonnet',
      mcpServers: { cherry: { type: 'sdk', name: 'cherry', instance: fakeInstance } }
    } as any)
    const withoutInstance = createClaudeCodeWarmQuerySignature({
      model: 'sonnet',
      mcpServers: { cherry: { type: 'sdk', name: 'cherry' } }
    } as any)

    expect(withInstance).toBe(withoutInstance)
    expect(withInstance).not.toContain('circular')
  })

  it('still distinguishes signatures by MCP server name and type', () => {
    const withInstance = (name: string) =>
      createClaudeCodeWarmQuerySignature({
        model: 'sonnet',
        mcpServers: { srv: { type: 'sdk', name, instance: { connect: vi.fn() } } }
      } as any)

    expect(withInstance('cherry')).not.toBe(withInstance('assistant'))
  })

  it('isolates warm queries between two Claude Code agents sharing the same configDir', async () => {
    const resume = 'e659f18e-cfec-4a88-b4eb-f78a73103922'
    const sharedEnv = { CLAUDE_CONFIG_DIR: '/test/claude' }
    const context = prepareClaudeBranch('session-1', '/test/claude', resume)
    contexts.activateContext(context.id, resume, { supersedeSession: false })
    const manager = new ClaudeCodeWarmQueryManager()
    const warm = warmQuery()
    buildWarmRequestMock.mockResolvedValueOnce({
      key: 'session-1',
      options: { model: 'sonnet', resume, systemPrompt: 'Agent A prompt', env: sharedEnv }
    })
    startupMock.mockResolvedValueOnce(warm)

    await manager.prewarmAgentSession('session-1')

    const mismatch = await manager.consume({
      key: 'session-1',
      options: { model: 'sonnet', resume, systemPrompt: 'Agent B prompt', env: sharedEnv }
    })
    expect(mismatch).toBeUndefined()
    expect(warm.close).toHaveBeenCalled()
  })
})
