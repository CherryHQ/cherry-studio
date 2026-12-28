import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type { RuntimeLoginHost } from '@cherrystudio/agent-runtime'
import { cursorLoginMethod } from '@cherrystudio/agent-runtime-cursor/cli'
import { agentService } from '@data/services/AgentService'
import '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import type { AgentSessionTurnTerminalEvent } from '@main/ai/agentSession/AgentSessionRuntimeService'
import type * as AcpDriver from '@main/ai/runtime/acp/acpDriver'
import { AcpManagement } from '@main/ai/runtime/acp/AcpManagement'
import { BaseService } from '@main/core/lifecycle/BaseService'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  broadcast: vi.fn(),
  cachePersist: new Map<string, unknown>(),
  turnListeners: new Set<(event: AgentSessionTurnTerminalEvent) => void>(),
  authenticateCursor: vi.fn(),
  readCursorAccount: vi.fn(),
  readCursorQuota: vi.fn(),
  logout: vi.fn(),
  openExternal: vi.fn().mockResolvedValue(undefined),
  resolveLocalAgentCli: vi.fn()
}))

vi.mock('@main/ai/runtime/acp/acpDriver', async (importOriginal) => ({
  ...(await importOriginal<typeof AcpDriver>()),
  logout: mocks.logout
}))

vi.mock('@cherrystudio/agent-runtime-cursor', () => ({
  bindCursorAccount: () => ({
    authenticate: mocks.authenticateCursor,
    readAccount: mocks.readCursorAccount,
    readSubscriptionUsage: mocks.readCursorQuota
  })
}))

vi.mock('electron', () => ({
  shell: { openExternal: mocks.openExternal }
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    CacheService: {
      getPersist: vi.fn((key: string) => mocks.cachePersist.get(key)),
      setPersist: vi.fn((key: string, value: unknown) => {
        mocks.cachePersist.set(key, value)
      })
    },
    IpcApiService: { send: mocks.send, broadcast: mocks.broadcast },
    AgentSessionRuntimeService: {
      getConnectedLocalRuntime: vi.fn(),
      getLocalSessionView: vi.fn(() => ({ info: null })),
      onTurnTerminal: vi.fn((listener: (event: AgentSessionTurnTerminalEvent) => void) => {
        mocks.turnListeners.add(listener)
        return { dispose: () => mocks.turnListeners.delete(listener) }
      })
    }
  })
})

vi.mock('../localAgentCli', () => ({
  resolveLocalAgentCli: mocks.resolveLocalAgentCli
}))

import { LocalAgentAuthService } from '../LocalAgentAuthService'

describe('LocalAgentAuthService', () => {
  setupTestDatabase()
  const service = new LocalAgentAuthService()
  let tmpDir: string

  afterAll(async () => {
    await service._doStop()
  })

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-agent-auth-'))
    mocks.send.mockReset()
    mocks.authenticateCursor.mockReset()
    mocks.readCursorAccount.mockReset().mockResolvedValue({ status: 'unknown' })
    mocks.readCursorQuota.mockReset()
    mocks.openExternal.mockReset().mockResolvedValue(undefined)
    mocks.logout.mockReset().mockResolvedValue(undefined)
    mocks.resolveLocalAgentCli.mockReset()
    vi.mocked(application.getPath).mockImplementation(() => tmpDir)
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('redacts rejected runtime credentials', async () => {
    const config: LocalAgentConfiguration = {
      presetId: 'cursor',
      enabled: false,
      args: [],
      env: { CURSOR_API_KEY: 'test-cursor-key' }
    }
    mocks.authenticateCursor.mockRejectedValueOnce(new Error('Invalid API key: test-cursor-key'))
    await expect(service.authenticate('invalid-key', config, 'cursor_api_key')).rejects.toThrow(
      /^Invalid API key: <redacted>$/
    )
  })

  it('only opens the displayed login URL after consent to that prompt from the initiating window', async () => {
    const config: LocalAgentConfiguration = { presetId: 'cursor', enabled: false, args: [], env: {} }
    const url = 'https://example.invalid/device'
    const { promise: prompted, resolve } = Promise.withResolvers<string>()
    mocks.send.mockImplementation((_, event, payload) => {
      if (event === 'ai.local_agents.auth_consent' && payload.prompt) resolve(payload.promptId)
    })
    mocks.authenticateCursor.mockImplementation(async (_, host: RuntimeLoginHost, signal: AbortSignal) => {
      expect(await host.confirmBrowser?.({ url, message: 'Approve the browser sign-in' }, signal)).toBe('accept')
    })

    const authentication = service.authenticate('browser-login', config, cursorLoginMethod.id, undefined, 'origin')
    const promptId = await prompted
    service.respondToBrowserConsent('browser-login', promptId, 'decline', 'another-window')
    service.respondToBrowserConsent('browser-login', 'another-prompt', 'decline', 'origin')
    expect(mocks.openExternal).not.toHaveBeenCalled()
    service.respondToBrowserConsent('browser-login', promptId, 'accept', 'origin')

    await authentication
    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(url)
  })

  it('attaches the confirmed login and keeps a model change made during sign-in', async () => {
    const config: LocalAgentConfiguration = { presetId: 'cursor', enabled: true, args: [], env: { PAGER: 'cat' } }
    const agent = agentService.createAgentWithId('saved-cursor', {
      name: 'Cursor',
      type: 'local',
      model: null,
      localRuntime: { ...config, account: { methodId: cursorLoginMethod.id, accountId: 'previous' } }
    })
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'personal' } })
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    mocks.authenticateCursor.mockImplementationOnce(() => {
      started.resolve()
      return finish.promise
    })

    const signingIn = service.authenticate(
      'browser-login',
      { ...config, presetId: 'opencode', env: { PAGER: 'false' } },
      cursorLoginMethod.id,
      undefined,
      'origin',
      agent.id
    )
    await started.promise
    agentService.updateAgent(agent.id, { localRuntime: { nativeModel: 'new-model' } })
    finish.resolve()
    await signingIn

    expect(agentService.getAgent(agent.id)?.localRuntime).toMatchObject({
      providerId: agent.localRuntime!.providerId,
      presetId: 'cursor',
      env: { PAGER: 'cat' },
      nativeModel: 'new-model',
      account: { methodId: cursorLoginMethod.id, accountId: 'personal' }
    })
  })

  it('rejects the login write if the Agent now uses a different provider', async () => {
    const config: LocalAgentConfiguration = { presetId: 'cursor', enabled: true, args: [], env: { PAGER: 'cat' } }
    const agent = agentService.createAgentWithId('switching-cursor', {
      name: 'Cursor',
      type: 'local',
      model: null,
      localRuntime: config
    })
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    mocks.authenticateCursor.mockImplementationOnce(() => {
      started.resolve()
      return finish.promise
    })
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'personal' } })

    const signingIn = service.authenticate('switch-login', config, cursorLoginMethod.id, undefined, 'origin', agent.id)
    await started.promise
    const switched = agentService.updateAgent(agent.id, { localRuntime: { env: { PAGER: 'more' } } })
    finish.resolve()

    await expect(signingIn).rejects.toThrow('Local agent connection changed during sign-in')
    expect(agentService.getAgent(agent.id)?.localRuntime).toEqual(switched?.localRuntime)
  })

  it.each([
    { patch: { browserControl: 'readonly' as const }, expected: 'available' },
    { patch: { nativeModel: 'new-model' }, expected: 'unavailable' }
  ])('rechecks the quota route after saving $patch', async ({ patch, expected }) => {
    const agent = agentService.createAgentWithId('quota-route', {
      name: 'Cursor',
      type: 'local',
      model: null,
      localRuntime: { presetId: 'cursor', enabled: true, nativeModel: 'original-model' }
    })
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    mocks.readCursorQuota.mockImplementationOnce(async () => {
      started.resolve()
      await finish.promise
      return { status: 'available', readAt: 1, windows: [] }
    })

    const reading = service.readSubscriptionUsage(agent.id)
    await started.promise
    agentService.updateAgent(agent.id, { localRuntime: patch })
    finish.resolve()

    await expect(reading).resolves.toMatchObject({ status: expected })
  })

  it('discards subscription quota if the bound account changes while the request is in flight', async () => {
    const agent = agentService.createAgentWithId('quota-cursor', {
      name: 'Cursor',
      type: 'local',
      model: null,
      localRuntime: {
        presetId: 'cursor',
        enabled: true,
        args: [],
        env: {},
        account: { methodId: cursorLoginMethod.id, accountId: 'personal' }
      }
    })
    mocks.readCursorAccount
      .mockResolvedValueOnce({ status: 'signed-in', account: { id: 'personal' } })
      .mockResolvedValueOnce({ status: 'signed-in', account: { id: 'work' } })
    mocks.readCursorQuota.mockResolvedValue({ status: 'available', readAt: 1, windows: [] })

    await expect(service.readSubscriptionUsage(agent.id)).resolves.toEqual({ status: 'unavailable' })
  })

  it('serves subscription quota again after a lifecycle restart', async () => {
    const agent = agentService.createAgentWithId('restart-cursor', {
      name: 'Cursor',
      type: 'local',
      model: null,
      localRuntime: {
        presetId: 'cursor',
        enabled: true,
        args: [],
        env: {},
        account: { methodId: cursorLoginMethod.id, accountId: 'personal' }
      }
    })
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'personal' } })
    mocks.readCursorQuota.mockResolvedValue({ status: 'available', readAt: 1, windows: [] })

    await service._doInit()
    await service._doStop()
    await service._doInit()

    await expect(service.readSubscriptionUsage(agent.id)).resolves.toMatchObject({ status: 'available' })
  })

  it('executes CLI auth shims (.cmd on Windows, shell script on POSIX), routes prompts to the requesting window and supports cancellation', async () => {
    const helper = path.join(tmpDir, 'auth-helper.mjs')
    await fs.writeFile(
      helper,
      [
        'if (process.argv[3] === "list") {',
        '  console.log(JSON.stringify([{ id: "opencode", connections: [{ type: "credential" }] }]));',
        '  process.exit(0);',
        '}',
        'console.log("Enter code: ABCD-EFGH");',
        'console.log("https://example.invalid/device?user_code=ABCD-EFGH");',
        'if (process.argv.includes("--hang")) setInterval(() => {}, 10_000);'
      ].join('\n'),
      'utf8'
    )

    const shim = path.join(tmpDir, process.platform === 'win32' ? 'fake-cli.cmd' : 'fake-cli.sh')
    if (process.platform === 'win32') {
      await fs.writeFile(shim, `@echo off\r\n"${process.execPath}" "${helper}" %*\r\n`, 'utf8')
    } else {
      await fs.writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${helper}" "$@"\n`, 'utf8')
      await fs.chmod(shim, 0o755)
    }

    const config: LocalAgentConfiguration = {
      presetId: 'opencode',
      enabled: true,
      args: [],
      env: {}
    }
    mocks.resolveLocalAgentCli.mockResolvedValue({
      executable: shim,
      source: 'system',
      env: { ...process.env }
    })

    await service.authenticate('req-ok', config, 'opencode-console', undefined, 'origin')

    expect(mocks.send).toHaveBeenCalledWith('origin', 'ai.local_agents.auth_prompt', {
      requestId: 'req-ok',
      url: 'https://example.invalid/device?user_code=ABCD-EFGH',
      code: 'ABCD-EFGH'
    })
    expect(mocks.openExternal).toHaveBeenCalledWith('https://example.invalid/device?user_code=ABCD-EFGH')

    // Verify cancelling a hanging CLI auth process settles cleanly without throwing EINVAL or hanging.
    const hanging = path.join(tmpDir, process.platform === 'win32' ? 'hang-cli.cmd' : 'hang-cli.sh')
    if (process.platform === 'win32') {
      await fs.writeFile(hanging, `@echo off\r\n"${process.execPath}" "${helper}" --hang %*\r\n`, 'utf8')
    } else {
      await fs.writeFile(hanging, `#!/bin/sh\nexec "${process.execPath}" "${helper}" --hang "$@"\n`, 'utf8')
      await fs.chmod(hanging, 0o755)
    }
    mocks.resolveLocalAgentCli.mockResolvedValue({
      executable: hanging,
      source: 'system',
      env: { ...process.env }
    })

    const { promise: cancelPrompt, resolve: confirmedPrompt } = Promise.withResolvers<void>()
    mocks.send.mockImplementation((windowId, event, payload) => {
      if (windowId === 'origin' && event === 'ai.local_agents.auth_prompt' && payload.requestId === 'req-cancel')
        confirmedPrompt()
    })
    const authPromise = service.authenticate('req-cancel', config, 'opencode-console', undefined, 'origin')
    const rejection = expect(authPromise).rejects.toThrow('Authentication cancelled')
    await cancelPrompt
    await service.cancel('req-cancel', 'other-window')
    await service.cancel('req-cancel', 'origin')
    await rejection
  })

  it.each([{ presetId: 'antigravity-acp' }, { executableOverride: '/custom/acp' }])(
    'refreshes sibling sessions and failures on shared logout for %o',
    async (cli) => {
      const first = { ...cli, enabled: true, args: [], env: {}, providerId: 'one' }
      const second = { ...first, providerId: 'two' }
      const isolated = { ...first, providerId: 'three', env: { HOME: '/private' } }
      service.recordAuthenticationFailure(second)
      service.recordAuthenticationFailure(isolated)
      const before = service.getAccountGeneration(second)
      await service.logout(first)
      expect(service.getAccountGeneration(second)).toBeGreaterThan(before)
      expect(service.isAuthenticationInvalidated(second)).toBe(false)
      expect(service.isAuthenticationInvalidated(isolated)).toBe(true)
    }
  )

  it('logs out ACP agents, clears saved localAccount, rejects non-ACP presets, and redacts secrets on error', async () => {
    const savedConfig: LocalAgentConfiguration = {
      presetId: 'antigravity-acp',
      enabled: true,
      args: [],
      env: { PAGER: 'cat' }
    }
    const agent = agentService.createAgentWithId('acp-logout-agent', {
      name: 'Antigravity',
      type: 'local',
      model: null,
      localRuntime: { ...savedConfig, account: { methodId: 'oauth-personal', accountId: 'user@example.test' } }
    })
    expect(agentService.getAgent(agent.id)?.localRuntime?.account).toEqual({
      methodId: 'oauth-personal',
      accountId: 'user@example.test'
    })

    await service.logout(savedConfig, agent.id)
    expect(mocks.logout).toHaveBeenCalledWith(
      expect.objectContaining({ presetId: 'antigravity-acp', env: { PAGER: 'cat' } }),
      expect.any(AbortSignal)
    )
    expect(agentService.getAgent(agent.id)?.localRuntime?.account).toBeUndefined()

    const secretConfig: LocalAgentConfiguration = {
      presetId: 'antigravity-acp',
      enabled: true,
      args: [],
      env: { GEMINI_API_KEY: 'secret-acp-token' }
    }
    mocks.logout.mockRejectedValueOnce(new Error('Failed with secret-acp-token'))
    await expect(service.logout(secretConfig)).rejects.toThrow('Failed with <redacted>')

    await expect(service.logout({ presetId: 'cursor', enabled: true, args: [], env: {} })).rejects.toThrow(
      'Sign-out is not supported by this agent'
    )
  })
})

describe('subscription usage caching and backoff', () => {
  setupTestDatabase()
  let quotaService: LocalAgentAuthService

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
    mocks.readCursorAccount.mockReset().mockResolvedValue({ status: 'unknown' })
    mocks.readCursorQuota.mockReset()
    BaseService.resetInstances()
    quotaService = new LocalAgentAuthService()
  })

  afterEach(async () => {
    vi.useRealTimers()
    await quotaService?._doStop()
  })

  const createCursorAgent = (id = 'cursor-quota-agent') =>
    agentService.createAgentWithId(id, {
      name: 'Cursor',
      type: 'local',
      model: null,
      localRuntime: { presetId: 'cursor', enabled: true, args: [], env: {} }
    })

  it('never enters ACP management to discover quota on a stopped OpenClaw gateway', async () => {
    const agent = agentService.createAgentWithId('openclaw', {
      name: 'OpenClaw',
      type: 'local',
      model: null,
      localRuntime: { presetId: 'openclaw', enabled: true }
    })
    const probe = vi
      .spyOn(AcpManagement.prototype, 'readSubscriptionUsage')
      .mockResolvedValue({ status: 'unsupported' })
    try {
      expect(await quotaService.readSubscriptionUsage(agent.id)).toEqual({ status: 'unsupported' })
      expect(probe).not.toHaveBeenCalled()
    } finally {
      probe.mockRestore()
    }
  })

  it('allows an undeclared ACP quota reader only after the live session negotiated support', async () => {
    const agent = agentService.createAgentWithId('qwen', {
      name: 'Qwen',
      type: 'local',
      model: null,
      localRuntime: { presetId: 'qwen', enabled: true }
    })
    const session = agentSessionService.create({ agentId: agent.id, name: 'Qwen', workspace: { type: 'system' } })
    const usage = { status: 'available' as const, readAt: 1, windows: [] }
    const probe = vi.spyOn(AcpManagement.prototype, 'readSubscriptionUsage').mockResolvedValue(usage)
    const runtime = application.get('AgentSessionRuntimeService')
    vi.mocked(runtime.getConnectedLocalRuntime).mockReturnValue(agent.localRuntime)
    const view = vi.mocked(runtime.getLocalSessionView)
    try {
      expect(await quotaService.readSubscriptionUsage(agent.id, session.id)).toEqual({ status: 'unsupported' })
      expect(probe).not.toHaveBeenCalled()
      view.mockReturnValue({ info: { models: [], images: false, resume: true, subscriptionUsage: true } })
      expect(await quotaService.readSubscriptionUsage(agent.id, session.id)).toEqual(usage)
    } finally {
      vi.mocked(runtime.getConnectedLocalRuntime).mockReset()
      view.mockReturnValue({ info: null })
      probe.mockRestore()
    }
  })

  it('invalidates shared Cursor browser quota on sibling login while retaining independent API key quota', async () => {
    const browser = {
      presetId: 'cursor',
      enabled: true,
      args: [],
      env: {},
      account: { methodId: cursorLoginMethod.id, accountId: 'A' }
    }
    const first = agentService.createAgentWithId('first', {
      name: 'First',
      type: 'local',
      model: null,
      localRuntime: browser
    })
    const second = createCursorAgent('second')
    const isolated = agentService.createAgentWithId('isolated', {
      name: 'API',
      type: 'local',
      model: null,
      localRuntime: { presetId: 'cursor', enabled: true, account: { methodId: 'cursor_api_key' } }
    })
    const usage = { status: 'available', readAt: 1, windows: [] }
    mocks.readCursorQuota.mockResolvedValue(usage)
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'A', email: 'a@example.org' } })
    await quotaService.readSubscriptionUsage(first.id)
    await quotaService.readSubscriptionUsage(isolated.id)
    mocks.authenticateCursor.mockResolvedValue(undefined)
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'B', email: 'b@example.org' } })
    quotaService.recordAuthenticationFailure(first.localRuntime!)
    const before = quotaService.getAccountGeneration(first.localRuntime!)
    await quotaService.authenticate('switch', browser, cursorLoginMethod.id, undefined, null, second.id)

    expect(quotaService.getAccountGeneration(first.localRuntime!)).toBeGreaterThan(before)
    expect(quotaService.isAuthenticationInvalidated(first.localRuntime!)).toBe(false)
    expect(quotaService.getAccountGeneration(isolated.localRuntime!)).toBe(0)
    expect(await quotaService.readSubscriptionUsage(first.id)).toEqual({ status: 'unavailable' })
    expect(await quotaService.readSubscriptionUsage(isolated.id)).toMatchObject(usage)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)
  })

  it('keeps a sibling account and its cached quota available after a runtime auth failure', async () => {
    const work = createCursorAgent('work')
    const personal = createCursorAgent('personal')
    const usage = { status: 'available', readAt: 123, windows: [] }
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { email: 'personal@example.org' } })
    mocks.readCursorQuota.mockResolvedValueOnce(usage).mockResolvedValueOnce({ status: 'signed-out' })
    expect(await quotaService.readSubscriptionUsage(personal.id)).toEqual({
      ...usage,
      accountEmail: 'personal@example.org'
    })
    expect(await quotaService.readSubscriptionUsage(work.id)).toEqual({ status: 'signed-out' })
    quotaService.recordAuthenticationFailure(work.localRuntime!)
    expect(await quotaService.readAccount(work.localRuntime!)).toEqual({ status: 'signed-out' })
    expect(await quotaService.readAccount(personal.localRuntime!)).toMatchObject({
      status: 'signed-in',
      account: { email: 'personal@example.org' }
    })
    expect(await quotaService.readSubscriptionUsage(personal.id)).toEqual({
      ...usage,
      accountEmail: 'personal@example.org'
    })
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)
  })

  it('shares cached available quota across sessions within the 5-minute cooldown and re-probes after expiry or force', async () => {
    const agent = createCursorAgent()
    const sessionOne = agentSessionService.create({
      agentId: agent.id,
      name: 'Session 1',
      workspace: { type: 'system' }
    })
    const sessionTwo = agentSessionService.create({
      agentId: agent.id,
      name: 'Session 2',
      workspace: { type: 'system' }
    })
    const first = { status: 'available' as const, readAt: 100, windows: [] }
    const second = { status: 'available' as const, readAt: 200, windows: [] }
    const third = { status: 'available' as const, readAt: 300, windows: [] }
    mocks.readCursorQuota.mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(third)

    await expect(quotaService.readSubscriptionUsage(agent.id, sessionOne.id)).resolves.toEqual(first)
    await expect(quotaService.readSubscriptionUsage(agent.id, sessionTwo.id)).resolves.toEqual(first)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(1)

    await expect(quotaService.readSubscriptionUsage(agent.id, sessionTwo.id, { force: true })).resolves.toEqual(second)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)

    vi.advanceTimersByTime(5 * 60_000 - 1)
    await expect(quotaService.readSubscriptionUsage(agent.id, sessionOne.id)).resolves.toEqual(second)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)

    vi.advanceTimersByTime(1)
    await expect(quotaService.readSubscriptionUsage(agent.id, sessionOne.id)).resolves.toEqual(third)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(3)
  })

  it.each(['unsupported' as const, 'signed-out' as const])(
    'caches %s in memory for 30 minutes and clears on agent invalidation',
    async (negativeStatus) => {
      const agent = createCursorAgent(`cursor-${negativeStatus}`)
      mocks.readCursorQuota
        .mockResolvedValueOnce({ status: negativeStatus })
        .mockResolvedValueOnce({ status: 'available', readAt: 500, windows: [] })

      await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual({ status: negativeStatus })
      await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual({ status: negativeStatus })
      expect(mocks.readCursorQuota).toHaveBeenCalledTimes(1)

      quotaService.invalidateAgentSubscriptionUsage(agent.id)
      await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toMatchObject({ status: 'available' })
      expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)
    }
  )

  it('backs off unavailable errors exponentially while preserving last available snapshot for non-forced reads', async () => {
    const agent = createCursorAgent('cursor-backoff')
    const snapshot = { status: 'available' as const, readAt: 100, windows: [] }
    const recovered = { status: 'available' as const, readAt: 900, windows: [] }
    mocks.readCursorQuota
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValueOnce(recovered)

    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)

    vi.advanceTimersByTime(5 * 60_000)
    // First failure after cooldown: non-forced read returns last known snapshot and sets 30s backoff.
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)

    // Forced read surfaces unavailable and escalates backoff to 60s.
    await expect(quotaService.readSubscriptionUsage(agent.id, undefined, { force: true })).resolves.toEqual({
      status: 'unavailable'
    })
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(3)

    // Within 60s backoff window: no probe is launched and last available snapshot is still returned.
    vi.advanceTimersByTime(59_000)
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(3)

    vi.advanceTimersByTime(1_000)
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(recovered)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(4)
  })

  it('records a deadline timeout as a failure so backoff applies and the last snapshot survives', async () => {
    const agent = createCursorAgent('cursor-deadline')
    const snapshot = { status: 'available' as const, readAt: 100, windows: [] }
    mocks.readCursorQuota.mockResolvedValueOnce(snapshot).mockImplementation(
      (signal: AbortSignal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
    )

    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)

    vi.advanceTimersByTime(5 * 60_000)
    const timedOut = quotaService.readSubscriptionUsage(agent.id)
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(timedOut).resolves.toEqual(snapshot)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)

    // The timeout must start a fresh 30s backoff instead of allowing an immediate re-probe.
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)

    vi.advanceTimersByTime(30_000)
    mocks.readCursorQuota.mockResolvedValueOnce(snapshot)
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(3)
  })

  it('caches deadline backoff and preserves snapshot when pre-read account verification times out', async () => {
    const agent = agentService.createAgentWithId('cursor-precheck-deadline', {
      name: 'Cursor',
      type: 'local',
      model: null,
      localRuntime: {
        presetId: 'cursor',
        enabled: true,
        args: [],
        env: {},
        account: { methodId: cursorLoginMethod.id, accountId: 'user@example.test' }
      }
    })
    const snapshot = { status: 'available' as const, readAt: 100, windows: [] }
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'user@example.test' } })
    mocks.readCursorQuota.mockResolvedValueOnce(snapshot)

    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)
    expect(mocks.readCursorAccount).toHaveBeenCalledTimes(2)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(5 * 60_000)
    mocks.readCursorAccount.mockImplementationOnce(
      (signal: AbortSignal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ status: 'unknown' }), { once: true })
        })
    )

    const timedOut = quotaService.readSubscriptionUsage(agent.id)
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(timedOut).resolves.toEqual(snapshot)
    expect(mocks.readCursorAccount).toHaveBeenCalledTimes(3)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(1)

    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)
    expect(mocks.readCursorAccount).toHaveBeenCalledTimes(3)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(1)
  })

  it('caches deadline backoff and discards unverified usage when post-read account verification times out', async () => {
    const agent = agentService.createAgentWithId('cursor-postcheck-deadline', {
      name: 'Cursor',
      type: 'local',
      model: null,
      localRuntime: {
        presetId: 'cursor',
        enabled: true,
        args: [],
        env: {},
        account: { methodId: cursorLoginMethod.id, accountId: 'user@example.test' }
      }
    })
    const snapshot = { status: 'available' as const, readAt: 100, windows: [] }
    const unverifiedFresh = { status: 'available' as const, readAt: 999, windows: [] }
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'user@example.test' } })
    mocks.readCursorQuota.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(unverifiedFresh)

    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)

    vi.advanceTimersByTime(5 * 60_000)
    mocks.readCursorAccount
      .mockResolvedValueOnce({ status: 'signed-in', account: { id: 'user@example.test' } })
      .mockImplementationOnce(
        (signal: AbortSignal) =>
          new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve({ status: 'unknown' }), { once: true })
          })
      )

    const timedOut = quotaService.readSubscriptionUsage(agent.id)
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(timedOut).resolves.toEqual(snapshot)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)

    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)
    expect(mocks.readCursorAccount).toHaveBeenCalledTimes(4)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)
  })

  it('discards snapshot without caching backoff on a genuine account mismatch', async () => {
    const agent = agentService.createAgentWithId('cursor-account-mismatch', {
      name: 'Cursor',
      type: 'local',
      model: null,
      localRuntime: {
        presetId: 'cursor',
        enabled: true,
        args: [],
        env: {},
        account: { methodId: cursorLoginMethod.id, accountId: 'user@example.test' }
      }
    })
    const snapshot = { status: 'available' as const, readAt: 100, windows: [] }
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'user@example.test' } })
    mocks.readCursorQuota.mockResolvedValueOnce(snapshot)

    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)

    vi.advanceTimersByTime(5 * 60_000)
    mocks.readCursorAccount.mockResolvedValueOnce({ status: 'signed-in', account: { id: 'other@example.test' } })
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual({ status: 'unavailable' })

    // Next read can re-probe immediately because genuine mismatch is not cached as backoff.
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'user@example.test' } })
    mocks.readCursorQuota.mockResolvedValueOnce(snapshot)
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)
  })

  it('evicts cached quota on forced-refresh account mismatch within cooldown so later non-forced reads do not resurrect it', async () => {
    const agent = agentService.createAgentWithId('cursor-forced-mismatch-cache', {
      name: 'Cursor',
      type: 'local',
      model: null,
      localRuntime: {
        presetId: 'cursor',
        enabled: true,
        args: [],
        env: {},
        account: { methodId: cursorLoginMethod.id, accountId: 'user@example.test' }
      }
    })
    const snapshot = { status: 'available' as const, readAt: 100, windows: [] }
    const recovered = { status: 'available' as const, readAt: 200, windows: [] }
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'user@example.test' } })
    mocks.readCursorQuota.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(recovered)

    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)

    vi.advanceTimersByTime(60_000)
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'other@example.test' } })
    await expect(quotaService.readSubscriptionUsage(agent.id, undefined, { force: true })).resolves.toEqual({
      status: 'unavailable'
    })

    // Non-forced read within the original cooldown must not resurrect the mismatched account's cached snapshot.
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual({ status: 'unavailable' })
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(1)

    // Restoring the matching account still probes immediately without backoff.
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'user@example.test' } })
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(recovered)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)
  })

  it('evicts last available snapshot on post-read account mismatch so a subsequent transient error cannot resurrect it', async () => {
    const agent = agentService.createAgentWithId('cursor-post-mismatch-cache', {
      name: 'Cursor',
      type: 'local',
      model: null,
      localRuntime: {
        presetId: 'cursor',
        enabled: true,
        args: [],
        env: {},
        account: { methodId: cursorLoginMethod.id, accountId: 'user@example.test' }
      }
    })
    const snapshot = { status: 'available' as const, readAt: 100, windows: [] }
    const staleRead = { status: 'available' as const, readAt: 200, windows: [] }
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'user@example.test' } })
    mocks.readCursorQuota
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(staleRead)
      .mockResolvedValueOnce({ status: 'unavailable' })

    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)

    vi.advanceTimersByTime(5 * 60_000)
    mocks.readCursorAccount
      .mockResolvedValueOnce({ status: 'signed-in', account: { id: 'user@example.test' } })
      .mockResolvedValueOnce({ status: 'signed-in', account: { id: 'other@example.test' } })
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual({ status: 'unavailable' })

    // Next read fails transiently after account matches again: must not fall back to pre-mismatch snapshot.
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual({ status: 'unavailable' })
  })

  it('preserves verified snapshot when pre-read identity lookup is inconclusive before deadline', async () => {
    const agent = agentService.createAgentWithId('cursor-precheck-inconclusive', {
      name: 'Cursor',
      type: 'local',
      model: null,
      localRuntime: {
        presetId: 'cursor',
        enabled: true,
        args: [],
        env: {},
        account: { methodId: cursorLoginMethod.id, accountId: 'user@example.test' }
      }
    })
    const snapshot = { status: 'available' as const, readAt: 100, windows: [] }
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'user@example.test' } })
    mocks.readCursorQuota.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ status: 'unavailable' })

    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(5 * 60_000)
    mocks.readCursorAccount.mockResolvedValueOnce({ status: 'unknown' })
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual({ status: 'unavailable' })
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(1)

    // Later non-forced read verifies the same account while quota fails transiently: must preserve snapshot.
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)
  })

  it('discards unverified quota and preserves verified snapshot when post-read identity lookup is inconclusive before deadline', async () => {
    const agent = agentService.createAgentWithId('cursor-postcheck-inconclusive', {
      name: 'Cursor',
      type: 'local',
      model: null,
      localRuntime: {
        presetId: 'cursor',
        enabled: true,
        args: [],
        env: {},
        account: { methodId: cursorLoginMethod.id, accountId: 'user@example.test' }
      }
    })
    const snapshot = { status: 'available' as const, readAt: 100, windows: [] }
    const unverifiedFresh = { status: 'available' as const, readAt: 999, windows: [] }
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'user@example.test' } })
    mocks.readCursorQuota
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(unverifiedFresh)
      .mockResolvedValueOnce({ status: 'unavailable' })

    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)

    vi.advanceTimersByTime(5 * 60_000)
    mocks.readCursorAccount
      .mockResolvedValueOnce({ status: 'signed-in', account: { id: 'user@example.test' } })
      .mockResolvedValueOnce({ status: 'unknown' })
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual({ status: 'unavailable' })
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)

    // Later non-forced read verifies the same account while quota fails transiently: must serve preserved snapshot.
    await expect(quotaService.readSubscriptionUsage(agent.id)).resolves.toEqual(snapshot)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(3)
  })

  it('returns unsupported instead of throwing when reading subscription usage for a missing or deleted session', async () => {
    const agent = createCursorAgent('cursor-missing-session')
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Deleted Session',
      workspace: { type: 'system' }
    })

    await expect(quotaService.readSubscriptionUsage(agent.id, 'missing-session-id')).resolves.toEqual({
      status: 'unsupported'
    })

    agentSessionService.delete(session.id)
    await expect(quotaService.readSubscriptionUsage(agent.id, session.id)).resolves.toEqual({
      status: 'unsupported'
    })
    expect(mocks.readCursorQuota).not.toHaveBeenCalled()
  })

  it('discards an in-flight probe cleanly as unavailable when the session is deleted mid-read', async () => {
    mocks.broadcast.mockReset()
    const agent = createCursorAgent('cursor-deleted-mid-read')
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Mid-read Deleted Session',
      workspace: { type: 'system' }
    })
    const started = Promise.withResolvers<void>()
    const deferred = Promise.withResolvers<{ status: 'available'; readAt: number; windows: [] }>()
    mocks.readCursorQuota.mockImplementationOnce(() => {
      started.resolve()
      return deferred.promise
    })

    const viewMock = vi.mocked(application.get('AgentSessionRuntimeService').getLocalSessionView)
    viewMock
      .mockImplementationOnce(() => ({ info: null }))
      .mockImplementationOnce((id: string) => {
        agentSessionService.getById(id)
        return { info: null }
      })

    try {
      const reading = quotaService.readSubscriptionUsage(agent.id, session.id)
      await started.promise

      agentSessionService.delete(session.id)
      deferred.resolve({ status: 'available', readAt: 100, windows: [] })

      await expect(reading).resolves.toEqual({ status: 'unavailable' })
      expect(mocks.broadcast).not.toHaveBeenCalled()
      await expect(quotaService.readSubscriptionUsage(agent.id, session.id)).resolves.toEqual({
        status: 'unsupported'
      })
    } finally {
      deferred.resolve({ status: 'available', readAt: 100, windows: [] })
      viewMock.mockImplementation(() => ({ info: null }))
    }
  })

  it('rethrows unexpected database errors during session lookup', async () => {
    const agent = createCursorAgent('cursor-session-db-error')
    const getByIdSpy = vi.spyOn(agentSessionService, 'getById').mockImplementationOnce(() => {
      throw new Error('db failure')
    })
    try {
      await expect(quotaService.readSubscriptionUsage(agent.id, 'session-err')).rejects.toThrow('db failure')
    } finally {
      getByIdSpy.mockRestore()
    }
  })
})

describe('subscription usage lifecycle triggers', () => {
  setupTestDatabase()
  let quotaService: LocalAgentAuthService

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
    mocks.broadcast.mockReset()
    mocks.cachePersist.clear()
    mocks.turnListeners.clear()
    mocks.readCursorAccount.mockReset().mockResolvedValue({ status: 'unknown' })
    mocks.readCursorQuota.mockReset()
    BaseService.resetInstances()
    quotaService = new LocalAgentAuthService()
  })

  afterEach(async () => {
    vi.useRealTimers()
    await quotaService?._doStop()
  })

  const createCursorAgent = (id: string, overrides?: { enabled?: boolean }) =>
    agentService.createAgentWithId(id, {
      name: `Cursor ${id}`,
      type: 'local',
      model: null,
      localRuntime: {
        presetId: 'cursor',
        enabled: overrides?.enabled ?? true,
        args: [],
        env: {}
      }
    })

  it('prewarms, records prewarm agent, and broadcasts when a local agent is enabled', async () => {
    const agent = createCursorAgent('cursor-enable')
    const available = { status: 'available' as const, readAt: 100, windows: [] }
    const broadcasted = Promise.withResolvers<void>()
    mocks.readCursorQuota.mockResolvedValueOnce(available)
    mocks.broadcast.mockImplementation((event) => {
      if (event === 'ai.local_agents.subscription_usage_updated') broadcasted.resolve()
    })

    quotaService.onLocalAgentEnabled(agent.id)
    await broadcasted.promise

    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(1)
    expect(mocks.cachePersist.get('local_agent.subscription_usage.prewarm_agents')).toEqual({
      [agent.id]: Date.now()
    })
    expect(mocks.broadcast).toHaveBeenCalledWith('ai.local_agents.subscription_usage_updated', {
      agentId: agent.id,
      usage: available
    })
  })

  it('aborts in-flight probes, clears cache, unmarks prewarm list, and broadcasts unsupported when disabled', async () => {
    const agent = createCursorAgent('cursor-disable')
    mocks.cachePersist.set('local_agent.subscription_usage.prewarm_agents', { [agent.id]: 123 })
    const started = Promise.withResolvers<void>()
    const aborted = Promise.withResolvers<boolean>()
    mocks.readCursorQuota.mockImplementationOnce((signal: AbortSignal) => {
      started.resolve()
      return new Promise((_, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted.resolve(true)
            reject(new Error('Aborted'))
          },
          { once: true }
        )
      })
    })

    const reading = quotaService.readSubscriptionUsage(agent.id)
    await started.promise

    quotaService.onLocalAgentDisabled(agent.id)
    await expect(aborted.promise).resolves.toBe(true)
    await expect(reading).resolves.toEqual({ status: 'unavailable' })
    expect(mocks.cachePersist.get('local_agent.subscription_usage.prewarm_agents')).toEqual({})
    expect(mocks.broadcast).toHaveBeenCalledWith('ai.local_agents.subscription_usage_updated', {
      agentId: agent.id,
      usage: { status: 'unsupported' }
    })
  })

  it('prewarms only previously available enabled agents on startup with bounded concurrency and prunes stale entries', async () => {
    const a1 = createCursorAgent('startup-a1')
    const a2 = createCursorAgent('startup-a2')
    const a3 = createCursorAgent('startup-a3')
    const disabled = createCursorAgent('startup-disabled', { enabled: false })
    const relay = agentService.createAgentWithId('startup-relay', {
      name: 'Relay Cursor',
      type: 'local',
      model: null,
      localRuntime: {
        presetId: 'cursor',
        enabled: true,
        args: [],
        env: {},
        sourceModelId: 'relay::claude-sonnet',
        sourceModelViaGateway: true
      }
    })
    createCursorAgent('startup-unrecorded')

    mocks.cachePersist.set('local_agent.subscription_usage.prewarm_agents', {
      [a1.id]: 1,
      [a2.id]: 2,
      [a3.id]: 3,
      [disabled.id]: 4,
      [relay.id]: 5,
      'deleted-agent': 6
    })

    let inFlight = 0
    let maxInFlight = 0
    const pending: Array<() => void> = []
    const twoActive = Promise.withResolvers<void>()
    const thirdStarted = Promise.withResolvers<void>()
    let startedCount = 0
    mocks.readCursorQuota.mockImplementation(
      () =>
        new Promise((resolve) => {
          inFlight += 1
          startedCount += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          if (startedCount === 2) twoActive.resolve()
          if (startedCount === 3) thirdStarted.resolve()
          pending.push(() => {
            inFlight -= 1
            resolve({ status: 'available', readAt: 500, windows: [] })
          })
        })
    )

    await quotaService._doInit()
    expect(mocks.readCursorQuota).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(2_000)
    await twoActive.promise
    // Only a1, a2, a3 are eligible, and concurrency is capped at 2.
    expect(maxInFlight).toBe(2)
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)
    expect(
      Object.keys(
        (mocks.cachePersist.get('local_agent.subscription_usage.prewarm_agents') as Record<string, number>) ?? {}
      )
    ).toEqual([a1.id, a2.id, a3.id])

    pending.shift()?.()
    await thirdStarted.promise
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(3)
    expect(maxInFlight).toBe(2)
    while (pending.length) pending.shift()?.()
  })

  it('refreshes quota on turn completion only after cooldown expiry and ignores row-roll boundaries', async () => {
    const agent = createCursorAgent('turn-refresh')
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Turn Session',
      workspace: { type: 'system' }
    })
    const initial = { status: 'available' as const, readAt: 100, windows: [] }
    const updated = { status: 'available' as const, readAt: 200, windows: [] }
    mocks.readCursorQuota.mockResolvedValueOnce(initial).mockResolvedValueOnce(updated)

    await quotaService._doInit()
    await expect(quotaService.readSubscriptionUsage(agent.id, session.id)).resolves.toEqual(initial)
    mocks.broadcast.mockClear()

    const emitTurn = (boundary: 'turn' | 'row-roll') => {
      for (const listener of mocks.turnListeners) {
        listener({ sessionId: session.id, assistantMessageId: 'm1', status: 'success', boundary })
      }
    }

    // Within 5-minute cooldown: turn completion does not launch another probe.
    emitTurn('turn')
    await Promise.resolve()
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(1)
    expect(mocks.broadcast).not.toHaveBeenCalled()

    // Advance past 5-minute cooldown, row-roll boundary is still ignored.
    vi.advanceTimersByTime(5 * 60_000)
    emitTurn('row-roll')
    await Promise.resolve()
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(1)

    // Real turn completion after cooldown probes silently and broadcasts the fresh usage.
    const broadcasted = Promise.withResolvers<void>()
    mocks.broadcast.mockImplementation((event) => {
      if (event === 'ai.local_agents.subscription_usage_updated') broadcasted.resolve()
    })
    emitTurn('turn')
    await broadcasted.promise
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(2)
    expect(mocks.broadcast).toHaveBeenCalledWith('ai.local_agents.subscription_usage_updated', {
      agentId: agent.id,
      usage: updated
    })
  })

  it('records failure backoff after a post-turn account check deadline so the next turn does not probe immediately', async () => {
    const agent = agentService.createAgentWithId('turn-account-deadline', {
      name: 'Cursor Turn Deadline',
      type: 'local',
      model: null,
      localRuntime: {
        presetId: 'cursor',
        enabled: true,
        args: [],
        env: {},
        account: { methodId: cursorLoginMethod.id, accountId: 'user@example.test' }
      }
    })
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Turn Deadline Session',
      workspace: { type: 'system' }
    })

    await quotaService._doInit()
    const emitTurn = () => {
      for (const listener of mocks.turnListeners) {
        listener({ sessionId: session.id, assistantMessageId: 'm1', status: 'success', boundary: 'turn' })
      }
    }

    mocks.readCursorAccount.mockImplementationOnce(
      (signal: AbortSignal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ status: 'unknown' }), { once: true })
        })
    )

    emitTurn()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mocks.readCursorAccount).toHaveBeenCalledTimes(1)
    expect(mocks.readCursorQuota).not.toHaveBeenCalled()

    // Second turn inside the 30s failure backoff window must not start another probe.
    emitTurn()
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.readCursorAccount).toHaveBeenCalledTimes(1)
    expect(mocks.readCursorQuota).not.toHaveBeenCalled()

    // Once failure backoff expires, the next turn probes and recovers.
    const available = { status: 'available' as const, readAt: 300, windows: [] }
    const broadcasted = Promise.withResolvers<void>()
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { id: 'user@example.test' } })
    mocks.readCursorQuota.mockResolvedValueOnce(available)
    mocks.broadcast.mockImplementation((event) => {
      if (event === 'ai.local_agents.subscription_usage_updated') broadcasted.resolve()
    })

    vi.advanceTimersByTime(30_000)
    emitTurn()
    await broadcasted.promise
    expect(mocks.readCursorQuota).toHaveBeenCalledTimes(1)
  })

  it('ignores turn completion for a missing or deleted session without throwing', async () => {
    const agent = createCursorAgent('turn-deleted-session')
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Turn Deleted Session',
      workspace: { type: 'system' }
    })

    await quotaService._doInit()
    agentSessionService.delete(session.id)

    expect(() => {
      for (const listener of mocks.turnListeners) {
        listener({ sessionId: session.id, assistantMessageId: 'm1', status: 'success', boundary: 'turn' })
        listener({ sessionId: 'missing-session-id', assistantMessageId: 'm2', status: 'success', boundary: 'turn' })
      }
    }).not.toThrow()

    await Promise.resolve()
    expect(mocks.readCursorQuota).not.toHaveBeenCalled()
  })

  it('invalidates cached account probes on runtime auth failure until re-authentication succeeds', async () => {
    const config: LocalAgentConfiguration = {
      presetId: 'cursor',
      enabled: true,
      args: [],
      env: {}
    }
    mocks.readCursorAccount.mockResolvedValue({ status: 'signed-in', account: { displayName: 'Yinsen' } })

    expect(await quotaService.readAccount(config)).toEqual({ status: 'signed-in', account: { displayName: 'Yinsen' } })
    const initialGeneration = quotaService.getAccountGeneration(config)

    quotaService.recordAuthenticationFailure(config)
    expect(quotaService.isAuthenticationInvalidated(config)).toBe(true)
    expect(quotaService.getAccountGeneration(config)).toBeGreaterThan(initialGeneration)
    expect(await quotaService.readAccount(config)).toEqual({ status: 'signed-out' })

    // A cancelled or failed login must keep the session marked as signed-out.
    mocks.authenticateCursor.mockRejectedValueOnce(new Error('Authentication cancelled'))
    await expect(quotaService.authenticate('retry-cancel', config, cursorLoginMethod.id)).rejects.toThrow(
      'Authentication cancelled'
    )
    expect(quotaService.isAuthenticationInvalidated(config)).toBe(true)
    expect(await quotaService.readAccount(config)).toEqual({ status: 'signed-out' })

    // A completed login clears the invalidation and advances the generation again.
    const beforeReauthGeneration = quotaService.getAccountGeneration(config)
    mocks.authenticateCursor.mockResolvedValueOnce(undefined)
    await quotaService.authenticate('retry-ok', config, cursorLoginMethod.id)
    expect(quotaService.isAuthenticationInvalidated(config)).toBe(false)
    expect(quotaService.getAccountGeneration(config)).toBeGreaterThan(beforeReauthGeneration)
    expect(await quotaService.readAccount(config)).toEqual({ status: 'signed-in', account: { displayName: 'Yinsen' } })

    // A successful runtime turn also clears invalidation directly.
    quotaService.recordAuthenticationFailure(config)
    expect(await quotaService.readAccount(config)).toEqual({ status: 'signed-out' })
    quotaService.clearAuthenticationFailure(config)
    expect(await quotaService.readAccount(config)).toEqual({ status: 'signed-in', account: { displayName: 'Yinsen' } })
  })
})
