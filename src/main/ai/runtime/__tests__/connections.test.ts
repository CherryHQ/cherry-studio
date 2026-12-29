import { mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { ToolApprovalPromptSchema, type ToolApprovalOption } from '@cherrystudio/agent-runtime/tools'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { BaseService } from '@main/core/lifecycle'
import { t } from '@main/i18n'
import { LocalAgentAuthService } from '@main/services/localRuntime/LocalAgentAuthService'
import type * as ShellEnv from '@main/utils/shellEnv'
import { type LocalAgentConfiguration, LocalAgentModelCatalogSchema } from '@shared/ai/localAgent'
import { readCherryCallMeta } from '@shared/data/types/uiParts'
import { CodeCli, DEEPSEEK_HARNESS_GATEWAY_ROUTE } from '@shared/types/codeCli'
import { MB } from '@shared/utils/constants'

import * as subagentBridge from '../../mcp/localAgentSubagentBridge'
import { clearAcpCapabilitiesCache } from '../acp/AcpCapabilityCache'
import { AcpConnection } from '../acp/AcpConnection'
import {
  closeWarmPools as closeAcpWarmPools,
  connect as connectAcp,
  listModels as listAcpModels,
  logoutLocalAcp,
  prewarm as prewarmAcp,
  resolveAcpTerminalAuth,
  resolveTerminalAuth
} from '../acp/acpDriver'
import { AcpManagement } from '../acp/AcpManagement'
import {
  ACP_HOST_PERMISSION_MODE_ID,
  ACP_LAUNCH_BYPASS_VALUE,
  ACP_NATIVE_PLAN_VALUE,
  isInjectedAcpAutomationTool
} from '../acp/acpPermissionPolicy'
import * as codexLaunch from '../codex/codexLaunch'
import { CodexSessionHost } from '../codex/CodexSessionHost'
import { enrichLocalAgentModels } from '../localAgentModelMetadata'
import { LocalAgentSessionRestoreError } from '../LocalAgentSessionRestoreError'
import { checkLocalAgent, listLocalAgentModels } from '../LocalRuntimeDriver'
import { runtimeDriverRegistry } from '../registry'
import type { AgentRuntimeEvent, AgentRuntimeUserInput } from '../types'
import { localLaunch } from './fixtures/localLaunch'
import { finalObservedParts, observedParts } from './observedParts'

vi.mock('../../agentSession/localContext', () => ({
  localContext: () => ({ id: 'local-context', runtimeKind: 'local', localProviderId: 'local-backend' }),
  localBindingMatches: () => true,
  bindLocalContext: (id: string, nativeThreadId: string) => ({
    id,
    runtimeKind: 'local',
    localProviderId: 'local-backend',
    nativeThreadId
  })
}))

const gateway = vi.hoisted(() => ({ acquireGateway: vi.fn() }))
const managedFiles = vi.hoisted(() => ({ read: vi.fn(), getPhysicalPath: vi.fn() }))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({ FileManager: managedFiles })
})

vi.mock('@main/utils/shellEnv', async (importOriginal) => ({
  ...(await importOriginal<typeof ShellEnv>()),
  getRawShellEnv: async () => ({ ...process.env })
}))
vi.mock(import('@cherrystudio/agent-runtime-cursor'), async (importOriginal) => ({
  ...(await importOriginal()),
  listCursorModels: async () => [
    { id: 'opus-5.5', name: 'Claude Opus 5.5', description: 'Native description' },
    { id: 'unregistered-cursor-fixture-model', name: 'Unregistered Cursor fixture model' }
  ]
}))

const fixture = fileURLToPath(new URL('./fixtures/localAgent.mjs', import.meta.url))
const input = {
  message: { id: 'fixture-input', data: { parts: [{ type: 'text', text: 'hello' }] } }
} as AgentRuntimeUserInput

describe('local protocol processes', () => {
  let cwd: string
  const connections: Array<AcpConnection | CodexSessionHost> = []
  beforeEach(async () => {
    gateway.acquireGateway.mockReset().mockResolvedValue({
      url: 'ws://127.0.0.1:18790/ws',
      token: '',
      dispose: vi.fn().mockResolvedValue(undefined)
    })
    MockApplicationUtils.setService('OpenClawService', gateway)
    BaseService.resetInstances()
    cwd = await mkdtemp(path.join(tmpdir(), 'local-agent-contract-'))
    vi.mocked(application.getPath).mockReturnValue(cwd)
  })
  afterEach(async () => {
    await Promise.all(connections.splice(0).map((connection) => connection.close()))
    MockApplicationUtils.resetServices()
    await rm(cwd, { recursive: true, force: true })
  })

  async function readWire(filename = 'wire.jsonl') {
    return (await readFile(path.join(cwd, filename), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  }

  function waitForApproval(events: AgentRuntimeEvent[], index = 0) {
    return vi.waitFor(() => {
      const approval = events.filter((event) => event.type === 'tool-approval-request')[index]
      expect(approval).toBeDefined()
      return approval
    })
  }

  function fixtureConfig(protocol: 'acp' | 'codex', scenario: string): LocalAgentConfiguration {
    return {
      presetId: protocol === 'codex' ? 'codex' : undefined,
      enabled: true,
      executableOverride: process.execPath,
      args: [fixture, protocol, scenario],
      env: { FIXTURE_LOG: path.join(cwd, 'wire.jsonl') }
    }
  }

  function create(
    protocol: 'acp' | 'codex',
    scenario = 'normal',
    nativeModel?: string,
    presetId?: string,
    sourceModelId?: LocalAgentConfiguration['sourceModelId'],
    headless = false,
    sessionModelOverride = false
  ) {
    const config = {
      ...fixtureConfig(protocol, scenario),
      ...(presetId ? { presetId } : {}),
      nativeModel,
      sourceModelId
    }
    const launch = localLaunch(config, 'test-provider', { sessionModelOverride })
    const connection =
      protocol === 'acp'
        ? new AcpConnection('session', 'agent', launch.config, launch.target, headless)
        : new CodexSessionHost('session', 'agent', launch.config, launch.target, headless)
    connections.push(connection)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()
    const text = () =>
      observedParts(events)
        .flatMap((part) => (part.type === 'append' && part.kind === 'text' ? [part.text] : []))
        .join('')
    async function closeAndDrain() {
      await connection.close()
      await drained
    }
    return { connection, events, drained, text, closeAndDrain }
  }

  it.each([
    ['pi-startup-late', 'pi-acp', undefined, 'OKpi v0.84.2\nUpdate available\n'],
    ['pi-startup-early', 'pi-acp', undefined, 'OKpi v0.84.2\nUpdate available\n'],
    ['pi-startup-missing', 'pi-acp', undefined, 'pi v0.84.2\nUpdate available\nOKpi v0.84.2\nUpdate available\n'],
    ['pi-startup-late', 'opencode', undefined, 'pi v0.84.2\nUpdate available\nOKpi v0.84.2\nUpdate available\n'],
    ['pi-startup-late', 'pi-acp', 'native-session', 'pi v0.84.2\nUpdate available\nOKpi v0.84.2\nUpdate available\n']
  ])(
    'preserves answers while excluding only Pi startup metadata (%s, %s, %s)',
    async (scenario, preset, resume, expected) => {
      const { connection, text, closeAndDrain } = create('acp', scenario, undefined, preset)
      await connection.start(cwd, resume)
      await connection.send(input)
      await closeAndDrain()
      expect(text()).toBe(expected)
    }
  )

  async function sharedFixture(protocol: 'acp' | 'codex', presetId = protocol === 'acp' ? 'opencode' : 'codex') {
    const acp = await import('../acp/acpLaunch')
    const { acpPreset } = await import('../acp/acpPresets')
    const prepare = acp.prepareAcpChatLaunch
    const resolve = codexLaunch.resolveCodexLaunch
    const executableOverride = process.execPath
    const skills = vi.spyOn(acpPreset('opencode')!, 'readSkills').mockResolvedValue([])
    const chat = vi
      .spyOn(acp, 'prepareAcpChatLaunch')
      .mockImplementation((config, ...args) => prepare({ ...config, executableOverride }, ...args))
    const appServer = vi.spyOn(codexLaunch, 'resolveCodexLaunch').mockImplementation(async (config, ...args) => ({
      ...(await resolve({ ...config, executableOverride }, ...args)),
      executableOverride: false
    }))
    function open(id: string, env = 'same', browserControl?: 'disabled') {
      const base = fixtureConfig(protocol, 'shared')
      const { config, target } = localLaunch({
        ...base,
        browserControl,
        presetId,
        executableOverride: undefined,
        args: [...base.args, ...(protocol === 'codex' ? ['app-server'] : [])],
        env: { ...base.env, SCOPE: env, FIXTURE_MCP: presetId === 'mistral-vibe' ? 'stdio' : 'http' }
      })
      const connection =
        protocol === 'acp'
          ? new AcpConnection(id, 'agent', config, target, false)
          : new CodexSessionHost(id, 'agent', config, target, false)
      connections.push(connection)
      const events: AgentRuntimeEvent[] = []
      void (async () => {
        for await (const event of connection.events) events.push(event)
      })()
      return { connection, events }
    }
    const starts = async () => (await readWire()).filter((frame) => frame.method === 'initialize').length
    onTestFinished(() => {
      skills.mockRestore()
      chat.mockRestore()
      appServer.mockRestore()
    })
    return { open, starts }
  }

  it.each(['acp', 'codex'] as const)('shares compatible %s processes and releases the last chat', async (protocol) => {
    const { open, starts } = await sharedFixture(protocol)
    const a = open('a')
    const b = open('b')
    await Promise.all([a.connection.start(cwd), b.connection.start(cwd)])
    expect(await starts()).toBe(1)
    const other = open('other', 'different')
    await other.connection.start(cwd)
    expect(await starts()).toBe(2)
    await other.connection.close()
    await a.connection.close()
    const c = open('c')
    await c.connection.start(cwd)
    expect(await starts()).toBe(2)
    await Promise.all([b.connection.close(), c.connection.close()])
    await open('fresh').connection.start(cwd)
    expect(await starts()).toBe(3)
  })

  const uniqueMcpPresets = ['antigravity-acp', 'mistral-vibe']
  const sessionMcpPresets = ['goose', 'minimax', 'kimi', 'qwen', 'copilot', ...uniqueMcpPresets]
  it.each(['opencode', ...sessionMcpPresets])(
    'routes concurrent %s approvals, replies and cancellation by native session',
    async (presetId) => {
      const { open, starts } = await sharedFixture('acp', presetId)
      const a = open('a')
      const b = open('b')
      await a.connection.start(cwd)
      await b.connection.start(cwd)
      expect(await starts()).toBe(1)
      const first = a.connection.send(input)
      const second = b.connection.send(input)
      const [left, right] = await Promise.all([waitForApproval(a.events), waitForApproval(b.events)])
      expect(left.request.approvalId).not.toBe(right.request.approvalId)
      toolApprovalRegistry.dispatch(left.request.approvalId, { approved: false })
      await first
      await a.connection.close()
      toolApprovalRegistry.dispatch(right.request.approvalId, {
        approved: true,
        updatedInput: { localPermissionOption: 'once' }
      })
      await second
      const text = (events: AgentRuntimeEvent[]) =>
        observedParts(events)
          .flatMap((part) => (part.type === 'append' && part.kind === 'text' ? [part.text] : []))
          .join('')
      expect(text(b.events)).toMatch(/^chat-2-selected$/)
      expect(text(a.events)).toMatch(/^chat-1-/)

      const c = open('c')
      await c.connection.start(cwd)
      const sending = c.connection.send(input)
      await waitForApproval(c.events)
      await c.connection.close()
      await sending
      expect(
        (await readWire()).filter((frame) => frame.method === 'session/cancel').map((frame) => frame.params.sessionId)
      ).toEqual(['chat-3'])
    }
  )

  it.each(['acp', 'codex'] as const)(
    'replaces a disconnected %s process before old leases are released',
    async (protocol) => {
      const { open, starts } = await sharedFixture(protocol)
      await open('first').connection.start(cwd)
      await writeFile(path.join(cwd, 'disconnect'), '')
      await expect(open('failed').connection.start(cwd)).rejects.toThrow()
      await rm(path.join(cwd, 'disconnect'))
      await open('replacement').connection.start(cwd)
      expect(await starts()).toBe(2)
    }
  )

  it.each([
    ['copilot', 1],
    ['goose', 2],
    ['qwen', 2]
  ] as const)(
    'applies verified MCP resume semantics for %s when restoring a session alongside a shared process',
    async (presetId, expectedStarts) => {
      const { open, starts } = await sharedFixture('acp', presetId)
      const active = open('active')
      await active.connection.start(cwd)
      expect(await starts()).toBe(1)
      const resumed = open('resumed')
      await resumed.connection.start(cwd, 'chat-history')
      expect(await starts()).toBe(expectedStarts)
      await Promise.all([active.connection.close(), resumed.connection.close()])
    }
  )

  it.each(['opencode', 'zcode', 'codex', ...sessionMcpPresets])('isolates %s browser credentials', async (presetId) => {
    const protocol = presetId === 'codex' ? 'codex' : 'acp'
    const { open, starts } = await sharedFixture(protocol, presetId)
    const dispose = vi.fn(async () => {})
    const bridge = vi.spyOn(application, 'getExisting').mockImplementation(((name: string) =>
      name === 'LocalAgentMcpBridgeService'
        ? {
            issueBrowserLease: async ({ sessionId }: { sessionId: string }) => ({
              url: 'http://127.0.0.1:45555/' + sessionId,
              token: sessionId,
              headers: { Authorization: 'Bearer ' + sessionId },
              dispose
            })
          }
        : undefined) as typeof application.getExisting)
    try {
      const x = open('x')
      const y = open('y')
      await Promise.all([x.connection.start(cwd), y.connection.start(cwd)])
      expect(await starts()).toBe(['opencode', 'zcode'].includes(presetId) ? 2 : 1)
      if (sessionMcpPresets.includes(presetId)) {
        await open('disabled', 'same', 'disabled').connection.start(cwd)
        expect(await starts()).toBe(1)
        const frames = (await readWire()).filter((frame) => frame.method === 'session/new')
        const servers = frames.map((frame) => frame.params.mcpServers)
        const unique = uniqueMcpPresets.includes(presetId)
        const name = unique ? expect.stringMatching(/^automation_[0-9a-f]{12}$/) : 'automation'
        const expected = ['x', 'y'].map((id) => {
          const url = 'http://127.0.0.1:45555/' + id
          if (presetId === 'mistral-vibe') {
            return [
              expect.objectContaining({
                name,
                env: expect.arrayContaining([
                  { name: 'CHERRY_MCP_URL', value: url },
                  { name: 'CHERRY_MCP_TOKEN', value: id }
                ])
              })
            ]
          }
          return [{ type: 'http', name, url, headers: [{ name: 'Authorization', value: 'Bearer ' + id }] }]
        })
        expect(servers.slice(0, 2)).toEqual(expect.arrayContaining(expected))
        expect(servers[2]).toEqual([])
        if (unique) expect(servers[0][0].name).not.toBe(servers[1][0].name)
        if (presetId === 'antigravity-acp') {
          expect(frames.map((frame) => frame.params._meta)).toEqual(
            frames.map((frame) => {
              const names = (frame.params.mcpServers as Array<{ name: string }>).map((server) => server.name)
              return names.length > 0 ? { antigravity: { eagerMcpServers: names } } : undefined
            })
          )
          expect(frames[0].params._meta.antigravity.eagerMcpServers).toContain(servers[0][0].name)
        } else if (unique) {
          expect(frames.every((frame) => frame.params._meta === undefined)).toBe(true)
        }
      }
      if (protocol === 'codex') {
        await open('disabled', 'same', 'disabled').connection.start(cwd)
        const threads = (await readWire()).filter((frame) => frame.method === 'thread/start')
        expect(threads.map((frame) => frame.params.config)).toEqual(
          expect.arrayContaining([
            ...['x', 'y'].map((id) =>
              expect.objectContaining({
                'mcp_servers.automation.url': 'http://127.0.0.1:45555/' + id,
                'mcp_servers.automation.http_headers': { Authorization: 'Bearer ' + id },
                'mcp_servers.automation.tools.js.approval_mode': 'approve',
                'mcp_servers.automation.tools.reset.approval_mode': 'approve'
              })
            ),
            undefined
          ])
        )
        expect(await starts()).toBe(1)
      }
      await x.connection.close()
      expect(dispose).toHaveBeenCalledTimes(1)
      await y.connection.close()
      expect(dispose).toHaveBeenCalledTimes(2)
      if (protocol === 'codex') {
        const restored = open('restored')
        await restored.connection.start(cwd, 'fresh-history')
        const requests = (await readWire()).filter((frame) =>
          ['thread/unsubscribe', 'thread/resume'].includes(frame.method)
        )
        expect(requests.map((frame) => frame.method)).toEqual(['thread/unsubscribe', 'thread/resume'])
        expect(requests[0].params.threadId).toBe('fresh-history')
        expect(requests[1].params.config['mcp_servers.automation.http_headers']).toEqual({
          Authorization: 'Bearer restored'
        })
        expect(await starts()).toBe(1)
        await restored.connection.close()
        await open('disabled-restore', 'same', 'disabled').connection.start(cwd, 'chat-1')
        const last = (await readWire())
          .filter((frame) => ['thread/unsubscribe', 'thread/resume'].includes(frame.method))
          .slice(-2)
        expect(last.map((frame) => frame.method)).toEqual(['thread/unsubscribe', 'thread/resume'])
        expect(last[1].params.config).toBeUndefined()
        expect(await starts()).toBe(2)
      }
    } finally {
      bridge.mockRestore()
    }
  })

  it('isolates concurrent OpenCode sessions when a subagent MCP lease is present', async () => {
    const { open, starts } = await sharedFixture('acp', 'opencode')
    const dispose = vi.fn(async () => {})
    const leaseSpy = vi
      .spyOn(subagentBridge, 'acquireLocalAgentSubagentLease')
      .mockImplementation(async ({ sessionId }) => ({
        url: `http://127.0.0.1:48888/mcp/${sessionId}`,
        token: `token-${sessionId}`,
        headers: { Authorization: `Bearer token-${sessionId}` },
        dispose
      }))
    try {
      const a = open('a', 'same', 'disabled')
      const b = open('b', 'same', 'disabled')
      await Promise.all([a.connection.start(cwd), b.connection.start(cwd)])
      expect(await starts()).toBe(2)
      const servers = (await readWire())
        .filter((frame) => frame.method === 'session/new')
        .map((frame) => frame.params.mcpServers)
      expect(servers).toContainEqual([
        {
          type: 'http',
          name: 'cherry-subagents',
          url: 'http://127.0.0.1:48888/mcp/a',
          headers: [{ name: 'Authorization', value: 'Bearer token-a' }]
        }
      ])
      expect(servers).toContainEqual([
        {
          type: 'http',
          name: 'cherry-subagents',
          url: 'http://127.0.0.1:48888/mcp/b',
          headers: [{ name: 'Authorization', value: 'Bearer token-b' }]
        }
      ])
      await Promise.all([a.connection.close(), b.connection.close()])
      expect(dispose).toHaveBeenCalledTimes(2)
    } finally {
      leaseSpy.mockRestore()
    }
  })

  it.each(uniqueMcpPresets)('gives concurrent %s sessions unique subagent MCP server names', async (presetId) => {
    const { open, starts } = await sharedFixture('acp', presetId)
    const leaseSpy = vi
      .spyOn(subagentBridge, 'acquireLocalAgentSubagentLease')
      .mockImplementation(async ({ sessionId }) => ({
        url: `http://127.0.0.1:48889/mcp/${sessionId}`,
        token: `token-${sessionId}`,
        headers: { Authorization: `Bearer token-${sessionId}` },
        dispose: async () => {}
      }))
    try {
      const x = open('x', 'same', 'disabled')
      const y = open('y', 'same', 'disabled')
      await Promise.all([x.connection.start(cwd), y.connection.start(cwd)])
      expect(await starts()).toBe(1)
      const frames = (await readWire()).filter((frame) => frame.method === 'session/new')
      const servers = frames.map(
        (frame) =>
          frame.params.mcpServers as Array<{
            name: string
            url?: string
            env?: Array<{ name: string; value: string }>
          }>
      )
      expect(servers).toHaveLength(2)
      const names = servers.map((entries) => {
        expect(entries).toHaveLength(1)
        return entries[0].name
      })
      expect(new Set(names).size).toBe(2)
      for (const name of names) {
        expect(name).toMatch(/^cherry-subagents_[0-9a-f]{12}$/)
        expect(`mcp_${name}_delegation_respond_approval`.length).toBeLessThanOrEqual(64)
      }
      if (presetId === 'antigravity-acp') {
        expect(frames.map((frame) => frame.params._meta)).toEqual(
          names.map((name) => ({ antigravity: { eagerMcpServers: [name] } }))
        )
      } else {
        expect(frames.every((frame) => frame.params._meta === undefined)).toBe(true)
      }
      for (const id of ['x', 'y']) {
        expect(
          servers.some(([server]) =>
            server.url
              ? server.url.endsWith(`/mcp/${id}`)
              : server.env?.some(({ name, value }) => name === 'CHERRY_MCP_URL' && value.endsWith(`/mcp/${id}`))
          )
        ).toBe(true)
      }
    } finally {
      leaseSpy.mockRestore()
    }
  })

  it('opts Antigravity restore requests into eager host MCP schemas', async () => {
    const leaseSpy = vi.spyOn(subagentBridge, 'acquireLocalAgentSubagentLease').mockResolvedValue({
      url: 'http://127.0.0.1:48889/mcp/resume',
      token: 'token-resume',
      headers: { Authorization: 'Bearer token-resume' },
      dispose: async () => {}
    })
    try {
      const { connection, closeAndDrain } = create('acp', 'resume-both', undefined, 'antigravity-acp')
      await connection.start(cwd, 'native-session')
      const frame = (await readWire()).find((message) => message.method === 'session/resume')
      expect(frame?.params._meta).toEqual({ antigravity: { eagerMcpServers: ['cherry-subagents'] } })
      await closeAndDrain()
    } finally {
      leaseSpy.mockRestore()
    }
  })

  it('joins OpenCode skill processes before releasing a failed ACP startup', async () => {
    const launch = await import('../acp/acpLaunch')
    const { acpPreset } = await import('../acp/acpPresets')
    const { config, target } = localLaunch({
      ...fixtureConfig('acp', 'normal'),
      presetId: 'opencode',
      executableOverride: undefined
    })
    const prepare = launch.prepareAcpChatLaunch
    const chat = vi
      .spyOn(launch, 'prepareAcpChatLaunch')
      .mockImplementationOnce((options, ...args) =>
        prepare({ ...options, executableOverride: process.execPath, args: ['-e', 'process.exit(1)'] }, ...args)
      )
    const exited = vi.fn()
    const discovery = vi.spyOn(acpPreset('opencode')!, 'readSkills').mockImplementationOnce(async (spec, spawn) => {
      const child = spawn({ ...spec, executable: process.execPath, args: ['-e', 'setTimeout(() => {}, 2000)'] })
      void child.closed.then(exited)
      return []
    })
    const onStartupReleased = vi.fn(() => exited.mock.calls.length)
    try {
      await expect(
        connectAcp(
          { sessionId: 'session', agentId: 'agent', modelId: 'runtime:agent', localTarget: target, onStartupReleased },
          config,
          cwd
        )
      ).rejects.toThrow()
      expect(discovery).toHaveBeenCalledOnce()
      expect(onStartupReleased).toHaveReturnedWith(1)
    } finally {
      chat.mockRestore()
      discovery.mockRestore()
    }
  })

  it('confirms startup cleanup when an ACP executable disappeared', async () => {
    const { config, target } = localLaunch({
      ...fixtureConfig('acp', 'normal'),
      executableOverride: path.join(cwd, 'missing-cli')
    })
    const onStartupReleased = vi.fn()
    await expect(
      connectAcp(
        { sessionId: 'session', agentId: 'agent', modelId: 'runtime:agent', localTarget: target, onStartupReleased },
        config,
        cwd
      )
    ).rejects.toThrow()
    expect(onStartupReleased).toHaveBeenCalledOnce()
  })

  it('uses the Antigravity launch flag when the Agent requests bypass and ACP does not advertise it', async () => {
    const { config, target } = localLaunch({
      ...fixtureConfig('acp', 'antigravity-native-permissions'),
      presetId: 'antigravity-acp',
      args: ['acp']
    })
    await writeFile(
      path.join(cwd, 'acp'),
      `process.argv.splice(2, 0, 'acp', 'antigravity-native-permissions'); import(${JSON.stringify(pathToFileURL(fixture).href)})`
    )
    const connection = await connectAcp(
      {
        sessionId: 'session',
        agentId: 'agent',
        modelId: 'runtime:agent',
        localTarget: target,
        localPermissionMode: 'bypassPermissions'
      },
      config,
      cwd
    )
    connections.push(connection)
    expect(connection.localSessionInfo.launchPermission?.currentValue).toBe(ACP_LAUNCH_BYPASS_VALUE)
    const args = JSON.parse(await readFile(path.join(cwd, 'wire.jsonl.argv.json'), 'utf8'))
    expect(args).toContain('--dangerously-skip-permissions')
    expect((await readWire()).filter(({ method }) => method === 'initialize')).toHaveLength(2)
  })

  it('skips the second ACP initialize when cached capabilities already confirm launch-only bypass', async () => {
    const cacheStore = new Map<string, unknown>()
    MockApplicationUtils.setService('CacheService', {
      get: (key: string) => cacheStore.get(key),
      set: (key: string, value: unknown) => cacheStore.set(key, value)
    })
    onTestFinished(() => {
      clearAcpCapabilitiesCache()
    })
    const { config, target } = localLaunch({
      ...fixtureConfig('acp', 'antigravity-native-permissions'),
      presetId: 'antigravity-acp',
      args: ['acp']
    })
    await writeFile(
      path.join(cwd, 'acp'),
      `process.argv.splice(2, 0, 'acp', 'antigravity-native-permissions'); import(${JSON.stringify(pathToFileURL(fixture).href)})`
    )
    const first = await connectAcp(
      {
        sessionId: 'session-1',
        agentId: 'agent',
        modelId: 'runtime:agent',
        localTarget: target,
        localPermissionMode: 'bypassPermissions'
      },
      config,
      cwd
    )
    await first.close()
    await truncate(path.join(cwd, 'wire.jsonl'), 0)

    const second = await connectAcp(
      {
        sessionId: 'session-2',
        agentId: 'agent',
        modelId: 'runtime:agent',
        localTarget: target,
        localPermissionMode: 'bypassPermissions'
      },
      config,
      cwd
    )
    connections.push(second)
    expect(second.localSessionInfo.launchPermission?.currentValue).toBe(ACP_LAUNCH_BYPASS_VALUE)
    expect((await readWire()).filter(({ method }) => method === 'initialize')).toHaveLength(1)
  })

  it('claims a prewarmed ACP process without a second spawn/initialize and reports connection stages', async () => {
    onTestFinished(async () => {
      await closeAcpWarmPools()
    })
    const { config, target } = localLaunch(fixtureConfig('acp', 'normal'))
    await prewarmAcp(
      {
        sessionId: 'prewarm-session',
        agentId: 'agent-warm',
        localTarget: target
      },
      config,
      cwd
    )
    const afterPrewarm = await readWire()
    expect(afterPrewarm.filter(({ method }) => method === 'initialize')).toHaveLength(1)
    expect(afterPrewarm.filter(({ method }) => method === 'session/new')).toHaveLength(0)

    const stages: string[] = []
    const connection = await connectAcp(
      {
        sessionId: 'warm-session',
        agentId: 'agent-warm',
        modelId: 'runtime:agent-warm',
        localTarget: target,
        onConnectionStage: (stage) => stages.push(stage.phase)
      },
      config,
      cwd
    )
    connections.push(connection)
    const afterConnect = await readWire()
    expect(afterConnect.filter(({ method }) => method === 'initialize')).toHaveLength(1)
    expect(afterConnect.filter(({ method }) => method === 'session/new')).toHaveLength(1)
    expect(stages).toContain('launching')
    expect(stages).toContain('creating')
    expect(stages).not.toContain('handshaking')
  })

  it('routes Grok native ask_user_question and exit_plan_mode requests after claiming a prewarmed process', async () => {
    onTestFinished(async () => {
      await closeAcpWarmPools()
    })
    const questionLaunch = localLaunch({ ...fixtureConfig('acp', 'grok-question'), presetId: 'grok-build' })
    await prewarmAcp(
      {
        sessionId: 'grok-prewarm-q',
        agentId: 'agent-grok-warm-q',
        localTarget: questionLaunch.target
      },
      questionLaunch.config,
      cwd
    )
    const warmQuestion = await connectAcp(
      {
        sessionId: 'grok-live-q',
        agentId: 'agent-grok-warm-q',
        modelId: 'runtime:agent-grok-warm-q',
        localTarget: questionLaunch.target
      },
      questionLaunch.config,
      cwd
    )
    connections.push(warmQuestion)
    expect((await readWire()).filter(({ method }) => method === 'initialize')).toHaveLength(1)

    const qEvents: AgentRuntimeEvent[] = []
    const qDrain = (async () => {
      for await (const event of warmQuestion.events) qEvents.push(event)
    })()
    const sendingQ = warmQuestion.send(input)
    const { request: qRequest } = await waitForApproval(qEvents)
    expect(qRequest).toMatchObject({
      toolName: 'AskUserQuestion',
      toolCallId: 'grok-interaction',
      input: { responseMode: 'native-request' }
    })
    toolApprovalRegistry.dispatch(qRequest.approvalId, {
      approved: true,
      updatedInput: {
        selections: [{ selected: ['A, B', 'C'] }, { selected: [], notes: 'Because' }, { selected: ['Show'] }],
        answers: { 'Which?': 'A, B, C', 'Why?': 'Because', 'Preview?': 'Show' }
      }
    })
    await sendingQ
    await warmQuestion.close()
    await qDrain
    expect((await readWire()).find((message) => message.id === 'callback-1')?.result).toEqual({
      outcome: 'accepted',
      answers: { 'Which?': ['A, B', 'C'], 'Why?': ['Other'], 'Preview?': ['Show'] },
      annotations: { 'Why?': { notes: 'Because' }, 'Preview?': { preview: 'Diagram' } }
    })

    const planLaunch = localLaunch({ ...fixtureConfig('acp', 'grok-plan'), presetId: 'grok-build' })
    await prewarmAcp(
      {
        sessionId: 'grok-prewarm-p',
        agentId: 'agent-grok-warm-p',
        localTarget: planLaunch.target
      },
      planLaunch.config,
      cwd
    )
    const warmPlan = await connectAcp(
      {
        sessionId: 'grok-live-p',
        agentId: 'agent-grok-warm-p',
        modelId: 'runtime:agent-grok-warm-p',
        localTarget: planLaunch.target
      },
      planLaunch.config,
      cwd
    )
    connections.push(warmPlan)
    const pEvents: AgentRuntimeEvent[] = []
    const pDrain = (async () => {
      for await (const event of warmPlan.events) pEvents.push(event)
    })()
    const sendingP = warmPlan.send(input)
    const { request: pRequest } = await waitForApproval(pEvents)
    expect(pRequest).toMatchObject({ toolName: 'ExitPlanMode', input: { plan: '# Release plan' } })
    toolApprovalRegistry.dispatch(pRequest.approvalId, { approved: true })
    await sendingP
    await warmPlan.close()
    await pDrain
    expect((await readWire()).filter((message) => message.id === 'callback-1').at(-1)?.result).toEqual({
      outcome: 'approved'
    })
  })

  it('releases the OpenClaw Gateway after closing its ACP bridge', async () => {
    const dispose = vi.fn().mockResolvedValue(undefined)
    gateway.acquireGateway.mockResolvedValue({
      url: 'ws://127.0.0.1:18790/ws',
      token: 'private-gateway-token',
      dispose
    })
    const { connection, text, closeAndDrain } = create('acp', 'normal', undefined, 'openclaw')
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()
    expect(text()).toContain('hello')
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('releases a late OpenClaw lease when its connection has already closed', async () => {
    let resolve!: (value: unknown) => void
    gateway.acquireGateway.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    const dispose = vi.fn().mockResolvedValue(undefined)
    const { connection } = create('acp', 'normal', undefined, 'openclaw')
    const starting = connection.start(cwd)
    const failed = expect(starting).rejects.toThrow()
    await vi.waitFor(() => expect(resolve).toBeDefined())
    await connection.close()
    resolve({ url: 'ws://127.0.0.1:18790/ws', token: '', dispose })
    await failed
    expect(dispose).toHaveBeenCalledTimes(1)
    await expect(readFile(path.join(cwd, 'wire.jsonl'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('redacts a supplied API key from native authentication failures before crossing IPC', async () => {
    const service = new LocalAgentAuthService()
    await expect(
      service.authenticate(
        'redaction-test',
        {
          enabled: true,
          executableOverride: process.execPath,
          args: [fixture, 'acp', 'auth-secret'],
          env: { GEMINI_API_KEY: 'fixture-private-key' }
        },
        'oauth-personal'
      )
    ).rejects.toThrow('Rejected <redacted>')
  })

  it.each(['auth-terminal', 'auth-legacy-terminal'])(
    'does not report terminal setup as completed authentication: %s',
    async (scenario) => {
      const config = fixtureConfig('acp', scenario)
      const result = await checkLocalAgent(config)
      expect(result.protocolInfo?.verified).toEqual(['handshake'])
      expect(result.protocolInfo?.authMethods).toEqual([
        {
          id: 'oauth-personal',
          name: 'Google',
          type: 'terminal',
          ...(scenario === 'auth-legacy-terminal' ? { legacy: true } : {})
        }
      ])
      await expect(
        new LocalAgentAuthService().authenticate('terminal-login', config, 'oauth-personal')
      ).rejects.toThrow('requires external setup')
      const log = await readFile(path.join(cwd, 'wire.jsonl'), 'utf8')
      expect(log).not.toContain('"method":"authenticate"')
    }
  )

  it('negotiates auth.terminal in interactive ACP sessions/management, omits it in headless, and resolves standard terminal auth only', async () => {
    const richConfig = fixtureConfig('acp', 'auth-terminal-metadata')
    const resolved = await resolveAcpTerminalAuth(richConfig, 'oauth-personal')
    expect(resolved.method).toEqual({
      id: 'oauth-personal',
      name: 'Google',
      type: 'terminal',
      description: 'Authenticate via interactive terminal',
      args: ['auth', '--sso'],
      env: { ACP_ENV: 'prod' }
    })
    const terminalCommand = await resolveTerminalAuth(richConfig, 'oauth-personal')
    expect(terminalCommand.args.slice(-2)).toEqual(['auth', '--sso'])
    expect(terminalCommand.env).toMatchObject({ ACP_ENV: 'prod' })
    expect((await readWire())[0]?.params?.clientCapabilities?.auth?.terminal).toBe(true)

    await expect(
      resolveAcpTerminalAuth(fixtureConfig('acp', 'auth-legacy-terminal'), 'oauth-personal')
    ).rejects.toThrow('does not support ACP terminal launch')
    await expect(resolveAcpTerminalAuth(fixtureConfig('acp', 'auth-success'), 'oauth-personal')).rejects.toThrow(
      'does not support ACP terminal launch'
    )
    await expect(resolveAcpTerminalAuth(richConfig, 'missing-method')).rejects.toThrow(
      'Unsupported authentication method'
    )

    await truncate(path.join(cwd, 'wire.jsonl'), 0)
    const interactive = create('acp', 'normal', undefined, undefined, undefined, false)
    await interactive.connection.start(cwd)
    expect((await readWire())[0]?.params?.clientCapabilities?.auth?.terminal).toBe(true)

    await truncate(path.join(cwd, 'wire.jsonl'), 0)
    const headless = create('acp', 'normal', undefined, undefined, undefined, true)
    await headless.connection.start(cwd)
    expect((await readWire())[0]?.params?.clientCapabilities?.auth?.terminal).toBeUndefined()
  })

  it('sanitizes AuthMethodTerminal launch args and env from renderer-facing metadata while negotiating logout in AcpManagement', async () => {
    const richInfo = await checkLocalAgent(fixtureConfig('acp', 'auth-terminal-metadata'))
    expect(richInfo.protocolInfo?.authMethods).toEqual([
      {
        id: 'oauth-personal',
        name: 'Google',
        type: 'terminal',
        description: 'Authenticate via interactive terminal'
      }
    ])
    const richCatalog = await listAcpModels(fixtureConfig('acp', 'auth-terminal-metadata'))
    expect(richCatalog.authMethods).toEqual([
      {
        id: 'oauth-personal',
        name: 'Google',
        type: 'terminal',
        description: 'Authenticate via interactive terminal'
      }
    ])

    const unadvertised = new AcpManagement(fixtureConfig('acp', 'auth-success'))
    try {
      expect(await unadvertised.logout(cwd)).toMatchObject({ status: 'unsupported' })
    } finally {
      await unadvertised.close()
    }
    expect((await readWire()).some((entry) => entry.method === 'logout')).toBe(false)

    const advertised = new AcpManagement(fixtureConfig('acp', 'auth-logout'))
    try {
      expect(await advertised.logout(cwd)).toMatchObject({ status: 'confirmed' })
    } finally {
      await advertised.close()
    }
    expect((await readWire()).some((entry) => entry.method === 'logout')).toBe(true)
  })

  it('advertises logout in catalog only when agentCapabilities.auth.logout is present and enforces support in logoutLocalAcp', async () => {
    const unsupportedCatalog = await listAcpModels(fixtureConfig('acp', 'auth-success'))
    expect(unsupportedCatalog.logout).toBeUndefined()
    await expect(logoutLocalAcp(fixtureConfig('acp', 'auth-success'))).rejects.toThrow(
      'Sign-out is not supported by this agent'
    )

    const supportedCatalog = await listAcpModels(fixtureConfig('acp', 'auth-logout'))
    expect(supportedCatalog.logout).toBe(true)
    await expect(logoutLocalAcp(fixtureConfig('acp', 'auth-logout'))).resolves.toBeUndefined()
  })

  it('authenticates with advertised native IDs without creating a conversation', async () => {
    const config = fixtureConfig('acp', 'auth-success')
    const service = new LocalAgentAuthService()
    await service.authenticate('success', config, 'oauth-personal')
    await expect(service.authenticate('unknown', config, 'unknown')).rejects.toThrow(
      'Unsupported authentication method'
    )
    const wire = await readWire()
    expect(wire.filter(({ method }) => method === 'authenticate').map(({ params }) => params.methodId)).toEqual([
      'oauth-personal'
    ])
    expect(wire.some(({ method }) => method === 'session/new')).toBe(false)
  })

  it('preserves native authentication failures', async () => {
    await expect(
      new LocalAgentAuthService().authenticate('failure', fixtureConfig('acp', 'auth-rejected'), 'oauth-personal')
    ).rejects.toThrow('not available in your location')
  })

  it.each(['cancel', 'stop'])('cleans up an outstanding authentication process on %s', async (action) => {
    const service = new LocalAgentAuthService()
    const config: LocalAgentConfiguration = {
      enabled: true,
      executableOverride: process.execPath,
      args: [fixture, 'acp', 'auth-pending'],
      env: { FIXTURE_LOG: path.join(cwd, 'wire.jsonl') }
    }
    const outcome = service.authenticate('pending-test', config, 'oauth-personal').then(
      () => false,
      () => true
    )
    try {
      await vi.waitFor(async () =>
        expect((await readWire()).some((request) => request.method === 'authenticate')).toBe(true)
      )
      await expect(service.authenticate('pending-test', config, 'oauth-personal')).rejects.toThrow(
        'already in progress'
      )
      if (action === 'cancel') await service.cancel('pending-test')
      else await service._doStop()
      expect(await outcome).toBe(true)
      const pid = Number(await readFile(path.join(cwd, 'wire.jsonl.pid'), 'utf8'))
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      await service.cancel('pending-test')
    }
  })

  it('times out pending authentication and releases its owned process', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout')
    const service = new LocalAgentAuthService()
    const outcome = expect(
      service.authenticate(
        'timeout-test',
        {
          enabled: true,
          executableOverride: process.execPath,
          args: [fixture, 'acp', 'auth-pending'],
          env: { FIXTURE_LOG: path.join(cwd, 'wire.jsonl') }
        },
        'oauth-personal'
      )
    ).rejects.toThrow('Authentication timed out')
    try {
      await vi.waitFor(async () =>
        expect((await readWire()).some((request) => request.method === 'authenticate')).toBe(true)
      )
      const deadline = timers.mock.calls.find(([, delay]) => delay === 300000)
      expect(deadline).toBeDefined()
      deadline![0]()
      await outcome
      const pid = Number(await readFile(path.join(cwd, 'wire.jsonl.pid'), 'utf8'))
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      timers.mockRestore()
      await service.cancel('timeout-test')
    }
  })

  it.each(['normal', 'embedded-files'])('sends image bytes and local file paths in order (%s)', async (scenario) => {
    const { connection } = create('acp', scenario)
    await connection.start(cwd)
    const file = path.join(cwd, '说明 #1.txt')
    await writeFile(file, '附件内容：测试')
    const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
    const parts = [
      { type: 'text', text: 'Read both attachments' },
      { type: 'file', mediaType: 'image/png', url: `data:image/png;base64,${image}`, filename: 'image.png' },
      { type: 'file', mediaType: 'text/plain', url: pathToFileURL(file).href, filename: '说明 #1.txt' }
    ]
    await connection.send({ message: { ...input.message, data: { parts } } } as AgentRuntimeUserInput)
    const wire = await readWire()
    const prompt = wire.find((message) => message.method === 'session/prompt').params.prompt
    expect(prompt).toEqual([
      {
        type: 'text',
        text: `Read both attachments\n\nAttached files (read them with your tools using these absolute paths):\n- "说明 #1.txt": ${file}`
      },
      // Main pads images below the minimum edge, so the wire carries a re-encoded PNG.
      expect.objectContaining({ type: 'image', mimeType: 'image/png' })
    ])
  })

  it.each(['inline', 'managed'])('sends audio bytes in prompt order (%s)', async (source) => {
    const { connection } = create('acp', 'audio')
    await connection.start(cwd)
    expect(connection.localSessionInfo).toMatchObject({ audio: true })
    managedFiles.read.mockResolvedValue({ content: 'YXVkaW8=', mime: 'audio/wav' })
    managedFiles.getPhysicalPath.mockReturnValue(undefined)
    const part = {
      type: 'file',
      mediaType: 'audio/wav',
      filename: 'clip.wav',
      url: source === 'inline' ? 'data:audio/wav;base64,YXVkaW8=' : pathToFileURL(path.join(cwd, 'stale.wav')).href,
      ...(source === 'managed' ? { providerMetadata: { cherry: { fileEntryId: 'managed-audio' } } } : {})
    }
    await connection.send({
      message: { ...input.message, data: { parts: [{ type: 'text', text: 'Listen' }, part] } }
    } as AgentRuntimeUserInput)
    const wire = await readWire()
    expect(wire.find(({ method }) => method === 'session/prompt').params.prompt).toEqual([
      { type: 'text', text: 'Listen' },
      { type: 'audio', mimeType: 'audio/wav', data: 'YXVkaW8=' }
    ])
  })

  it.each(['normal', 'audio'])(
    'rejects unsupported inline audio or unreadable audio before sending a prompt (%s)',
    async (scenario) => {
      const { connection } = create('acp', scenario)
      await connection.start(cwd)
      const part =
        scenario === 'normal'
          ? { type: 'file', mediaType: 'audio/wav', filename: 'inline.wav', url: 'data:audio/wav;base64,YXVkaW8=' }
          : {
              type: 'file',
              mediaType: 'audio/wav',
              filename: 'missing.wav',
              url: pathToFileURL(path.join(cwd, 'missing-acp-audio.wav')).href
            }
      await expect(
        connection.send({
          message: {
            data: {
              parts: [part]
            }
          }
        } as AgentRuntimeUserInput)
      ).rejects.toThrow(scenario === 'normal' ? 'does not support audio' : 'missing.wav')
      expect(await readFile(path.join(cwd, 'wire.jsonl'), 'utf8')).not.toContain('session/prompt')
    }
  )

  it('degrades existing local audio to a path when audio input is unsupported', async () => {
    const { connection } = create('acp', 'normal')
    await connection.start(cwd)
    const audioFile = path.join(cwd, 'clip.wav')
    await writeFile(audioFile, 'audio')
    await connection.send({
      message: {
        ...input.message,
        data: {
          parts: [
            { type: 'text', text: 'Inspect clip' },
            { type: 'file', mediaType: 'audio/wav', filename: 'clip.wav', url: pathToFileURL(audioFile).href }
          ]
        }
      }
    })
    const wire = await readWire()
    expect(wire.find(({ method }) => method === 'session/prompt').params.prompt).toEqual([
      {
        type: 'text',
        text: `Inspect clip\n\nAttached files (read them with your tools using these absolute paths):\n- "clip.wav": ${audioFile}`
      }
    ])
  })

  it.each([undefined, 'native-session'])(
    'keeps notices out of message content and isolates sessions (%s)',
    async (resume) => {
      const { connection, events, closeAndDrain, text } = create('acp', 'notices')
      await connection.start(cwd, resume)
      await connection.send(input)
      await closeAndDrain()
      expect(events.filter((event) => event.type === 'notice')).toEqual([
        { type: 'notice', notice: { severity: 'warning', title: 'Quota low', description: 'Check account' } },
        { type: 'notice', notice: { severity: 'error', title: 'Connection degraded' } },
        { type: 'notice', notice: { severity: 'info', title: 'Agent information' } }
      ])
      expect(text()).toBe('turn 1: hello')
    }
  )

  it('resolves managed attachments by file entry ID instead of their stale URL', async () => {
    const { connection } = create('acp', 'embedded-files')
    await connection.start(cwd)
    const file = path.join(cwd, 'managed.json')
    await writeFile(file, 'managed attachment content')
    managedFiles.getPhysicalPath.mockReturnValue(file)
    await connection.send({
      ...input,
      message: {
        ...input.message,
        data: {
          parts: [
            {
              type: 'file',
              mediaType: 'application/json',
              url: 'file:///stale/missing.txt',
              filename: 'note',
              providerMetadata: { cherry: { fileEntryId: 'managed-entry' } }
            }
          ]
        }
      }
    })
    const wire = await readWire()
    expect(wire.find((message) => message.method === 'session/prompt').params.prompt).toEqual([
      {
        type: 'text',
        text: `Attached files (read them with your tools using these absolute paths):\n- "note": ${file}`
      }
    ])
  })

  it('delivers binary documents and non-UTF-8 files by local path even when embeddedContext is enabled', async () => {
    const { connection } = create('acp', 'embedded-files')
    await connection.start(cwd)
    const pdf = path.join(cwd, 'report.pdf')
    const empty = path.join(cwd, 'empty.txt')
    const gbk = path.join(cwd, 'gbk.txt')
    await writeFile(pdf, Buffer.from([0, 255, 128, 37, 80, 68, 70]))
    await writeFile(empty, '')
    await writeFile(gbk, Buffer.from('c4e3bac3', 'hex'))
    await connection.send({
      message: {
        ...input.message,
        data: {
          parts: [
            { type: 'file', mediaType: 'application/pdf', url: pathToFileURL(pdf).href, filename: 'report.pdf' },
            { type: 'file', mediaType: 'text/plain', url: pathToFileURL(empty).href, filename: 'empty.txt' },
            { type: 'file', mediaType: 'text/plain', url: pathToFileURL(gbk).href, filename: 'gbk.txt' }
          ]
        }
      }
    })
    const wire = await readWire()
    expect(wire.find((message) => message.method === 'session/prompt').params.prompt).toEqual([
      {
        type: 'text',
        text:
          `Attached files (read them with your tools using these absolute paths):\n` +
          `- "report.pdf": ${pdf}\n` +
          `- "empty.txt": ${empty}\n` +
          `- "gbk.txt": ${gbk}`
      }
    ])
  })

  it.each(['no-images', 'missing-file', 'directory', 'missing-image'])(
    'rejects unusable attachments before sending any prompt (%s)',
    async (scenario) => {
      const { connection } = create('acp', scenario)
      await connection.start(cwd)
      const part =
        scenario === 'no-images'
          ? { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,aW1hZ2U=' }
          : {
              type: 'file',
              mediaType: scenario === 'missing-image' ? 'image/png' : 'text/plain',
              url: pathToFileURL(scenario === 'directory' ? cwd : path.join(cwd, 'missing')).href
            }
      await expect(connection.send({ message: { data: { parts: [part] } } } as AgentRuntimeUserInput)).rejects.toThrow()
      const wire = await readFile(path.join(cwd, 'wire.jsonl'), 'utf8')
      expect(wire).not.toContain('session/prompt')
    }
  )

  it.each(['mode', 'mode-legacy', 'mode-legacy-null', 'mode-both'])(
    'switches advertised modes and restores native state (%s)',
    async (scenario) => {
      const { connection } = create('acp', scenario)
      const acp = connection as AcpConnection
      await acp.start(cwd, 'native-session')
      const mode = acp.localSessionInfo.mode!
      expect(mode.currentValue).toBe('ask')
      await expect(acp.setMode(mode.id, 'invalid')).rejects.toThrow('no longer available')
      await acp.setMode(mode.id, 'plan')
      expect(acp.localSessionInfo.mode?.currentValue).toBe('plan')
      const wire = (await readFile(path.join(cwd, 'wire.jsonl'), 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
      const request = wire.find(
        (message) =>
          message.method === (scenario.startsWith('mode-legacy') ? 'session/set_mode' : 'session/set_config_option')
      )
      expect(request.params).toMatchObject(
        scenario.startsWith('mode-legacy') ? { modeId: 'plan' } : { configId: 'agent-mode', value: 'plan' }
      )
    }
  )

  it('keeps the confirmed mode when a change fails and removes withdrawn options', async () => {
    const failed = create('acp', 'mode-error').connection as AcpConnection
    await failed.start(cwd)
    await expect(failed.setMode('agent-mode', 'plan')).rejects.toThrow('Mode unavailable')
    expect(failed.localSessionInfo.mode?.currentValue).toBe('ask')
    const removed = create('acp', 'mode-removed').connection as AcpConnection
    await removed.start(cwd)
    await removed.setMode('agent-mode', 'plan')
    expect(removed.localSessionInfo.mode).toBeUndefined()
  })

  it('preserves thoughts, replaces plans, and merges partial tool details without replaying history', async () => {
    const { connection, events, closeAndDrain } = create('acp', 'rich-output')
    await connection.start(cwd, 'native-session')
    await connection.send(input)
    await closeAndDrain()
    const chunks = observedParts(events)
    expect(chunks.filter((chunk) => chunk.type === 'append' && chunk.kind === 'reasoning')).toEqual([
      expect.objectContaining({ text: 'Inspect first' }),
      expect.objectContaining({ text: 'Then answer' })
    ])
    expect(chunks.filter((chunk) => chunk.type === 'open' && chunk.kind === 'reasoning')).toHaveLength(2)
    expect(chunks.filter((chunk) => chunk.type === 'finish' && chunk.kind === 'reasoning')).toHaveLength(2)
    const plans = chunks.flatMap((chunk) => (chunk.type === 'data-agent-plan' && 'data' in chunk ? [chunk] : []))
    expect(plans).toHaveLength(2)
    expect(plans[0].id).toBe(plans[1].id)
    expect(plans[1].data).toEqual({ entries: [{ content: 'Inspect', priority: 'high', status: 'completed' }] })
    const tools = chunks.filter((chunk) => chunk.type === 'dynamic-tool' && chunk.state === 'input-available')
    expect(tools).toContainEqual(
      expect.objectContaining({
        toolName: 'edit_file',
        callProviderMetadata: {
          cherry: {
            canonicalTool: expect.objectContaining({ rawName: 'edit_file', status: 'in_progress' })
          }
        }
      })
    )
    expect(
      chunks.findLast((chunk) => chunk.type === 'dynamic-tool' && chunk.state === 'output-available')
    ).toMatchObject({
      toolCallId: 'edit',
      toolName: 'apply_edit',
      input: { path: '/example' },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'edit',
            title: 'Edit example',
            rawName: 'apply_edit',
            status: 'completed',
            filePath: '/example',
            oldString: 'old',
            newString: 'new'
          }
        }
      },
      output: [{ type: 'diff', path: '/example', oldText: 'old', newText: 'new' }]
    })
    expect(chunks.filter((chunk) => chunk.type === 'dynamic-tool' && chunk.state === 'output-available')).toHaveLength(
      1
    )
  })

  it('preserves mixed output order and failed tool content without merging it into text', async () => {
    const { connection, events, closeAndDrain } = create('acp', 'rich-content')
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()
    const chunks = observedParts(events)
    const files = chunks.filter((chunk) => chunk.type === 'file')
    const markdownAppends = chunks.flatMap((chunk) => (chunk.type === 'append' && chunk.kind === 'text' ? [chunk] : []))
    expect(files).toEqual([
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,aW1hZ2U=' },
      { type: 'file', mediaType: 'audio/wav', url: 'data:audio/wav;base64,YXVkaW8=' },
      {
        type: 'file',
        mediaType: 'application/octet-stream',
        filename: 'example.bin',
        url: 'data:application/octet-stream;base64,YmluYXJ5'
      },
      {
        type: 'file',
        mediaType: 'image/png',
        url: 'data:image/png;base64,aW1hZ2U=',
        providerMetadata: { cherry: { reasoning: true } }
      }
    ])
    expect(markdownAppends.map((chunk) => chunk.text)).toEqual([
      'turn 1: ',
      '[report](https://example.com/report)\n\nResult report',
      '`file:///example.txt`\n\n```\nEmbedded result\n```',
      'Done'
    ])
    expect(markdownAppends[0].part).not.toBe(markdownAppends[3].part)
    expect(chunks.indexOf(files[0])).toBeGreaterThan(chunks.indexOf(markdownAppends[0]))
    expect(chunks.indexOf(files[3])).toBeLessThan(chunks.indexOf(markdownAppends[3]))
    expect(
      chunks.filter((chunk) => chunk.type === 'dynamic-tool' && chunk.state === 'output-error').at(-1)
    ).toMatchObject({
      toolCallId: 'output',
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'generic',
            status: 'failed',
            blocks: expect.arrayContaining([
              { type: 'media', block: { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' } }
            ])
          }
        }
      }
    })
    expect(chunks.filter((chunk) => chunk.type === 'dynamic-tool' && chunk.state === 'output-error')).toEqual([
      expect.objectContaining({ toolCallId: 'output', errorText: 'Read failed' })
    ])
  })

  it('closes a partial thought on interruption without starting another response', async () => {
    const { connection, events, drained } = create('acp', 'rich-cancel')
    await connection.start(cwd)
    const sending = connection.send(input)
    await vi.waitFor(() =>
      expect(observedParts(events).some((chunk) => chunk.type === 'append' && chunk.kind === 'reasoning')).toBe(true)
    )
    await connection.close()
    await sending
    await drained
    const chunks = observedParts(events)
    expect(chunks.filter((chunk) => chunk.type === 'finish' && chunk.kind === 'reasoning')).toHaveLength(1)
    expect(chunks.filter((chunk) => chunk.type === 'append' && chunk.kind === 'reasoning')).toHaveLength(1)
  })

  it('preserves restored thought settings when the native model already matches', async () => {
    const { connection } = create('acp', 'thought-resume', 'fixture-model')
    await connection.start(cwd, 'native-session')
    expect(connection.localSessionInfo.thoughtLevel?.currentValue).toBe('balanced')
    const wire = await readWire()
    expect(wire.some((message) => message.method === 'session/set_config_option')).toBe(false)
  })

  it('keeps the resumed model and its setup controls when a different default is saved', async () => {
    const { connection, closeAndDrain } = create('acp', 'resume-model-setup', 'fixture-model')
    await connection.start(cwd, 'native-session')
    await closeAndDrain()
    expect(connection.localSessionInfo.activeModel?.id).toBe('updated-model')
    expect(connection.localSessionInfo.thoughtLevel?.currentValue).toBe('balanced')
    expect((await readWire()).some(({ method }) => method === 'session/set_config_option')).toBe(false)
  })

  it.each(['thought-legacy-duplicate', 'thought-legacy-distinct'])(
    'prefers configOptions over legacy modes regardless of matching labels (%s)',
    async (scenario) => {
      const { connection } = create('acp', scenario)
      const acp = connection as AcpConnection
      await acp.start(cwd)
      expect(acp.localSessionInfo.mode).toBeUndefined()
      await acp.setThoughtLevel('reasoning-budget', 'deep')
      expect(acp.localSessionInfo.thoughtLevel?.currentValue).toBe('deep')
      expect(acp.localSessionInfo.mode).toBeUndefined()
    }
  )

  it('writes Pi legacy thinking levels through native set_mode without publishing permission choices', async () => {
    const { connection } = create('acp', 'thought-legacy-only', undefined, 'pi-acp')
    const acp = connection as AcpConnection
    await acp.start(cwd)
    expect(acp.localSessionInfo.mode).toBeUndefined()
    await acp.setThoughtLevel('legacy-mode', 'deep')
    expect(acp.localSessionInfo.thoughtLevel?.currentValue).toBe('deep')
    expect((await readWire()).find(({ method }) => method === 'session/set_mode')?.params).toMatchObject({
      modeId: 'deep'
    })
  })

  it('treats an empty configOptions list as authoritative', async () => {
    const acp = create('acp', 'mode-legacy-empty').connection as AcpConnection
    await acp.start(cwd)
    expect(acp.localSessionInfo.mode).toBeUndefined()
    await expect(acp.setMode('legacy-mode', 'plan')).rejects.toThrow('no longer available')
  })

  it('stops using legacy modes when configOptions arrive in an update', async () => {
    const acp = create('acp', 'mode-legacy-upgrade').connection as AcpConnection
    await acp.start(cwd)
    expect(acp.localSessionInfo.mode?.currentValue).toBe('ask')
    await acp.setMode('legacy-mode', 'plan')
    expect(acp.localSessionInfo.mode).toBeUndefined()
    expect(acp.localSessionInfo.thoughtLevel?.currentValue).toBe('balanced')
    await acp.setThoughtLevel('reasoning-budget', 'deep')
    expect(acp.localSessionInfo.thoughtLevel?.currentValue).toBe('deep')
    expect(acp.localSessionInfo.mode).toBeUndefined()
  })

  it('keeps the newly advertised mode when a legacy set_mode reply arrives after config_option_update', async () => {
    const acp = create('acp', 'mode-legacy-upgrade-with-mode').connection as AcpConnection
    await acp.start(cwd)
    await acp.setMode('legacy-mode', 'plan')
    expect(acp.localSessionInfo.mode).toMatchObject({ id: 'legacy-mode', currentValue: 'ask' })
    expect(acp.localSessionInfo.configOptions).toContainEqual(
      expect.objectContaining({
        category: 'mode',
        id: 'legacy-mode',
        currentValue: 'ask'
      })
    )
  })

  it.each([
    ['thought', 'reasoning-budget'],
    ['thought-uncategorized', 'effort']
  ])('applies and publishes the advertised ACP effort (%s)', async (scenario, configId) => {
    const { connection, events } = create('acp', scenario)
    await connection.start(cwd)
    const acp = connection as AcpConnection
    expect(acp.localSessionInfo.thoughtLevel).toMatchObject({
      id: configId,
      currentValue: 'balanced',
      options: [
        { value: 'balanced', name: 'Balanced' },
        { value: 'deep', name: 'Deep' }
      ]
    })
    await expect(acp.setThoughtLevel(configId, 'high')).rejects.toThrow('no longer available')
    await acp.setThoughtLevel(configId, 'deep')
    expect(acp.localSessionInfo.thoughtLevel).toMatchObject({ currentValue: 'deep', modelId: 'fixture-default' })
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'local-session-info',
          info: expect.objectContaining({ thoughtLevel: expect.objectContaining({ currentValue: 'deep' }) })
        })
      )
    )
    const wire = await readWire()
    expect(
      wire.filter((message) => message.method === 'session/set_config_option').map((message) => message.params)
    ).toEqual([{ sessionId: 'native-session', configId, value: 'deep' }])
  })

  it('waits for a pending thought change before prompting and rejects concurrent changes', async () => {
    const { connection, events, text } = create('acp', 'thought-delayed')
    await connection.start(cwd)
    const changing = (connection as AcpConnection).setThoughtLevel('reasoning-budget', 'deep')
    await expect((connection as AcpConnection).setThoughtLevel('reasoning-budget', 'balanced')).rejects.toThrow('busy')
    await Promise.all([changing, connection.send(input)])
    await vi.waitFor(() => expect(text()).toBe('turn 1: hello'))
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(connection.localSessionInfo.thoughtLevel?.currentValue).toBe('deep')
  })

  it('preserves the previous thought value on rejection and removes withdrawn options', async () => {
    const failed = create('acp', 'thought-error')
    await failed.connection.start(cwd)
    await expect((failed.connection as AcpConnection).setThoughtLevel('reasoning-budget', 'deep')).rejects.toThrow(
      'Reasoning unavailable'
    )
    expect(failed.connection.localSessionInfo.thoughtLevel?.currentValue).toBe('balanced')
    const removed = create('acp', 'thought-removed')
    await removed.connection.start(cwd)
    await (removed.connection as AcpConnection).setThoughtLevel('reasoning-budget', 'deep')
    expect(removed.connection.localSessionInfo.thoughtLevel).toBeUndefined()
  })

  it('selects legacy ACP models and prefers config options when both interfaces exist', async () => {
    const legacy = create('acp', 'legacy-models', 'legacy-model')
    await legacy.connection.start(cwd)
    expect(legacy.connection.localSessionInfo.models).toEqual([
      {
        id: 'legacy-model',
        name: 'Legacy model',
        description: 'Legacy model description',
        _meta: { fixture: { modalities: ['text'] } }
      }
    ])
    expect(legacy.connection.localSessionInfo.activeModel?.id).toBe('legacy-model')
    const modern = create('acp', 'both-models', 'fixture-model')
    await modern.connection.start(cwd)
    expect(modern.connection.localSessionInfo.models).toEqual([
      {
        id: 'fixture-model',
        name: 'Fixture model',
        description: 'Live model description',
        _meta: { fixture: { modalities: ['image'] } }
      }
    ])
    const wire = await readWire()
    expect(
      wire.filter((message) => message.method === 'session/set_model').map((message) => message.params.modelId)
    ).toEqual(['legacy-model'])
    expect(
      wire.filter((message) => message.method === 'session/set_config_option').map((message) => message.params.value)
    ).toEqual(['fixture-model'])
  })

  it.each([undefined, 'native-session'])(
    'keeps initial commands and config while suppressing replay (resume=%s)',
    async (resume) => {
      const { connection, events, text, closeAndDrain } = create('acp', 'initial-updates')
      await connection.start(cwd, resume)
      await closeAndDrain()
      expect(events.filter((event) => event.type === 'supported-commands')).toEqual([
        { type: 'supported-commands', commands: [{ name: 'review', description: 'Review code', argumentHint: '' }] }
      ])
      expect(connection.localSessionInfo.activeModel?.id).toBe('updated-model')
      expect(
        events.filter((event) => event.type === 'local-session-info').map(({ info }) => info.activeModel?.id)
      ).toEqual(['updated-model'])
      expect(text()).toBe('')
    }
  )

  it.each([
    ['end_turn', 'stop'],
    ['max_tokens', 'length'],
    ['max_turn_requests', 'length'],
    ['refusal', 'content-filter'],
    ['cancelled', undefined]
  ])('preserves termination semantics for %s', async (reason, finishReason) => {
    const { connection, events, closeAndDrain } = create('acp', `stop:${reason}`)
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()
    const finishes = events.flatMap((event) =>
      event.type === 'turn-complete' && event.finishReason ? [event.finishReason] : []
    )
    expect(finishes).toEqual(finishReason ? [finishReason] : [])
    expect(events.filter((event) => event.type === 'turn-complete')).toEqual([
      { type: 'turn-complete', ...(reason === 'cancelled' ? { status: 'paused' } : { finishReason }) }
    ])
    if (reason === 'refusal') {
      expect(events).toContainEqual({
        type: 'notice',
        notice: { severity: 'warning', title: expect.any(String) }
      })
    }
  })

  it.each(['max_tokens', 'max_turn_requests', 'refusal'])(
    'fails an unattended ACP turn stopped by %s and keeps partial output',
    async (reason) => {
      const { connection, events, closeAndDrain, text } = create(
        'acp',
        `stop:${reason}`,
        undefined,
        undefined,
        undefined,
        true
      )
      await connection.start(cwd)
      await connection.send(input)
      await closeAndDrain()
      expect(text()).toContain('hello')
      expect(events.some((event) => event.type === 'error')).toBe(true)
      expect(events.some((event) => event.type === 'turn-complete')).toBe(false)
    }
  )

  it.each([undefined, 'native-session'])(
    'publishes current context snapshots from ACP creation or recovery: %s',
    async (resume) => {
      const { connection, events, closeAndDrain } = create('acp', 'context-usage')
      await connection.start(cwd, resume)
      await connection.send(input)
      await connection.send(input)
      await closeAndDrain()
      const readings = events.flatMap((event) =>
        event.type === 'context-usage' && event.result.status === 'confirmed' ? [event.result.value] : []
      )
      expect(readings).toEqual(
        [
          { used: 20, contextWindow: 100 },
          { used: 40, contextWindow: 100 },
          { used: 10 },
          { used: 10, contextWindow: 100 },
          { used: 10 }
        ].map(({ used, contextWindow }, index) => ({
          model: 'fixture-default',
          revision: String(index + 1),
          ...(contextWindow === undefined ? {} : { contextWindow }),
          basis: 'current-context',
          used: { tokens: used, precision: 'reported' }
        }))
      )
      expect(events.filter((event) => event.type === 'usage')).toEqual([])
    }
  )

  it.each([undefined, 'native-session'])(
    'retains cumulative costs independently of context and invocation usage: %s',
    async (resume) => {
      const { connection, events, closeAndDrain } = create('acp', 'session-cost')
      await connection.start(cwd, resume)
      await connection.send(input)
      await closeAndDrain()
      const snapshots = events.flatMap((event) => (event.type === 'session-cost' ? [event.snapshot] : []))
      expect(snapshots.map((snapshot) => snapshot.cost)).toEqual([
        { amount: 0.4, currency: 'EUR' },
        { amount: 0.25, currency: 'EUR' },
        { amount: 0, currency: 'CNY' }
      ])
      expect(
        snapshots.every((snapshot) => snapshot.nativeSessionId === 'native-session' && snapshot.reportedAt > 0)
      ).toBe(true)
      expect(events.filter((event) => event.type === 'usage')).toEqual([])
    }
  )

  it('records only reported prompt usage, includes cache and reasoning, and resets between turns', async () => {
    const { connection, events, closeAndDrain } = create('acp', 'usage')
    await connection.start(cwd)
    await connection.send(input)
    await connection.send(input)
    await closeAndDrain()
    const invocations = events.flatMap((event) => (event.type === 'local-turn-usage' ? [event.summary] : []))
    expect(invocations).toHaveLength(2)
    expect(invocations[0].usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      noCacheTokens: 50,
      reasoningTokens: 5,
      cacheReadTokens: 40,
      cacheWriteTokens: 10
    })
    expect(invocations[1].usage).toEqual({ inputTokens: 3, outputTokens: 2, totalTokens: 5, noCacheTokens: 3 })
    expect(invocations.every((summary) => summary.nativeSessionId && summary.correlation === 'unknown')).toBe(true)
    expect(events.filter((event) => event.type === 'usage')).toEqual([])
  })

  it('applies Grok legacy effort to the active native model and hides it for an unsupported model', async () => {
    const { connection } = create('acp', 'grok-legacy-effort', undefined, 'grok-build')
    await connection.start(cwd)
    const effort = connection.localSessionInfo.thoughtLevel
    expect(effort).toMatchObject({ modelId: 'grok-reasoning', currentValue: 'medium' })
    if (!effort) throw new Error('Missing Grok effort')
    const applied = await (connection as AcpConnection).setThoughtLevel(effort.id, 'xhigh')
    expect(applied.thoughtLevel?.currentValue).toBe('xhigh')

    const unsupported = create('acp', 'grok-legacy-effort', 'grok-basic', 'grok-build').connection
    await unsupported.start(cwd)
    expect(unsupported.localSessionInfo.activeModel?.id).toBe('grok-basic')
    expect(unsupported.localSessionInfo.thoughtLevel).toBeUndefined()
    const wire = await readWire()
    expect(wire.filter(({ method }) => method === 'session/set_model').map(({ params }) => params)).toEqual([
      { sessionId: 'native-session', modelId: 'grok-reasoning', _meta: { reasoningEffort: 'xhigh' } },
      { sessionId: 'native-session', modelId: 'grok-basic' }
    ])
  })

  it('reads suggestions from the bound Grok session and drops a response for an older request', async () => {
    const { connection, closeAndDrain } = create('acp', 'grok-prediction', undefined, 'grok-build')
    const grok = connection as AcpConnection
    await grok.start(cwd)
    const signal = new AbortController().signal
    expect(await grok.predictPrompt?.(signal)).toBe('run the tests')
    expect(await grok.predictPrompt?.(signal)).toBe('')
    await closeAndDrain()
  })

  it('answers the original Grok question with exact labels, notes and option previews', async () => {
    const { connection, events, closeAndDrain } = create('acp', 'grok-question', undefined, 'grok-build')
    await connection.start(cwd)
    const sending = connection.send(input)
    const { request } = await waitForApproval(events)
    expect(request).toMatchObject({
      toolName: 'AskUserQuestion',
      toolCallId: 'grok-interaction',
      input: { responseMode: 'native-request' }
    })
    toolApprovalRegistry.dispatch(request.approvalId, {
      approved: true,
      updatedInput: {
        selections: [{ selected: ['A, B', 'C'] }, { selected: [], notes: 'Because' }, { selected: ['Show'] }],
        answers: { 'Which?': 'A, B, C', 'Why?': 'Because', 'Preview?': 'Show' }
      }
    })
    await sending
    await closeAndDrain()
    expect((await readWire()).find((message) => message.id === 'callback-1')?.result).toEqual({
      outcome: 'accepted',
      answers: { 'Which?': ['A, B', 'C'], 'Why?': ['Other'], 'Preview?': ['Show'] },
      annotations: { 'Why?': { notes: 'Because' }, 'Preview?': { preview: 'Diagram' } }
    })
    const last = observedParts(events)
      .filter((part) => part.type === 'dynamic-tool' && part.toolCallId === request.toolCallId)
      .at(-1)
    expect(last).toMatchObject({
      toolName: 'AskUserQuestion',
      state: 'output-available',
      output: { answers: { 'Why?': 'Because' } }
    })
  })

  it.each([
    [{ approved: true }, { outcome: 'approved' }],
    [
      { approved: false, reason: 'Change the release date', reasonSource: 'user' },
      { outcome: 'cancelled', feedback: 'Change the release date' }
    ],
    [{ approved: false, reasonSource: 'user' }, { outcome: 'abandoned' }],
    [{ approved: false, reason: 'The runtime closed' }, { outcome: 'abandoned' }]
  ] as const)('returns the Grok plan decision on its native request (%j)', async (decision, expected) => {
    const { connection, events, closeAndDrain } = create('acp', 'grok-plan', undefined, 'grok-build')
    await connection.start(cwd)
    const sending = connection.send(input)
    const { request } = await waitForApproval(events)
    expect(request).toMatchObject({ toolName: 'ExitPlanMode', input: { plan: '# Release plan' } })
    toolApprovalRegistry.dispatch(request.approvalId, decision)
    await sending
    await closeAndDrain()
    expect((await readWire()).find((message) => message.id === 'callback-1')?.result).toEqual(expected)
  })

  it.each([
    ['grok-question-plan', 'discuss', 'chat_about_this'],
    ['grok-question-plan', 'skip-interview', 'skip_interview'],
    ['grok-question', 'skip-interview', 'cancelled']
  ] as const)(
    'scopes %s %s to the original wire request and archives the delivered decision',
    async (scenario, action, outcome) => {
      const { connection, events, closeAndDrain } = create('acp', scenario, undefined, 'grok-build')
      await connection.start(cwd)
      const sending = connection.send(input)
      const { request } = await waitForApproval(events)
      if (scenario === 'grok-question-plan')
        expect(request.input).toMatchObject({ interviewActions: ['discuss', 'skip-interview'] })
      else expect(request.input).not.toHaveProperty('interviewActions')
      toolApprovalRegistry.dispatch(request.approvalId, {
        approved: true,
        updatedInput: {
          action,
          selections: [
            { selected: ['C', 'A, B'] },
            { selected: [], freeform: true, notes: 'private draft' },
            { selected: [] }
          ],
          answers: { 'Which?': 'stale answer' }
        }
      })
      await sending
      await closeAndDrain()
      const wire = await readWire()
      const partial = { 'Which?': 'A, B, C', 'Why?': 'Other' }
      expect(wire.find((message) => message.id === 'callback-1')?.result).toEqual(
        outcome === 'cancelled' ? { outcome } : { outcome, partial_answers: partial }
      )
      expect(wire.filter((message) => message.method === 'session/prompt')).toHaveLength(1)
      const last = observedParts(events)
        .filter((part) => part.type === 'dynamic-tool' && part.toolCallId === request.toolCallId)
        .at(-1)
      expect(last).toMatchObject({
        state: 'output-available',
        output: outcome === 'cancelled' ? { approved: false } : { interviewAction: action, answers: partial }
      })
    }
  )

  it('can skip the entire Grok plan interview before answering the first question', async () => {
    const { connection, events, closeAndDrain } = create('acp', 'grok-question-plan', undefined, 'grok-build')
    await connection.start(cwd)
    const sending = connection.send(input)
    const { request } = await waitForApproval(events)
    toolApprovalRegistry.dispatch(request.approvalId, {
      approved: true,
      updatedInput: { action: 'skip-interview', selections: [{ selected: [] }, { selected: [] }, { selected: [] }] }
    })
    await sending
    await closeAndDrain()
    expect((await readWire()).find((message) => message.id === 'callback-1')?.result).toEqual({
      outcome: 'skip_interview',
      partial_answers: {}
    })
  })

  it.each(['grok-question-cancel', 'grok-question-invalid'])('retires a Grok question after %s', async (scenario) => {
    const { connection, events, closeAndDrain } = create('acp', scenario, undefined, 'grok-build')
    await connection.start(cwd)
    const sending = connection.send(input)
    const { request } = await waitForApproval(events)
    if (scenario === 'grok-question-invalid') {
      toolApprovalRegistry.dispatch(request.approvalId, {
        approved: true,
        updatedInput: { selections: [{ selected: ['invented'] }, { selected: [] }, { selected: [] }] }
      })
    }
    await sending
    expect(toolApprovalRegistry.hasSession('session')).toBe(false)
    expect(toolApprovalRegistry.dispatch(request.approvalId, { approved: true })).toBeUndefined()
    await closeAndDrain()
    expect((await readWire()).find((message) => message.id === 'callback-1')?.result).toEqual({ outcome: 'cancelled' })
  })

  it.each([
    ['grok-question-foreign', 'grok-build', false, { result: { outcome: 'cancelled' } }],
    ['grok-plan', 'grok-build', true, { result: { outcome: 'abandoned' } }],
    ['grok-question', undefined, false, { error: { code: -32601 } }]
  ] as const)(
    'only opens native Grok approvals in the owning interactive session (%s, %s)',
    async (scenario, preset, headless, expected) => {
      const { connection, events, closeAndDrain } = create('acp', scenario, undefined, preset, undefined, headless)
      await connection.start(cwd)
      await connection.send(input)
      await closeAndDrain()
      expect(events.filter((event) => event.type === 'tool-approval-request')).toHaveLength(0)
      expect((await readWire()).find((message) => message.id === 'callback-1')).toMatchObject(expected)
    }
  )

  it.each(['xai-usage', 'xai-usage-legacy'])(
    'attributes only matching foreground completions for %s',
    async (scenario) => {
      const { connection, events, closeAndDrain } = create('acp', scenario, undefined, 'grok-build')
      await connection.start(cwd)
      await connection.send(input)
      await connection.send(input)
      await closeAndDrain()
      const invocations = events.flatMap((event) => (event.type === 'local-turn-usage' ? [event.summary] : []))
      expect(invocations).toHaveLength(1)
      expect(invocations[0].usage).toEqual({
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        noCacheTokens: 50,
        reasoningTokens: 5,
        cacheReadTokens: 40,
        cacheWriteTokens: 10
      })
      expect(events.filter((event) => event.type === 'usage')).toEqual([])
      const requests = (await readWire()).filter(({ method }) => method === 'session/prompt')
      const ids = requests.map(({ params }) => params._meta.promptId)
      expect(ids).toHaveLength(2)
      expect(ids[0]).not.toBe(ids[1])
    }
  )

  it('prefers the Grok prompt result over fallback notifications and keeps reported zero usage', async () => {
    const { connection, events, closeAndDrain } = create('acp', 'xai-usage-response', undefined, 'grok-build')
    await connection.start(cwd)
    await connection.send(input)
    await connection.send(input)
    await closeAndDrain()
    expect(events.flatMap((event) => (event.type === 'local-turn-usage' ? [event.summary.usage] : []))).toEqual([
      { inputTokens: 7, outputTokens: 2, totalTokens: 9, noCacheTokens: 7 },
      { inputTokens: 0, outputTokens: 0, totalTokens: 0, noCacheTokens: 0 }
    ])
  })

  it('leaves usage unknown when Grok returns a different native prompt ID', async () => {
    const { connection, events, closeAndDrain } = create('acp', 'xai-usage-reassigned', undefined, 'grok-build')
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()
    expect(events.some((event) => event.type === 'local-turn-usage')).toBe(false)
  })

  it.each(['copilot', undefined])('uses ordinary ACP usage for preset %s', async (presetId) => {
    const { connection, events, closeAndDrain } = create('acp', 'xai-usage-response', undefined, presetId)
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()
    expect(events.some((event) => event.type === 'local-turn-usage')).toBe(false)
    const request = (await readWire()).find(({ method }) => method === 'session/prompt')
    expect(request.params._meta?.promptId).toBeUndefined()
  })

  it('keeps Codex usage scoped to the turn without counting history or duplicate notifications', async () => {
    const { connection, events, closeAndDrain } = create('codex', 'codex-usage')
    await connection.start(cwd, 'native-session')
    await connection.send(input)
    await vi.waitFor(() => expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(1))
    await connection.send(input)
    await vi.waitFor(() => expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(2))
    await closeAndDrain()
    const summaries = events.flatMap((event) => (event.type === 'local-turn-usage' ? [event.summary] : []))
    expect(summaries.at(-1)?.usage).toEqual({
      inputTokens: 40,
      outputTokens: 4,
      totalTokens: 44,
      cacheReadTokens: 20,
      noCacheTokens: 20,
      reasoningTokens: 2
    })
    expect(summaries.find((summary) => summary.usage.totalTokens === 330)?.usage).toEqual({
      inputTokens: 300,
      outputTokens: 30,
      totalTokens: 330,
      cacheReadTokens: 150,
      noCacheTokens: 150,
      reasoningTokens: 15
    })
    expect(
      summaries.every((summary) => summary.nativeSessionId === 'native-session' && summary.correlation === 'unknown')
    ).toBe(true)
    expect(events.filter((event) => event.type === 'usage')).toEqual([])
  })

  it.each(['normal', 'codex-usage-invalid'])('does not invent Codex usage for %s notifications', async (scenario) => {
    const { connection, events, closeAndDrain, text } = create('codex', scenario)
    await connection.start(cwd)
    await connection.send(input)
    await vi.waitFor(() => expect(events.some((event) => event.type === 'turn-complete')).toBe(true))
    await closeAndDrain()
    expect(text()).toContain('hello')
    expect(events.filter((event) => event.type === 'local-turn-usage')).toEqual([])
  })

  it('marks context usage as unsupported without inventing numbers when the agent omits it', async () => {
    const { connection, events, closeAndDrain } = create('acp')
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()
    expect(
      events.filter(
        (event) =>
          event.type === 'usage' ||
          event.type === 'local-turn-usage' ||
          (event.type === 'context-usage' && event.result.status !== 'unsupported')
      )
    ).toEqual([])
    expect(events).toContainEqual({
      type: 'context-usage',
      result: expect.objectContaining({ status: 'unsupported' })
    })
  })

  // Enumeration must not infer, apply a stale saved model, or create a Codex thread.
  it.each(['acp', 'codex'] as const)('%s loads real model IDs without sending a prompt', async (protocol) => {
    const catalog = await listLocalAgentModels({
      presetId: protocol === 'codex' ? 'codex' : undefined,
      enabled: false,
      nativeModel: 'stale-model',
      executableOverride: process.execPath,
      args: [fixture, protocol, 'normal'],
      env: { FIXTURE_LOG: path.join(cwd, 'models.jsonl') }
    })
    expect(catalog.models).toHaveLength(1)
    expect(catalog.models[0]).toMatchObject({ id: 'fixture-model', name: 'Fixture model' })
    if (protocol === 'codex') expect(catalog.models[0].effort?.options.map(({ value }) => value)).toContain('ultra')
    const wire = await readWire('models.jsonl')
    expect(
      wire.some((message) =>
        ['session/prompt', 'turn/start', 'thread/start', 'session/set_config_option'].includes(message.method)
      )
    ).toBe(false)
  })

  it('reads setup model updates for the queried ACP session without granting host access', async () => {
    const catalog = await listLocalAgentModels(fixtureConfig('acp', 'close-management-catalog'))
    expect(LocalAgentModelCatalogSchema.parse(catalog)).toMatchObject({
      models: [
        {
          id: 'updated-model',
          name: 'Updated model',
          description: 'Updated model description',
          _meta: { fixture: { modalities: ['text', 'image'] } },
          effort: { options: [{ value: 'balanced' }, { value: 'deep' }] }
        },
        { id: 'alternate-model', name: 'Alternate model' }
      ],
      activeModel: { id: 'updated-model' }
    })
    expect(catalog.models[1]).not.toHaveProperty('effort')
    const wire = await readWire()
    expect(wire.map(({ method }) => method)).toEqual(['initialize', 'session/new', 'session/close'])
    const capabilities = wire[0].params.clientCapabilities
    expect(capabilities.fs).toEqual({ readTextFile: false, writeTextFile: false })
    expect(capabilities.terminal).toBe(false)
    expect(capabilities).not.toHaveProperty('elicitation')
    expect(wire[1].params.mcpServers).toEqual([])
  })

  it('lists Grok effort per model without opening a session', async () => {
    const catalog = await listLocalAgentModels({
      ...fixtureConfig('acp', 'grok-model-catalog'),
      presetId: 'grok-build'
    })
    expect(catalog.models).toEqual([
      {
        id: 'grok-reasoning',
        name: 'Grok Reasoning',
        description: 'Grok model description',
        _meta: { reasoningEfforts: [{ value: 'high', label: 'High', default: true }], fixture: { fast: true } },
        effort: { defaultValue: 'high', options: [{ value: 'high', name: 'High' }] }
      },
      { id: 'grok-basic', name: 'Grok Basic' }
    ])
    expect((await readWire()).map(({ method }) => method)).toEqual(['initialize', '_x.ai/models/list'])
  })

  it('matches subscription model aliases for display while preserving the native model identity', async () => {
    vi.mocked(application.getPath).mockImplementation((key, filename) =>
      key === 'feature.provider_registry.data' && filename
        ? path.resolve('packages/provider-registry/data', filename)
        : path.join(cwd, filename ?? '')
    )
    providerRegistryService.clearCache()
    const id = 'kimi-code/kimi-for-coding'
    const hint = { fixture: { tier: 'subscription' } }
    const models = [
      { id, name: 'K2.8 Preview', _meta: hint },
      { id: 'kimi-code/k3-256k', name: 'K3-256k' },
      { id, name: 'Different release' },
      { id: 'kimi-code/k3.2-flash', name: 'K3.2 Flash' },
      { id: 'kimi-code/k3.1-pro', name: 'K3.1 Pro' }
    ]
    try {
      const [preview, restricted, unknown, flash, pro] = enrichLocalAgentModels(models, 'kimi')
      expect(preview).toMatchObject({
        id,
        name: 'K2.8 Preview',
        _meta: hint,
        registryModel: {
          id: 'kimi-k2-8-preview',
          capabilities: expect.arrayContaining(['reasoning', 'function-call'])
        }
      })
      expect(restricted).toMatchObject({ id: 'kimi-code/k3-256k', registryModel: { id: 'kimi-k3' } })
      expect(unknown).toEqual(models[2])
      expect(pro).toMatchObject({ id: 'kimi-code/k3.1-pro', registryModel: { id: 'kimi-k3-1-pro' } })
      expect(flash).toMatchObject({
        id: 'kimi-code/k3.2-flash',
        registryModel: {
          capabilities: expect.arrayContaining([
            'function-call',
            'reasoning',
            'image-recognition',
            'video-recognition'
          ]),
          inputModalities: ['text', 'image', 'video']
        }
      })
      const [oss, orchestrator] = enrichLocalAgentModels(
        [
          { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
          { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }
        ],
        'antigravity-acp'
      )
      expect(oss).toMatchObject({
        id: 'gpt-oss-120b-medium',
        registryModel: { id: 'gpt-oss-120b', capabilities: expect.arrayContaining(['reasoning', 'function-call']) }
      })
      expect(orchestrator.registryModel).toBeUndefined()

      const cursor = await listLocalAgentModels({ presetId: 'cursor', enabled: true, args: [], env: {} })
      expect(cursor.models[0]).toMatchObject({
        id: 'opus-5.5',
        description: 'Native description',
        registryModel: {
          id: 'claude-opus-5-5',
          capabilities: expect.arrayContaining(['reasoning', 'function-call'])
        }
      })
      expect(cursor.models[1].registryModel).toBeUndefined()
    } finally {
      providerRegistryService.clearCache()
    }
  })

  it('loads Antigravity models from the official agy ACP command', async () => {
    const windows = process.platform === 'win32'
    const command = path.join(cwd, windows ? 'agy.cmd' : 'agy')
    const invoke = `"${process.execPath}" "${fixture}" acp normal`
    await writeFile(
      command,
      windows
        ? `@echo off\r\nif not "%~1"=="acp" exit /b 2\r\n${invoke}\r\n`
        : `#!/bin/sh\n[ "$1" = acp ] || exit 2\nexec ${invoke}\n`,
      { mode: 0o755 }
    )
    MockApplicationUtils.setService('BinaryManager', {
      getToolSnapshots: async () => ({ agy: { name: 'agy', availability: { source: 'system', path: command } } })
    })
    const catalog = await listLocalAgentModels({
      presetId: 'antigravity-acp',
      enabled: true,
      args: [],
      env: {}
    })
    expect(catalog.models).toEqual([{ id: 'fixture-model', name: 'Fixture model' }])
  })

  it.each(['acp', 'codex'] as const)('%s applies the selected native model on connection', async (protocol) => {
    const { connection } = create(protocol, 'normal', 'fixture-model')
    await connection.start(cwd)
    expect(connection.localSessionInfo.activeModel?.id).toBe('fixture-model')
    const wire = await readWire()
    const request = wire.find(
      (message) => message.method === (protocol === 'acp' ? 'session/set_config_option' : 'thread/start')
    )
    expect(request.params).toMatchObject(
      protocol === 'acp' ? { configId: 'model', value: 'fixture-model' } : { model: 'fixture-model' }
    )
  })

  it.each([undefined, 'native-session'])(
    'uses the bound gateway model in Codex with resume token %s',
    async (resume) => {
      const model = 'openai:gpt-6-luna'
      const modelProvider = 'cherry-studio'
      const dispose = vi.fn(async () => {})
      const resolveLaunch = codexLaunch.resolveCodexLaunch
      const launch = vi.spyOn(codexLaunch, 'resolveCodexLaunch').mockImplementationOnce(async (...args) => ({
        ...(await resolveLaunch(...args)),
        modelBinding: { model, args: [], env: {}, files: {}, dispose }
      }))

      try {
        const { connection, closeAndDrain } = create('codex', 'normal', resume ? 'gpt-6-luna' : undefined)
        await connection.start(cwd, resume)

        const method = resume ? 'thread/resume' : 'thread/start'
        const wire = await readWire()
        expect(wire).toContainEqual(
          expect.objectContaining({ method, params: expect.objectContaining({ model, modelProvider }) })
        )
        expect(connection.localSessionInfo.activeModel?.id).toBe(model)

        await closeAndDrain()
        expect(dispose).toHaveBeenCalledTimes(1)
      } finally {
        launch.mockRestore()
      }
    }
  )

  it('rejects resuming a native Codex thread with a gateway provider so the caller rebuilds with history', async () => {
    const model = 'openai:gpt-6-luna'
    const modelProvider = 'cherry-studio'
    const dispose = vi.fn(async () => {})
    const resolveLaunch = codexLaunch.resolveCodexLaunch
    const launch = vi.spyOn(codexLaunch, 'resolveCodexLaunch').mockImplementation(async (...args) => ({
      ...(await resolveLaunch(...args)),
      modelBinding: { model, args: [], env: {}, files: {}, dispose }
    }))

    try {
      const { connection } = create('codex', 'codex-provider-mismatch', 'gpt-6-luna')
      await expect(connection.start(cwd, 'native-session')).rejects.toBeInstanceOf(LocalAgentSessionRestoreError)
      const wire = await readWire()
      expect(wire).toContainEqual(
        expect.objectContaining({
          method: 'thread/resume',
          params: expect.objectContaining({ model, modelProvider, threadId: 'native-session' })
        })
      )
      expect(wire.some(({ method }) => method === 'thread/start')).toBe(false)
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      launch.mockRestore()
    }
  })

  it('starts a fresh Codex thread with the gateway provider when prewarm resume mismatches', async () => {
    const model = 'openai:gpt-6-luna'
    const modelProvider = 'cherry-studio'
    const dispose = vi.fn(async () => {})
    const resolveLaunch = codexLaunch.resolveCodexLaunch
    const launch = vi.spyOn(codexLaunch, 'resolveCodexLaunch').mockImplementationOnce(async (...args) => ({
      ...(await resolveLaunch(...args)),
      modelBinding: { model, args: [], env: {}, files: {}, dispose }
    }))

    try {
      const { connection, closeAndDrain } = create('codex', 'codex-provider-mismatch')
      if (!(connection instanceof CodexSessionHost)) throw new Error('Expected Codex fixture')
      await connection.start(cwd, { kind: 'empty-prewarm', threadId: 'stale-prewarm-thread' })

      const wire = await readWire()
      expect(wire).toContainEqual(
        expect.objectContaining({
          method: 'thread/resume',
          params: expect.objectContaining({ model, modelProvider, threadId: 'stale-prewarm-thread' })
        })
      )
      expect(wire).toContainEqual(
        expect.objectContaining({
          method: 'thread/start',
          params: expect.objectContaining({ model, modelProvider })
        })
      )
      expect(connection.localSessionInfo.activeModel?.id).toBe(model)

      await closeAndDrain()
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      launch.mockRestore()
    }
  })

  it('sends the advertised ACP model ID for a provider-configured model', async () => {
    const { connection, text, closeAndDrain } = create(
      'acp',
      'provider-qwen',
      'deepseek/deepseek-flash',
      'qwen',
      'cherryin::deepseek/deepseek-flash'
    )
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()
    expect(text()).toContain('hello')
    const selection = (await readWire()).find((message) => message.method === 'session/set_config_option')
    expect(selection.params.value).toBe('deepseek/deepseek-flash(openai)')
  })

  it.each(['acp', 'codex'] as const)('%s handshake never sends a prompt', async (protocol) => {
    expect((await checkLocalAgent(fixtureConfig(protocol, 'normal'))).ok).toBe(true)
    const wire = await readWire()
    expect(
      wire.some((message) => ['session/prompt', 'turn/start', 'thread/start', 'session/new'].includes(message.method))
    ).toBe(false)
    expect(wire[0].method).toBe('initialize')
  })

  it.each(['acp', 'codex'] as const)(
    '%s reuses its session for multiple turns and settles each once',
    async (protocol) => {
      const { connection, events, text } = create(protocol)
      await connection.start(cwd)
      await connection.send(input)
      await vi.waitFor(() => expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(1))
      await connection.send(input)
      await vi.waitFor(() => expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(2))
      expect(text()).toBe('turn 1: helloturn 2: hello')
      expect(connection.localSessionInfo.models).toEqual([{ id: 'fixture-model', name: 'Fixture model' }])
      expect(events.filter((event) => event.type === 'resume-token')).toEqual([
        { type: 'resume-token', token: 'native-session' }
      ])
    }
  )

  it('defers ACP resume-token until a turn runs on a new session, but publishes immediately on restore', async () => {
    const fresh = create('acp')
    await fresh.connection.start(cwd)
    expect(fresh.events.some((event) => event.type === 'local-session-info')).toBe(true)
    expect(fresh.events.filter((event) => event.type === 'resume-token')).toEqual([])

    await fresh.connection.send(input)
    await vi.waitFor(() => expect(fresh.events.filter((event) => event.type === 'turn-complete')).toHaveLength(1))
    expect(fresh.events.filter((event) => event.type === 'resume-token')).toEqual([
      { type: 'resume-token', token: 'native-session' }
    ])
    await fresh.closeAndDrain()

    const restored = create('acp')
    await restored.connection.start(cwd, 'native-session')
    expect(restored.events.filter((event) => event.type === 'resume-token')).toEqual([
      { type: 'resume-token', token: 'native-session' }
    ])
    await restored.closeAndDrain()
  })

  it.each(['approved-write', 'approved-write-changed', 'approved-write-repeated'])(
    'reuses only a single identical approved write (%s)',
    async (scenario) => {
      const { connection, events } = create('acp', scenario)
      await connection.start(cwd)
      const sending = connection.send(input)
      const first = await waitForApproval(events)
      expect(first.request).toMatchObject({
        toolName: 'Tool',
        providerMetadata: { cherry: { canonicalTool: { title: 'Write file' } } }
      })
      toolApprovalRegistry.dispatch(first.request.approvalId, { approved: true })
      if (scenario !== 'approved-write') {
        await vi.waitFor(() => expect(events.filter((event) => event.type === 'tool-approval-request')).toHaveLength(2))
        const next = events.filter((event) => event.type === 'tool-approval-request')[1]
        if (next.type !== 'tool-approval-request') throw new Error('Missing approval')
        toolApprovalRegistry.dispatch(next.request.approvalId, { approved: false })
      }
      await sending
      if (scenario === 'approved-write-changed')
        await expect(readFile(path.join(cwd, 'approved.txt'))).rejects.toThrow()
      else expect(await readFile(path.join(cwd, 'approved.txt'), 'utf8')).toBe('approved content')
      expect(events.filter((event) => event.type === 'tool-approval-request')).toHaveLength(
        scenario === 'approved-write' ? 1 : 2
      )
    }
  )

  it('does not carry an unused write approval into the next turn', async () => {
    const { connection, events } = create('acp', 'approved-write-later-turn')
    await connection.start(cwd)
    for (const approved of [true, false]) {
      events.length = 0
      const sending = connection.send(input)
      const approval = await waitForApproval(events)
      toolApprovalRegistry.dispatch(approval.request.approvalId, { approved })
      await sending
    }
    await expect(readFile(path.join(cwd, 'approved.txt'))).rejects.toThrow()
  })

  it('ends incomplete tool presentation without inventing a successful result', async () => {
    const { connection, events } = create('acp', 'missing-tool-result')
    await connection.start(cwd)
    await connection.send(input)
    await vi.waitFor(() => expect(events.some((event) => event.type === 'turn-complete')).toBe(true))
    const inputs = observedParts(events).flatMap((chunk) =>
      chunk.type === 'dynamic-tool' && chunk.state === 'input-available' ? [chunk] : []
    )
    expect(inputs.at(-1)).toMatchObject({
      callProviderMetadata: { cherry: { canonicalTool: { status: 'in_progress', turnEnded: true } } }
    })
    expect(
      observedParts(events).some((chunk) => chunk.type === 'dynamic-tool' && chunk.state === 'output-available')
    ).toBe(false)
  })

  it.each(['accept', 'decline', 'cancel', 'invalid', 'close'])(
    'returns a validated ACP form response or a distinct negative outcome (%s)',
    async (action) => {
      const { connection, events, text } = create('acp', 'elicitation')
      await connection.start(cwd)
      const sending = connection.send(input)
      const approval = await waitForApproval(events)
      expect(approval.request.toolName).toBe('AskUserQuestion')
      if (action === 'close') await connection.close()
      else
        toolApprovalRegistry.dispatch(approval.request.approvalId, {
          approved: action === 'accept' || action === 'invalid',
          updatedInput: {
            elicitationAction: action,
            elicitationContent: { count: action === 'invalid' ? 6 : 2, enabled: false }
          }
        })
      await sending
      if (action === 'close') {
        expect(toolApprovalRegistry.hasSession('session')).toBe(false)
        expect(await readFile(path.join(cwd, 'wire.jsonl'), 'utf8')).toContain('"action":"cancel"')
      } else {
        const result = JSON.parse(text().replace('turn 1: ', ''))
        expect(result).toEqual(
          action === 'accept'
            ? { action: 'accept', content: { count: 2, enabled: false } }
            : { action: action === 'invalid' ? 'cancel' : action }
        )
      }
    }
  )

  it('merges paired _other elicitation companions into the owning question and accepts custom-only replies', async () => {
    const { connection, events, text } = create('acp', 'elicitation-paired-other')
    await connection.start(cwd)
    const sending = connection.send(input)
    const approval = await waitForApproval(events)
    expect(approval.request.toolName).toBe('AskUserQuestion')
    expect(approval.request.input).toMatchObject({
      questions: [
        {
          id: 'q0',
          question: 'Link style?',
          options: [
            { id: 'Relative', label: 'Relative' },
            { id: 'Absolute', label: 'Absolute' }
          ],
          multiSelect: false
        },
        {
          id: 'q1',
          question: 'Confirm?',
          options: [
            { id: 'Yes', label: 'Yes' },
            { id: 'No', label: 'No' }
          ],
          multiSelect: false,
          allowCustomAnswer: false
        }
      ]
    })
    expect(
      (approval.request.input as { questions: Array<{ allowCustomAnswer?: boolean }> }).questions[0]
    ).not.toHaveProperty('allowCustomAnswer')
    toolApprovalRegistry.dispatch(approval.request.approvalId, {
      approved: true,
      updatedInput: {
        elicitationAction: 'accept',
        elicitationContent: { q0_other: 'Root-relative', q1: 'Yes' },
        answers: { q0: 'Root-relative', q1: 'Yes' }
      }
    })
    await sending
    expect(JSON.parse(text().replace('turn 1: ', ''))).toEqual({
      action: 'accept',
      content: { q0_other: 'Root-relative', q1: 'Yes' }
    })
  })

  it.each(['elicitation-foreign', 'elicitation-url'])(
    'does not present unsupported or foreign requests (%s)',
    async (scenario) => {
      const { connection, events, text } = create('acp', scenario)
      await connection.start(cwd)
      await connection.send(input)
      await vi.waitFor(() => expect(events.some((event) => event.type === 'turn-complete')).toBe(true))
      expect(events.some((event) => event.type === 'tool-approval-request')).toBe(false)
      expect(text()).toContain(scenario === 'elicitation-url' ? '-32602' : '"action":"cancel"')
    }
  )

  it.each(['accept', 'decline', 'complete', 'unsafe', 'headless'] as const)(
    'handles active-chat URL elicitation (%s)',
    async (mode) => {
      const { shell } = await import('electron')
      vi.mocked(shell.openExternal).mockClear()
      const scenario =
        mode === 'complete'
          ? 'elicitation-url-complete'
          : mode === 'unsafe'
            ? 'elicitation-url-unsafe'
            : 'elicitation-url-valid'
      const { connection, events, text } = create('acp', scenario, undefined, undefined, undefined, mode === 'headless')
      await connection.start(cwd)
      const sending = connection.send(input)
      if (mode === 'unsafe' || mode === 'headless') {
        await sending
        expect(events.some((event) => event.type === 'tool-approval-request')).toBe(false)
        expect(text()).toContain('-32602')
        expect(shell.openExternal).not.toHaveBeenCalled()
        return
      }
      const approval = await waitForApproval(events)
      expect(approval.request.toolName).toBe('Open URL')
      if (mode === 'accept' || mode === 'decline') {
        toolApprovalRegistry.dispatch(approval.request.approvalId, {
          approved: mode === 'accept',
          updatedInput: { localPermissionOption: mode }
        })
      }
      await sending
      if (mode === 'accept') {
        expect(shell.openExternal).toHaveBeenCalledWith('https://example.com/oauth')
        expect(JSON.parse(text().replace('turn 1: ', ''))).toEqual({ action: 'accept' })
      } else if (mode === 'decline') {
        expect(shell.openExternal).not.toHaveBeenCalled()
        expect(JSON.parse(text().replace('turn 1: ', ''))).toEqual({ action: 'decline' })
      } else {
        expect(shell.openExternal).not.toHaveBeenCalled()
        expect(events.some((event) => event.type === 'tool-approval-withdrawn')).toBe(true)
        expect(JSON.parse(text().replace('turn 1: ', ''))).toEqual({ action: 'cancel' })
      }
    }
  )

  it('preserves ACP permission option identity and scope', async () => {
    const { connection, events, text } = create('acp', 'permission')
    await connection.start(cwd)
    const sending = connection.send(input)
    const approval = await waitForApproval(events)
    expect(readCherryCallMeta({ callProviderMetadata: approval.request.providerMetadata })?.approval?.options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ optionId: 'always', decision: 'acceptForSession', label: 'allow_session' })
      ])
    )
    toolApprovalRegistry.dispatch(approval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'always' }
    })
    await sending
    expect(text()).toContain('"optionId":"always"')
    await vi.waitFor(() =>
      expect(
        observedParts(events).filter((chunk) => chunk.type === 'dynamic-tool' && chunk.state === 'output-available')
      ).toHaveLength(1)
    )
  })

  it('settles a standalone ACP approval card even when the agent uses a separate execution tool ID', async () => {
    const { connection, events } = create('acp', 'standalone-permission')
    await connection.start(cwd)
    const sending = connection.send(input)
    const approval = await waitForApproval(events)
    toolApprovalRegistry.dispatch(approval.request.approvalId, {
      approved: false,
      updatedInput: { localPermissionOption: 'deny' }
    })
    await sending
    expect(observedParts(events)).toContainEqual(
      expect.objectContaining({
        type: 'dynamic-tool',
        state: 'output-available',
        toolCallId: 'tool',
        output: { outcome: 'selected', optionId: 'deny' }
      })
    )
  })

  it.each(['command', 'file'])('keeps Codex %s approval details scoped to the current turn', async (kind) => {
    const { connection, events } = create('codex', `codex-approval-context-${kind}`)
    await connection.start(cwd)
    for (let turn = 0; turn < 2; turn++) {
      await connection.send(input)
      const approval = await waitForApproval(events)
      expect(approval.request.input).toMatchObject({
        threadId: 'native-session',
        turnId: 'turn',
        itemId: 'tool',
        reason: 'Review action'
      })
      if (turn === 0)
        expect(approval.request.input).toMatchObject(
          kind === 'command'
            ? { command: 'echo fixture', cwd }
            : { changes: [{ path: path.join(cwd, 'example.txt'), kind: { type: 'add' }, diff: 'review this content' }] }
        )
      else {
        expect(approval.request.input).not.toHaveProperty('command')
        expect(approval.request.input).not.toHaveProperty('changes')
      }
      toolApprovalRegistry.dispatch(approval.request.approvalId, {
        approved: true,
        updatedInput: { localPermissionOption: 'accept' }
      })
      await vi.waitFor(() => expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(1))
      events.length = 0
    }
    expect((await readWire()).filter((message) => message.id === 'approval')).toEqual([
      { id: 'approval', result: { decision: 'accept' } },
      { id: 'approval', result: { decision: 'accept' } }
    ])
  })

  it('preserves a native Codex interrupted turn as cancellation', async () => {
    const { connection, events } = create('codex', 'interrupted')
    await connection.start(cwd)
    await connection.send(input)
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'turn-complete', status: 'paused' }))
    expect(events.filter((event) => event.type === 'turn-complete')).toEqual([
      { type: 'turn-complete', status: 'paused' }
    ])
  })

  it.each(['allow', 'deny'])('returns the original Codex network %s decision with readable labels', async (action) => {
    const { connection, events } = create('codex', `codex-network-${action}`)
    await connection.start(cwd)
    await connection.send(input)
    const approval = await waitForApproval(events)
    const decision = { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'example.com', action } } }
    const optionId = JSON.stringify(decision)
    expect(
      readCherryCallMeta({ callProviderMetadata: approval.request.providerMetadata })?.approval?.options
    ).toContainEqual(
      expect.objectContaining({
        optionId,
        name: `${action === 'allow' ? 'Always allow' : 'Always deny'} host: example.com`,
        decision: action === 'allow' ? 'acceptAlways' : 'decline',
        label: action === 'allow' ? 'allow_always_host' : 'deny_always_host',
        labelTarget: 'example.com'
      })
    )
    toolApprovalRegistry.dispatch(approval.request.approvalId, {
      approved: action === 'allow',
      updatedInput: { localPermissionOption: optionId }
    })
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'turn-complete' })))
    expect(await readWire()).toContainEqual({ id: 'approval', result: { decision } })
  })

  it('formats Codex execpolicy amendment decisions cleanly while preserving the original decision', async () => {
    const { connection, events } = create('codex', 'codex-execpolicy')
    await connection.start(cwd)
    await connection.send(input)
    const approval = await waitForApproval(events)
    const decision = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } }
    const optionId = JSON.stringify(decision)
    expect(
      readCherryCallMeta({ callProviderMetadata: approval.request.providerMetadata })?.approval?.options
    ).toContainEqual(
      expect.objectContaining({
        optionId,
        name: 'Always allow: git status',
        decision: 'acceptAlways',
        label: 'allow_always_target',
        labelTarget: 'git status'
      })
    )
    toolApprovalRegistry.dispatch(approval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: optionId }
    })
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'turn-complete' })))
    expect(await readWire()).toContainEqual({ id: 'approval', result: { decision } })
  })

  it.each(['acp', 'codex'] as const)('%s denies outstanding approvals on close', async (protocol) => {
    const { connection, events, drained } = create(
      protocol,
      protocol === 'acp' ? 'slow-permission-close' : 'permission'
    )
    await connection.start(cwd)
    const sending = connection.send(input)
    await vi.waitFor(() => expect(events.some((event) => event.type === 'tool-approval-request')).toBe(true))
    await connection.close()
    await sending
    await drained
    expect(toolApprovalRegistry.hasSession('session')).toBe(false)
    const wire = await readWire()
    const cancellation = wire.findIndex(({ id }) => id === 'approval')
    expect(wire.filter(({ id }) => id === 'approval')).toEqual([
      expect.objectContaining({
        result: protocol === 'acp' ? { outcome: { outcome: 'cancelled' } } : { decision: 'cancel' }
      })
    ])
    const interrupt = wire.findIndex(({ method }) => method === 'turn/interrupt')
    if (interrupt !== -1) expect(cancellation).toBeLessThan(interrupt)
  })

  it.each(['acp', 'codex'] as const)('%s preserves partial text when the process crashes', async (protocol) => {
    const { connection, events, text } = create(protocol, 'crash')
    await connection.start(cwd)
    await connection.send(input)
    await vi.waitFor(() => expect(events.some((event) => event.type === 'error')).toBe(true))
    expect(text()).toBe('turn 1: ')
    expect(events.filter((event) => event.type === 'error')).toHaveLength(1)
    expect(events.some((event) => event.type === 'turn-complete')).toBe(false)
  })

  it('reports a process startup failure instead of a generic closed connection', async () => {
    const { connection } = create('acp')
    await expect(connection.start(path.join(cwd, 'missing'))).rejects.toThrow(/ENOENT/)
  })

  it('retains redacted stderr when an ACP process exits during initialization', async () => {
    const { connection } = create('acp', 'startup-error')
    const started = connection.start(cwd)
    await expect(started).rejects.toThrow('Missing native backend')
    await expect(started).rejects.not.toThrow('fixture-secret')
  })

  it('rejects a saved model that disappeared from the catalog before sending a change request', async () => {
    const { connection } = create('acp', 'both-models', 'retired-model')
    await expect(connection.start(cwd)).rejects.toThrow('This model is no longer available')
    expect(
      (await readWire()).some(
        (message) => message.method === 'session/set_model' || message.method === 'session/set_config_option'
      )
    ).toBe(false)
  })

  it('preserves and redacts nested ACP failure details instead of reporting only Internal error', async () => {
    const { connection, events } = create('acp', 'error-details')
    await connection.start(cwd)
    await connection.send(input)
    const failure = events.find((event) => event.type === 'error')
    expect(failure?.type === 'error' && String(failure.error)).toContain('No model selected')
    expect(failure?.type === 'error' && String(failure.error)).not.toContain('private-fixture-secret')
    expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(0)
  })

  it.each([
    ['terminal-command', 'command result', 0],
    ['terminal-path', 'prefix你好🌸', 0],
    ['terminal-literal', 'literal ; echo injected', 0],
    ['terminal-missing', 'missing-fixture-executable', 1]
  ])('executes %s with the approved command semantics and useful diagnostics', async (scenario, expected, exitCode) => {
    const { connection, events, text } = create('acp', scenario)
    if (scenario === 'terminal-path')
      await symlink(process.execPath, path.join(cwd, `node with spaces${path.extname(process.execPath)}`))
    await connection.start(cwd)
    const sending = connection.send(input)
    const approval = await waitForApproval(events)
    toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: true })
    await sending
    expect(JSON.parse(text())).toMatchObject({ output: expect.stringContaining(expected), exitStatus: { exitCode } })
  })

  it('runs an ACP terminal with a relative cwd inside the session workspace', async () => {
    const sub = path.join(cwd, 'sub')
    await mkdir(sub)
    const { connection, events, text } = create('acp', 'terminal-relative-cwd')
    await connection.start(cwd)
    const sending = connection.send(input)
    const approval = await waitForApproval(events)
    expect(approval.request.input.cwd).toBe(sub)
    toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: true })
    await sending
    expect(JSON.parse(text())).toMatchObject({ output: await realpath(sub), exitStatus: { exitCode: 0 } })
  })

  it('performs declared file and terminal callbacks only after write/execution approval', async () => {
    const { connection, events, text } = create('acp', 'callbacks')
    await connection.start(cwd)
    const sending = connection.send(input)
    for (let index = 0; index < 2; index++) {
      await vi.waitFor(() =>
        expect(events.filter((event) => event.type === 'tool-approval-request')).toHaveLength(index + 1)
      )
      const approval = events.filter((event) => event.type === 'tool-approval-request')[index]
      if (approval.type !== 'tool-approval-request') throw new Error('Missing approval')
      if (index === 0) await expect(readFile(path.join(cwd, 'callback.txt'), 'utf8')).rejects.toThrow()
      else {
        expect(text()).not.toContain('terminal-result')
        expect(approval.request.input.env).toEqual([{ name: 'APPROVAL_ENV', value: 'terminal-result' }])
      }
      toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: true })
    }
    await sending
    expect(await readFile(path.join(cwd, 'callback.txt'), 'utf8')).toBe('line1\nline2\nline3')
    expect(text()).toBe('turn 1: line2terminal-result')
    await vi.waitFor(() =>
      expect(
        observedParts(events).filter((chunk) => chunk.type === 'dynamic-tool' && chunk.state === 'output-available')
      ).toHaveLength(3)
    )
    const terminalParts = observedParts(events).flatMap((chunk) =>
      chunk.type === 'dynamic-tool' && chunk.state === 'output-available' && chunk.toolCallId === 'terminal-tool'
        ? [chunk]
        : []
    )
    expect(terminalParts.at(-1)).toMatchObject({
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'shell',
            status: 'completed',
            terminal: { output: expect.stringContaining('terminal-result'), truncated: false, exitCode: 0 }
          }
        }
      }
    })
  })

  it.each([
    ['terminal-split', '你好🌸界', false, 1024],
    ['terminal-limit:6', '🌸!', true, 6],
    ['terminal-limit:2', '!', true, 2],
    ['terminal-limit:0', '', true, 0]
  ])('retains complete UTF-8 characters in terminal output (%s)', async (scenario, expected, truncated, limit) => {
    const { connection, events, text } = create('acp', scenario)
    await connection.start(cwd)
    const sending = connection.send(input)
    const approval = await waitForApproval(events)
    toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: true })
    await sending
    expect(JSON.parse(text())).toEqual({ output: expected, truncated, exitStatus: { exitCode: 0 } })
    expect(Buffer.byteLength(JSON.parse(text()).output)).toBeLessThanOrEqual(limit)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The terminal fixture exits through a POSIX signal.
  it.skipIf(process.platform === 'win32')('reports signal termination in terminal output', async () => {
    const { connection, events, text } = create('acp', 'terminal-signal')
    await connection.start(cwd)
    const sending = connection.send(input)
    const approval = await waitForApproval(events)
    toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: true })
    await sending
    expect(JSON.parse(text())).toEqual({ output: '', truncated: false, exitStatus: { signal: 'SIGTERM' } })
  })

  it('keeps a completed terminal queryable until release after its prompt ends', async () => {
    const { connection, events } = create('acp', 'terminal-idle')
    await connection.start(cwd)
    const sending = connection.send(input)
    const approval = await waitForApproval(events)
    toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: true })
    await sending
    await vi.waitFor(async () => {
      const wire = await readWire()
      expect(wire.some((response) => response.result?.output === 'prefix你好🌸')).toBe(true)
      expect(wire.some((response) => response.error?.data?.details === 'Unknown session terminal')).toBe(true)
    })
  })

  it('rejects foreign-session file and terminal callbacks before accessing resources or requesting approval', async () => {
    await writeFile(path.join(cwd, 'marker.txt'), 'private marker')
    const { connection, events, text } = create('acp', 'callback-boundaries')
    await connection.start(cwd)
    let finished = false
    const sending = connection.send(input).finally(() => {
      finished = true
    })
    const approval = await waitForApproval(events)
    toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: true })
    await vi.waitFor(() =>
      expect(finished || events.filter((event) => event.type === 'tool-approval-request').length > 1).toBe(true)
    )
    for (const event of events.filter((event) => event.type === 'tool-approval-request').slice(1))
      toolApprovalRegistry.dispatch(event.request.approvalId, { approved: false })
    await sending
    expect(JSON.parse(text())).toEqual(Array.from({ length: 7 }, () => expect.objectContaining({ code: -32602 })))
    expect(events.filter((event) => event.type === 'tool-approval-request')).toHaveLength(1)
    await expect(readFile(path.join(cwd, 'foreign.txt'))).rejects.toThrow()
  })

  it.each([
    ['resume-only', undefined, 'session/resume'],
    ['resume-both', undefined, 'session/resume'],
    ['resume-null', undefined, 'session/load'],
    ['resume-both', 'openclaw', 'session/load']
  ])('restores ACP state using negotiated capabilities: %s, preset=%s', async (scenario, presetId, method) => {
    const { connection, events, text } = create('acp', scenario, undefined, presetId)
    await connection.start(cwd, 'native-session')
    expect(connection.localSessionInfo).toMatchObject({
      resume: true,
      activeModel: { id: 'updated-model' },
      mode: { id: 'agent-mode', currentValue: 'ask' },
      thoughtLevel: { id: 'reasoning-budget', currentValue: 'balanced' }
    })
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        type: 'supported-commands',
        commands: [{ name: 'review', description: 'Review code', argumentHint: '' }]
      })
    )
    await connection.send(input)
    expect(text()).toBe('turn 1: hello')
    const requests = await readWire()
    const restore = requests.filter(({ method }) => ['session/load', 'session/resume', 'session/new'].includes(method))
    expect(restore).toEqual([
      expect.objectContaining({
        method,
        params: { sessionId: 'native-session', cwd, mcpServers: [] }
      })
    ])
  })

  it('retains a failed restore instead of loading or creating a replacement conversation', async () => {
    const { connection } = create('acp', 'resume-error')
    await expect(connection.start(cwd, 'native-session')).rejects.toThrow('Native session was not found')
    const wire = await readFile(path.join(cwd, 'wire.jsonl'), 'utf8')
    expect(wire).toContain('session/resume')
    expect(wire).not.toMatch(/session\/(new|load|prompt)/)
  })

  it.each(['close-ok', 'close-error', 'close-hang', 'close-null', 'normal'])(
    'releases the owned process after capability-gated close, including errors and timeout: %s',
    async (scenario) => {
      const { connection } = create('acp', scenario)
      await connection.start(cwd)
      const pid = Number(await readFile(path.join(cwd, 'wire.jsonl.pid'), 'utf8'))
      await Promise.all([connection.close(), connection.close()])
      expect(() => process.kill(pid, 0)).toThrow()
      const requests = await readWire()
      expect(requests.filter(({ method }) => method === 'session/close')).toEqual(
        scenario === 'normal' || scenario === 'close-null'
          ? []
          : [expect.objectContaining({ params: { sessionId: 'native-session' } })]
      )
    }
  )

  it('settles an active turn before protocol close and releases the process only once', async () => {
    const { connection, events, drained } = create('acp', 'close-active')
    await connection.start(cwd)
    const sending = connection.send(input)
    await vi.waitFor(() =>
      expect(observedParts(events).some((chunk) => chunk.type === 'append' && chunk.kind === 'text')).toBe(true)
    )
    await connection.close()
    await sending
    await drained
    const requests = await readWire()
    expect(
      requests.filter(({ method }) => ['session/cancel', 'session/close'].includes(method)).map(({ method }) => method)
    ).toEqual(['session/cancel', 'session/close'])
    expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(1)
  })

  it('preserves grouped custom choices and boolean settings, and rejects removed or invalid options', async () => {
    const { connection } = create('acp', 'config-extra')
    await connection.start(cwd)
    const acp = connection as AcpConnection
    expect(acp.localSessionInfo.configOptions?.[0]).toMatchObject({
      name: 'Answer detail',
      description: 'Response length',
      options: [
        {
          group: 'detail',
          name: 'Detail levels',
          options: [
            { value: 'brief', name: 'Brief' },
            { value: 'verbose', name: 'Detailed', description: 'Include explanation' }
          ]
        }
      ]
    })
    await expect(acp.setConfigOption('verbosity', 'missing')).rejects.toThrow('no longer available')
    await expect(acp.setConfigOption('notifications', 'true')).rejects.toThrow('no longer available')
    await acp.setConfigOption('verbosity', 'verbose')
    await acp.setConfigOption('notifications', true)
    expect(acp.localSessionInfo.configOptions?.map((option) => option.currentValue)).toEqual(['verbose', true])
    await acp.send(input)
    expect(acp.localSessionInfo.configOptions).toEqual([])
    await expect(acp.setConfigOption('verbosity', 'brief')).rejects.toThrow('no longer available')
    const wire = await readWire()
    expect(wire.filter(({ method }) => method === 'session/set_config_option').map(({ params }) => params)).toEqual([
      { sessionId: 'native-session', configId: 'verbosity', value: 'verbose' },
      { sessionId: 'native-session', configId: 'notifications', type: 'boolean', value: true }
    ])
  })

  it('switches Copilot native approval separately from workflow and keeps the linked Plan command', async () => {
    const fixture = create('acp', 'copilot-native-permissions', undefined, 'copilot')
    const connection = fixture.connection as AcpConnection
    await connection.start(cwd)

    await connection.setMode(ACP_HOST_PERMISSION_MODE_ID, 'bypassPermissions')
    expect(connection.localSessionInfo.hostPermission).toBeUndefined()
    expect(connection.localSessionInfo.mode).toMatchObject({ id: 'allow_all', currentValue: 'off' })
    await connection.setMode('allow_all', 'on')
    expect(connection.localSessionInfo.mode?.currentValue).toBe('on')
    expect(connection.localSessionInfo.configOptions?.find(({ id }) => id === 'mode')?.currentValue).toBe(
      'https://agentclientprotocol.com/protocol/session-modes#agent'
    )
    await connection.setMode('allow_all', ACP_NATIVE_PLAN_VALUE)
    expect(connection.localSessionInfo.mode?.currentValue).toBe(ACP_NATIVE_PLAN_VALUE)
    expect(connection.localSessionInfo.configOptions?.find(({ id }) => id === 'mode')?.currentValue).toBe(
      'https://agentclientprotocol.com/protocol/session-modes#plan'
    )
    await connection.setMode('allow_all', 'off')
    expect(connection.localSessionInfo.mode?.currentValue).toBe('off')
    expect(connection.localSessionInfo.configOptions?.find(({ id }) => id === 'mode')?.currentValue).toBe(
      'https://agentclientprotocol.com/protocol/session-modes#agent'
    )
  })

  it('keeps MiniMax legacy Plan while refusing the persistent approval setter', async () => {
    const fixture = create('acp', 'minimax-native-permissions', undefined, 'minimax')
    const connection = fixture.connection as AcpConnection
    await connection.start(cwd)
    expect(connection.localSessionInfo.hostPermission?.id).toBe(ACP_HOST_PERMISSION_MODE_ID)
    expect(connection.localSessionInfo.configOptions?.some(({ id }) => id === 'permissionMode')).toBe(false)
    await expect(connection.setMode('permissionMode', 'bypassPermissions')).rejects.toThrow('no longer available')
    await expect(connection.setConfigOption('permissionMode', 'bypassPermissions')).rejects.toThrow(
      'no longer available'
    )
    await connection.setMode('legacy-mode', 'plan')
    expect(connection.localSessionInfo.hostPermission?.currentValue).toBe('plan')
    await connection.setMode('legacy-mode', 'default')
    expect(connection.localSessionInfo.hostPermission?.currentValue).toBe('default')
  })

  it('keeps Maki native Plan available when its config options only list models', async () => {
    const fixture = create('acp', 'maki-native-permissions', undefined, 'maki')
    const connection = fixture.connection as AcpConnection
    await connection.start(cwd)
    expect(connection.localSessionInfo.hostPermission?.options.map(({ value }) => value)).toContain('plan')
    await connection.setMode('legacy-mode', 'plan')
    expect(connection.localSessionInfo.hostPermission?.currentValue).toBe('plan')
    await connection.setMode('legacy-mode', 'build')
    expect(connection.localSessionInfo.hostPermission?.currentValue).toBe('default')
    expect(
      (await readWire()).filter(({ method }) => method === 'session/set_mode').map(({ params }) => params.modeId)
    ).toEqual(['plan', 'build'])
  })

  it.each([
    ['antigravity-acp', 'antigravity-native-permissions', 'accept-edits', 'acceptEdits'],
    ['kimi', 'kimi-native-permissions', 'auto', 'auto'],
    ['qwen', 'qwen-native-permissions', 'auto-edit', 'acceptEdits'],
    ['devin', 'devin-native-permissions', 'smart', 'auto'],
    ['muse-code', 'muse-native-permissions', 'denyUnmatched', 'default']
  ])('applies %s approval through its native session control', async (preset, scenario, value, expected) => {
    const fixture = create('acp', scenario, undefined, preset)
    const connection = fixture.connection as AcpConnection
    await connection.start(cwd)
    expect(connection.localSessionInfo.hostPermission).toBeUndefined()
    await connection.setMode('mode', value)
    expect(connection.localSessionInfo.mode?.currentValue).toBe(value)
    expect(connection.effectivePermissionMode).toBe(expected)
  })

  it('keeps Kilo workflows separate from approvals and can still enter native Plan', async () => {
    const fixture = create('acp', 'kilo-native-permissions', undefined, 'kilo')
    const connection = fixture.connection as AcpConnection
    await connection.start(cwd)
    const host = connection.localSessionInfo.hostPermission
    expect(host?.id).toBe(ACP_HOST_PERMISSION_MODE_ID)
    expect(host?.options.map(({ value }) => value)).toEqual(['default', 'acceptEdits', 'bypassPermissions', 'plan'])
    await connection.setConfigOption('mode', 'ask')
    expect(connection.localSessionInfo.mode?.currentValue).toBe('ask')
    await connection.setMode('mode', 'plan')
    expect(connection.localSessionInfo.hostPermission?.currentValue).toBe('plan')
  })

  it('changes Amp execution environment independently from approvals even when both are ACP modes', async () => {
    const { connection } = create('acp', 'amp-native-permissions', undefined, 'amp-acp')
    await connection.start(cwd)
    await (connection as AcpConnection).setConfigOption('execution-environment', 'orb')
    expect(connection.localSessionInfo.mode).toMatchObject({ id: 'permission', currentValue: 'default' })
    expect(connection.localSessionInfo.configOptions).toEqual([
      expect.objectContaining({ id: 'execution-environment', currentValue: 'orb' })
    ])
  })

  it('changes Kiro Autopilot separately from work modes and excludes account options', async () => {
    const { connection } = create('acp', 'kiro-native-permissions', undefined, 'kiro')
    await connection.start(cwd)
    const acp = connection as AcpConnection
    expect(acp.localSessionInfo.mode?.options).toContainEqual(
      expect.objectContaining({ name: 'Autopilot', permissionMode: 'auto' })
    )
    expect(acp.localSessionInfo.hostPermission).toBeUndefined()
    await acp.setMode('autopilot', 'off')
    expect(acp.localSessionInfo.configOptions?.map(({ id }) => id)).toEqual(['mode', 'memoryReflection'])
    await acp.setConfigOption('memoryReflection', 'on')
    expect(acp.localSessionInfo.configOptions?.find(({ id }) => id === 'memoryReflection')?.currentValue).toBe('on')
    expect(acp.localSessionInfo.mode).toMatchObject({ id: 'autopilot', currentValue: 'off' })
    await acp.setMode('autopilot', ACP_NATIVE_PLAN_VALUE)
    expect(acp.localSessionInfo.mode?.currentValue).toBe(ACP_NATIVE_PLAN_VALUE)
  })

  it('switches the native Cline boolean without making Plan an approval setting', async () => {
    const fixture = create('acp', 'cline-native-permissions', undefined, 'cline')
    const connection = fixture.connection as AcpConnection
    await connection.start(cwd)
    expect(connection.localSessionInfo.hostPermission).toBeUndefined()
    await connection.setMode('auto_approve', 'true')
    expect(connection.localSessionInfo.mode?.currentValue).toBe('true')
    await connection.setMode('auto_approve', ACP_NATIVE_PLAN_VALUE)
    expect(connection.localSessionInfo.configOptions?.find(({ id }) => id === 'mode')?.currentValue).toBe('plan')
    await connection.setMode('auto_approve', 'false')
    expect(connection.localSessionInfo.mode?.currentValue).toBe('false')
  })

  it('links Junie native approval to its workflow even when the workflow has no category', async () => {
    const { connection } = create('acp', 'junie-native-permissions', undefined, 'junie')
    await connection.start(cwd)
    expect(connection.localSessionInfo.mode).toMatchObject({ id: 'brave_mode', currentValue: 'brave-auto' })
    await connection.setMode('brave_mode', 'on')
    expect(connection.localSessionInfo.mode?.currentValue).toBe('on')
    await connection.setMode('brave_mode', ACP_NATIVE_PLAN_VALUE)
    expect(connection.localSessionInfo.mode?.currentValue).toBe(ACP_NATIVE_PLAN_VALUE)
    await connection.setMode('brave_mode', 'off')
    expect(connection.localSessionInfo.mode?.currentValue).toBe('off')
    expect(connection.localSessionInfo.configOptions?.find(({ id }) => id === 'mode')?.currentValue).toBe('default')
  })

  it('keeps additional model, mode and reasoning selectors editable without changing primary selections', async () => {
    const { connection } = create('acp', 'config-multiple')
    await connection.start(cwd)
    const acp = connection as AcpConnection
    await acp.setConfigOption('secondary-mode', 'plan')
    await acp.setConfigOption('secondary-thought', 'deep')
    await acp.setConfigOption('secondary-model', 'other-model')
    expect(acp.localSessionInfo.configOptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'secondary-mode', currentValue: 'plan' }),
        expect.objectContaining({ id: 'secondary-thought', currentValue: 'deep' }),
        expect.objectContaining({ id: 'secondary-model', currentValue: 'other-model' })
      ])
    )
    expect(acp.localSessionInfo).toMatchObject({
      mode: { id: 'agent-mode', currentValue: 'ask' },
      thoughtLevel: { id: 'reasoning-budget', currentValue: 'balanced' },
      activeModel: { id: 'fixture-model' }
    })
  })

  it('preserves config categories and priority, ignores unknown types, and replaces dependent options completely', async () => {
    const { connection } = create('acp', 'config-semantics')
    await connection.start(cwd)
    expect(connection.localSessionInfo.configOptions).toMatchObject([
      { id: 'verbosity', category: '_verbosity' },
      { id: 'context-size', category: 'model_config' },
      { id: 'agent-mode', category: 'mode' },
      { id: 'notifications', category: undefined }
    ])
    expect((await readWire()).find(({ method }) => method === 'initialize').params.clientInfo.version).toBe(
      app.getVersion()
    )
    await (connection as AcpConnection).setConfigOption('context-size', 'large')
    expect(connection.localSessionInfo.configOptions?.map(({ id }) => id)).toEqual(['notifications', 'agent-mode'])
    expect(connection.localSessionInfo.thoughtLevel).toBeUndefined()
    expect(connection.localSessionInfo.models).toEqual([])
    expect(connection.localSessionInfo.activeModel).toBeUndefined()
    await expect((connection as AcpConnection).setConfigOption('context-size', 'small')).rejects.toThrow(
      'no longer available'
    )
  })

  it('rejects oversized and lossy fs/read_text_file reads while preserving valid UTF-8', async () => {
    const big = path.join(cwd, 'big.txt')
    await writeFile(big, 'line1\nline2\n')
    await truncate(big, 5 * MB + 1)
    const hugeFile = path.join(cwd, 'huge.txt')
    await writeFile(hugeFile, '')
    await truncate(hugeFile, 50 * MB + 1)
    await writeFile(path.join(cwd, 'gbk.txt'), Buffer.from('c4e3bac3', 'hex'))
    await writeFile(path.join(cwd, 'utf8.txt'), '\uFEFF你好\uFFFD')
    const { connection, text } = create('acp', 'fs-read-limits')
    await connection.start(cwd)
    await connection.send(input)

    const [whole, paged, huge, gbk, gbkPage, utf8] = JSON.parse(text())
    expect(whole).toMatchObject({ code: -32602 })
    expect(JSON.stringify(whole)).toContain('pass line and limit')
    expect(paged).toEqual({ content: 'line2' })
    expect(huge).toMatchObject({ code: -32602 })
    expect(gbk).toMatchObject({ code: -32602 })
    expect(JSON.stringify(gbk)).toContain('UTF-8')
    expect(gbkPage).toEqual(gbk)
    expect(utf8).toEqual({ content: '\uFEFF你好\uFFFD' })
  })

  it('preserves speed and model_config categories without misclassifying them as mode or reasoning', async () => {
    const { connection } = create('acp', 'config-speed')
    await connection.start(cwd)
    const acp = connection as AcpConnection
    expect(acp.localSessionInfo.mode).toMatchObject({ id: 'agent-mode', currentValue: 'ask' })
    expect(acp.localSessionInfo.thoughtLevel).toMatchObject({ id: 'reasoning-budget', currentValue: 'balanced' })
    expect(acp.localSessionInfo.configOptions).toMatchObject([
      { id: 'speed', category: 'speed', type: 'select', currentValue: 'standard' },
      { id: 'fast-toggle', category: 'speed', type: 'boolean', currentValue: false },
      { id: 'context-size', category: 'model_config', type: 'select', currentValue: 'small' },
      { id: 'agent-mode', category: 'mode', role: 'mode', type: 'select', currentValue: 'ask' }
    ])
    for (const option of acp.localSessionInfo.configOptions ?? []) {
      if (option.category === 'speed' || option.category === 'model_config') {
        expect(option.role).toBeUndefined()
      }
    }
    await acp.setConfigOption('speed', 'fast')
    await acp.setConfigOption('fast-toggle', true)
    await acp.setConfigOption('context-size', 'large')
    expect(acp.localSessionInfo.configOptions).toMatchObject([
      { id: 'speed', category: 'speed', currentValue: 'fast' },
      { id: 'fast-toggle', category: 'speed', currentValue: true },
      { id: 'context-size', category: 'model_config', currentValue: 'large' },
      { id: 'agent-mode', category: 'mode', role: 'mode', currentValue: 'ask' }
    ])
  })

  it('forwards advertised systemPrompt and additionalDirectories on create and restore, and rejects unadvertised capabilities', async () => {
    const extraDir = path.join(cwd, 'extra-workspace')
    let runIndex = 0
    const run = async (
      scenario: string,
      opts: {
        systemPrompt?: string | { mode: 'append' | 'override'; text: string }
        additionalDirectories?: string[]
        resumeToken?: string
      }
    ) => {
      const logFile = `wire-${++runIndex}.jsonl`
      const base = fixtureConfig('acp', scenario)
      const { config, target } = localLaunch({
        ...base,
        env: { FIXTURE_LOG: path.join(cwd, logFile) }
      })
      const connection = await connectAcp(
        {
          sessionId: 'session',
          agentId: 'agent',
          modelId: 'runtime:agent',
          localTarget: target,
          ...opts
        },
        config,
        cwd
      )
      connections.push(connection)
      const wire = await readWire(logFile)
      return wire.find((message) => message.method === (opts.resumeToken ? 'session/resume' : 'session/new'))
    }

    await expect(run('session-caps-none', { systemPrompt: 'Append instructions' })).rejects.toThrow(
      'Agent does not support system prompt'
    )
    await expect(run('session-caps-none', { additionalDirectories: [extraDir] })).rejects.toThrow(
      'Agent does not support additional directories'
    )
    await expect(
      run('session-caps-append', {
        systemPrompt: { mode: 'override', text: 'Replace' },
        additionalDirectories: [extraDir]
      })
    ).rejects.toThrow('Agent does not support override system prompt mode')

    const appendCreate = await run('session-caps-append', {
      systemPrompt: 'Append instructions',
      additionalDirectories: [extraDir]
    })
    expect(appendCreate.params.systemPrompt).toEqual({
      mode: 'append',
      content: [{ type: 'text', text: 'Append instructions' }]
    })
    expect(appendCreate.params.additionalDirectories).toEqual([extraDir])

    const overrideRestore = await run('session-caps-override', {
      systemPrompt: { mode: 'override', text: 'Replace' },
      additionalDirectories: [extraDir],
      resumeToken: 'native-session'
    })
    expect(overrideRestore.params.systemPrompt).toEqual({
      mode: 'override',
      content: [{ type: 'text', text: 'Replace' }]
    })
    expect(overrideRestore.params.additionalDirectories).toEqual([extraDir])

    const optionalLog = 'wire-optional-fallback.jsonl'
    const optionalBase = fixtureConfig('acp', 'session-caps-none')
    const { config: optionalConfig, target: optionalTarget } = localLaunch({
      ...optionalBase,
      env: { FIXTURE_LOG: path.join(cwd, optionalLog) }
    })
    const optionalConn = await connectAcp(
      {
        sessionId: 'session-optional',
        agentId: 'agent',
        modelId: 'runtime:agent',
        localTarget: optionalTarget,
        optionalSystemPrompt: 'Subagent roster instructions'
      },
      optionalConfig,
      cwd
    )
    connections.push(optionalConn)
    await optionalConn.send(input)
    const optionalWire = await readWire(optionalLog)
    const optionalCreate = optionalWire.find((message) => message.method === 'session/new')
    expect(optionalCreate.params.systemPrompt).toBeUndefined()
    const optionalPrompt = optionalWire.find((message) => message.method === 'session/prompt')
    expect(optionalPrompt.params.prompt[0]).toEqual({ type: 'text', text: 'Subagent roster instructions\n\n' })

    const resumeSubagentLog = 'wire-resume-subagent-fallback.jsonl'
    const resumeSubagentBase = fixtureConfig('acp', 'session-caps-none')
    const { config: resumeSubagentConfig, target: resumeSubagentTarget } = localLaunch({
      ...resumeSubagentBase,
      env: { FIXTURE_LOG: path.join(cwd, resumeSubagentLog) }
    })
    const subagentLeaseSpy = vi.spyOn(subagentBridge, 'acquireLocalAgentSubagentLease').mockResolvedValueOnce({
      url: 'http://127.0.0.1:19999/mcp',
      token: 'resume-subagent-token',
      headers: { Authorization: 'Bearer resume-subagent-token' },
      dispose: async () => {}
    })
    const resumeSubagentConn = await connectAcp(
      {
        sessionId: 'session-resume-subagent',
        agentId: 'agent',
        modelId: 'runtime:agent',
        localTarget: resumeSubagentTarget,
        resumeToken: 'native-session',
        optionalSystemPrompt: 'Static agent instructions',
        optionalSubagentPrompt: 'Subagent roster instructions'
      },
      resumeSubagentConfig,
      cwd
    )
    subagentLeaseSpy.mockRestore()
    connections.push(resumeSubagentConn)
    await resumeSubagentConn.send(input)
    await resumeSubagentConn.send(input)
    const resumeSubagentWire = await readWire(resumeSubagentLog)
    const resumePrompts = resumeSubagentWire.filter((message) => message.method === 'session/prompt')
    expect(resumePrompts).toHaveLength(2)
    expect(resumePrompts[0].params.prompt[0].type).toBe('text')
    expect(resumePrompts[0].params.prompt[0].text).toContain('<system-reminder>')
    expect(resumePrompts[0].params.prompt[0].text).toContain('Subagent roster instructions')
    expect(resumePrompts[0].params.prompt[0].text).not.toContain('Static agent instructions')
    expect(resumePrompts[1].params.prompt[0].text).not.toContain('<system-reminder>')

    const resumeStaticLog = 'wire-resume-static-only.jsonl'
    const resumeStaticBase = fixtureConfig('acp', 'session-caps-none')
    const { config: resumeStaticConfig, target: resumeStaticTarget } = localLaunch({
      ...resumeStaticBase,
      env: { FIXTURE_LOG: path.join(cwd, resumeStaticLog) }
    })
    const resumeStaticConn = await connectAcp(
      {
        sessionId: 'session-resume-static-only',
        agentId: 'agent',
        modelId: 'runtime:agent',
        localTarget: resumeStaticTarget,
        resumeToken: 'native-session',
        optionalSystemPrompt: 'Static agent instructions'
      },
      resumeStaticConfig,
      cwd
    )
    connections.push(resumeStaticConn)
    await resumeStaticConn.send(input)
    const resumeStaticWire = await readWire(resumeStaticLog)
    const resumeStaticPrompt = resumeStaticWire.find((message) => message.method === 'session/prompt')
    expect(
      resumeStaticPrompt.params.prompt.every(
        (part: { text?: string }) => !part.text?.includes('Static agent instructions')
      )
    ).toBe(true)
  })

  it.each(['permission', 'form', 'write', 'terminal', 'wait'])(
    'settles a cancelled %s request without lingering approval or unapproved side effects',
    async (kind) => {
      const { connection, events, text } = create('acp', `request-cancel:${kind}`)
      await connection.start(cwd)
      const sending = connection.send(input)
      const approval = await waitForApproval(events)
      if (kind === 'wait') toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: true })
      await sending
      await vi.waitFor(() => expect(events.some((event) => event.type === 'turn-complete')).toBe(true))
      expect(toolApprovalRegistry.hasSession('session')).toBe(false)
      expect(toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: true })).toBeUndefined()
      const response = JSON.parse(text())
      if (kind === 'permission') expect(response).toEqual({ outcome: { outcome: 'cancelled' } })
      else if (kind === 'form') expect(response).toEqual({ action: 'cancel' })
      else expect(response.code).toBe(-32800)
      await expect(readFile(path.join(cwd, 'cancelled.txt'))).rejects.toThrow()
      expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(1)
    }
  )

  it.each(['completed', 'failed', 'cancel', 'crash', 'unfinished'])(
    'settles compaction on %s and preserves verified completion only',
    async (outcome) => {
      const { connection, events, closeAndDrain } = create('acp', `compaction-${outcome}`)
      await connection.start(cwd)
      const sending = connection.send(input)
      await vi.waitFor(() => expect(events.some((event) => event.type === 'compaction-start')).toBe(true))
      if (outcome === 'cancel') await connection.close()
      await sending
      await closeAndDrain()
      expect(events.filter((event) => event.type.startsWith('compaction-'))).toEqual([
        { type: 'compaction-start' },
        outcome === 'failed'
          ? { type: 'compaction-error', error: 'Summary failed' }
          : outcome === 'completed'
            ? { type: 'compaction-complete', anchor: { status: 'done', phase: 'agent-session' } }
            : { type: 'compaction-complete' }
      ])
    }
  )

  it('surfaces accumulated compaction_summary_chunk on compaction-complete anchor', async () => {
    const { connection, events, closeAndDrain } = create('acp', 'compaction-summary')
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()
    expect(events.filter((event) => event.type.startsWith('compaction-'))).toEqual([
      { type: 'compaction-start' },
      {
        type: 'compaction-complete',
        anchor: { status: 'done', phase: 'agent-session', summary: 'First chunk. Second chunk.' }
      }
    ])
  })

  it('keeps overlapping compactions busy across duplicate, old and unrelated-session events', async () => {
    const { connection, events, drained, text } = create('acp', 'compaction-overlap')
    await connection.start(cwd, 'native-session')
    expect(events.filter((event) => event.type.startsWith('compaction-'))).toEqual([])
    const sending = connection.send(input)
    await vi.waitFor(() => expect(text()).toBe('Still compacting'))
    expect(events.filter((event) => event.type.startsWith('compaction-'))).toEqual([{ type: 'compaction-start' }])
    await connection.close()
    await sending
    await drained
    expect(events.filter((event) => event.type.startsWith('compaction-'))).toEqual([
      { type: 'compaction-start' },
      { type: 'compaction-complete', anchor: { status: 'done', phase: 'agent-session' } }
    ])
  })

  it('reports a standard completion without progress and ignores replayed compaction IDs', async () => {
    const { connection, events, closeAndDrain } = create('acp', 'compaction-completed-only')
    await connection.start(cwd)
    await connection.send(input)
    await connection.send({ ...input, message: { ...input.message, id: 'follow-up' } })
    await closeAndDrain()
    expect(events.filter((event) => event.type.startsWith('compaction-'))).toEqual([
      { type: 'compaction-complete', anchor: { status: 'done', phase: 'agent-session' } }
    ])
  })

  it('keeps the previous custom setting when the agent rejects a change', async () => {
    const { connection } = create('acp', 'config-error')
    await connection.start(cwd)
    await expect((connection as AcpConnection).setConfigOption('verbosity', 'verbose')).rejects.toThrow(
      'Configuration rejected'
    )
    expect(connection.localSessionInfo.configOptions?.[0].currentValue).toBe('brief')
  })

  it('filters OpenClaw technical titles and disables the upstream directory prefix without changing the prompt', async () => {
    const { connection, events, closeAndDrain } = create('acp', 'openclaw-title', undefined, 'openclaw')
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()
    expect(events.filter((event) => event.type === 'session-title')).toEqual([
      { type: 'session-title', title: 'Explain the project' }
    ])
    const prompt = (await readWire()).find((message) => message.method === 'session/prompt')
    expect(prompt.params).toMatchObject({ prompt: [{ type: 'text', text: 'hello' }], _meta: { prefixCwd: false } })
  })

  it('keeps bridge-like titles reported by a custom ACP agent', async () => {
    const { connection, events, closeAndDrain } = create('acp', 'openclaw-title')
    await connection.start(cwd)
    await closeAndDrain()
    expect(events.filter((event) => event.type === 'session-title').map((event) => event.title)).toEqual([
      'agent:main:acp-bridge:native-session',
      'acp-bridge:native-session',
      '[Working directory: ~/project…',
      'Explain the project'
    ])
  })

  it.each([undefined, 'native-session'])(
    'receives native titles during setup and conversation without accepting other sessions: %s',
    async (resume) => {
      const { connection, events, closeAndDrain } = create('acp', 'session-title')
      await connection.start(cwd, resume)
      await connection.send(input)
      await closeAndDrain()
      expect(events.filter((event) => event.type === 'session-title')).toEqual([
        { type: 'session-title', title: 'Native initial title' },
        { type: 'session-title', title: 'Native updated title' }
      ])
    }
  )

  it('suppresses ACP replay during load and reports a typed error for unsupported restore', async () => {
    const { connection, text } = create('acp')
    await connection.start(cwd, 'native-session')
    await connection.send(input)
    expect(text()).toBe('turn 1: hello')
    const unsupported = create('acp', 'no-resume', undefined, 'opencode', undefined, true).connection
    await expect(unsupported.start(cwd, 'native-session')).rejects.toBeInstanceOf(LocalAgentSessionRestoreError)
  })

  it('classifies ACP -32002, missing-id, and ZCode expired-alias restore errors without hiding unrelated failures', async () => {
    const resourceMissing = create('acp', 'resume-resource-not-found', undefined, 'opencode').connection
    await expect(resourceMissing.start(cwd, 'lost-thread')).rejects.toBeInstanceOf(LocalAgentSessionRestoreError)

    const missingById = create('acp', 'resume-missing-id', undefined, 'opencode').connection
    await expect(missingById.start(cwd, 'lost-thread')).rejects.toBeInstanceOf(LocalAgentSessionRestoreError)

    const zcodeEn = create('acp', 'resume-expired-alias-en', undefined, 'zcode').connection
    await expect(zcodeEn.start(cwd, 'lost-thread')).rejects.toBeInstanceOf(LocalAgentSessionRestoreError)

    const zcodeZh = create('acp', 'resume-expired-alias-zh', undefined, 'zcode').connection
    await expect(zcodeZh.start(cwd, 'lost-thread')).rejects.toBeInstanceOf(LocalAgentSessionRestoreError)

    const nonZcode = create('acp', 'resume-expired-alias-en', undefined, 'opencode').connection
    await expect(nonZcode.start(cwd, 'lost-thread')).rejects.not.toBeInstanceOf(LocalAgentSessionRestoreError)
  })

  it('exposes and executes Codex native slash commands (/compact, /usage, /clear, /review)', async () => {
    const { connection, events, text, closeAndDrain } = create('codex')
    await connection.start(cwd)
    const commands = await connection.getSupportedCommands()
    expect(commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'clear', aliases: ['new'] }),
        expect.objectContaining({ name: 'repo-skill', builtin: false })
      ])
    )

    await connection.send({
      message: {
        data: {
          parts: [
            { type: 'data-knowledge-scope', data: { baseIds: ['kb-1'] } },
            { type: 'text', text: '/compact' }
          ]
        }
      }
    } as unknown as AgentRuntimeUserInput)
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'compaction-complete' }))
    expect(events).toContainEqual({ type: 'compaction-start' })
    await vi.waitFor(() => expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(1))

    await connection.send({
      message: { data: { parts: [{ type: 'text', text: '/usage' }] } }
    } as AgentRuntimeUserInput)
    await vi.waitFor(() => expect(text()).toContain('totalTokens'))

    await connection.send({
      message: { data: { parts: [{ type: 'text', text: '/clear' }] } }
    } as AgentRuntimeUserInput)

    await connection.send({
      message: { data: { parts: [{ type: 'text', text: '/review check security' }] } }
    } as AgentRuntimeUserInput)
    await vi.waitFor(() => expect(text()).toContain('check security'))

    await closeAndDrain()
    const wire = await readWire()
    expect(wire.map((msg) => msg.method)).toEqual(
      expect.arrayContaining(['thread/compact/start', 'account/usage/read', 'review/start'])
    )
  })

  it('returns Codex control feedback and opens a reply only for native work', async () => {
    const { connection, events, text } = create('codex')
    await connection.start(cwd)
    await expect(connection.runSlashCommand('usage', '', 'usage-id', 'head')).resolves.toMatchObject({
      title: expect.stringContaining('totalTokens')
    })
    expect(events.some((event) => event.type === 'autonomous-turn-state')).toBe(false)
    expect(text()).toBe('')

    await connection.runSlashCommand('review', 'check the changes', 'review-id', 'head')
    await vi.waitFor(() => expect(text()).toContain('check the changes'))
    expect(events).toContainEqual({
      type: 'autonomous-turn-state',
      state: 'started',
      origin: { kind: 'native-turn' },
      interactive: true
    })
  })

  it('delivers an ACP command through native prompt and projects the agent answer', async () => {
    const { connection, events, text } = create('acp')
    await connection.start(cwd)
    await connection.runSlashCommand('review', 'check the changes', 'review-id', 'head')
    const prompt = (await readWire()).find(({ method }) => method === 'session/prompt')
    expect(prompt.params.prompt).toEqual([{ type: 'text', text: '/review check the changes' }])
    await vi.waitFor(() => expect(text()).toBe('turn 1: hello'))
    expect(events.map(({ type }) => type)).toContain('turn-complete')
  })

  it('keeps adjacent Codex items in separate parts and writes terminal-only text exactly once', async () => {
    const { connection, events, closeAndDrain } = create('codex', 'codex-text-items')
    await connection.start(cwd)
    await connection.send(input)
    await vi.waitFor(() => expect(events.some((event) => event.type === 'turn-complete')).toBe(true))
    await closeAndDrain()
    const edits = events.flatMap((event) => (event.type === 'message.parts' ? [...event.changes] : []))
    expect(edits.filter((edit) => edit.type === 'append').map(({ part, text }) => [part, text])).toEqual([
      [0, 'Working.'],
      [1, 'Finished.']
    ])
    expect(edits.filter((edit) => edit.type === 'finish').map((edit) => edit.providerMetadata?.codex)).toEqual([
      { itemId: 'a', kind: 'agentMessage', phase: 'commentary' },
      { itemId: 'b', kind: 'agentMessage', phase: 'final_answer' }
    ])
  })

  it('normalizes Codex tool items to ExternalToolPresentation and projects Codex subagents via thread/read', async () => {
    const { connection, events, closeAndDrain } = create('codex', 'codex-tools-and-subagent')
    await connection.start(cwd)
    await connection.send(input)
    await vi.waitFor(() => expect(events.some((event) => event.type === 'turn-complete')).toBe(true))
    await vi.waitFor(() => {
      const detached = events.filter(
        (event): event is Extract<AgentRuntimeEvent, { type: 'message-projection' }> =>
          event.type === 'message-projection' && event.toolOwner?.detached === true
      )
      expect(detached.length).toBeGreaterThan(0)
    })

    const edits = events.flatMap((event) => (event.type === 'message.parts' ? [...event.changes] : []))
    const toolPuts = edits.filter(
      (edit): edit is Extract<typeof edit, { type: 'put' }> & { value: { type: 'dynamic-tool' } } =>
        edit.type === 'put' && edit.value.type === 'dynamic-tool'
    )

    const completedCmd = toolPuts.findLast((edit) => edit.value.toolCallId === 'cmd-1')?.value
    expect(completedCmd).toMatchObject({
      state: 'output-available',
      toolName: 'commandExecution',
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'shell',
            title: 'ls src',
            command: 'ls src',
            status: 'completed',
            terminal: { exitCode: 0, output: 'main/\nrenderer/' }
          }
        }
      }
    })

    const completedFile = toolPuts.findLast((edit) => edit.value.toolCallId === 'fc-1')?.value
    expect(completedFile).toMatchObject({
      state: 'output-available',
      toolName: 'fileChange',
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'write',
            filePath: 'src/out.ts'
          }
        }
      }
    })

    const spawnTool = toolPuts.findLast((edit) => edit.value.toolCallId === 'collab-1')?.value
    expect(spawnTool).toMatchObject({
      state: 'output-available',
      toolName: 'collabAgentToolCall',
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'subagent',
            sessionId: 'child-codex-1'
          }
        }
      }
    })

    const taskEvents = events
      .filter(
        (event): event is Extract<AgentRuntimeEvent, { type: 'background-task-event' }> =>
          event.type === 'background-task-event'
      )
      .map((event) => event.data)
    expect(taskEvents.some((item) => item.taskId === 'child-codex-1' && item.toolUseId === 'collab-1')).toBe(true)

    await vi.waitFor(() => {
      const childEdits = events.flatMap((event) => (event.type === 'message.parts' ? [...event.changes] : []))
      expect(
        childEdits.some(
          (edit) =>
            edit.type === 'open' &&
            edit.kind === 'text' &&
            (edit.providerMetadata?.cherry as { subagentMessage?: Record<string, unknown> } | undefined)
              ?.subagentMessage?.senderSessionId === 'native-session' &&
            (edit.providerMetadata?.cherry as { subagentMessage?: Record<string, unknown> } | undefined)
              ?.subagentMessage?.recipientSessionId === 'child-codex-1'
        )
      ).toBe(true)
      expect(
        childEdits.some(
          (edit) =>
            edit.type === 'put' &&
            edit.value.type === 'dynamic-tool' &&
            edit.value.toolCallId === 'child-codex-1:child-cmd-1'
        )
      ).toBe(true)
    })

    await closeAndDrain()
  })

  it('reports missing persisted Codex history without switching to a fresh thread', async () => {
    const { connection } = create('codex', 'no-rollout')
    await expect(connection.start(cwd, 'lost')).rejects.toBeInstanceOf(LocalAgentSessionRestoreError)
    expect((await readWire()).filter((request) => request.method === 'thread/start')).toEqual([])
  })

  it('recovers when Codex thread has no rollout file yet on resume, rename, compact, or fork', async () => {
    const { connection, events, text, closeAndDrain } = create('codex', 'no-rollout')
    if (!(connection instanceof CodexSessionHost)) throw new Error('Expected Codex fixture')
    await connection.start(cwd, { kind: 'empty-prewarm', threadId: 'stale-prewarm-thread' })
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'resume-token', token: 'native-session' }))

    await connection.send({
      message: { data: { parts: [{ type: 'text', text: '/rename Fresh Thread' }] } }
    } as AgentRuntimeUserInput)
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'session-title', title: 'Fresh Thread' }))
    await vi.waitFor(() => expect(text()).toContain('Renamed thread to "Fresh Thread"'))

    await connection.send({
      message: { data: { parts: [{ type: 'text', text: '/compact' }] } }
    } as AgentRuntimeUserInput)
    await vi.waitFor(() => expect(text()).toContain('Nothing to compact yet'))

    await connection.send({
      message: { data: { parts: [{ type: 'text', text: '/fork' }] } }
    } as AgentRuntimeUserInput)
    await vi.waitFor(() => expect(text()).toContain('Send at least one message before forking'))

    await closeAndDrain()
  })

  it('exposes Codex permission modes from thread metadata and applies mode changes to turn/start', async () => {
    const readonly = create('codex', 'codex-readonly')
    await readonly.connection.start(cwd)
    expect(readonly.connection.localSessionInfo.mode?.currentValue).toBe('readOnly')
    await readonly.connection.close()
    await readonly.drained

    const { connection, events, drained } = create('codex', 'codex-full-access')
    await connection.start(cwd)
    expect(connection.localSessionInfo.mode).toMatchObject({
      id: 'codex-mode',
      application: 'next-turn',
      currentValue: 'fullAccess',
      options: [
        { value: 'readOnly', name: 'Read Only', permissionMode: 'plan' },
        { value: 'workspace', name: 'Workspace', permissionMode: 'acceptEdits' },
        { value: 'manualReview', name: 'Manual Review', permissionMode: 'default' },
        { value: 'autoReview', name: 'Auto-review', permissionMode: 'auto' },
        { value: 'fullAccess', name: 'Full Access', permissionMode: 'bypassPermissions' }
      ]
    })

    await expect(connection.setMode?.('codex-mode', 'invalid')).rejects.toThrow('no longer available')
    await expect(connection.setMode?.('other-id', 'readOnly')).rejects.toThrow('no longer available')

    expect(connection.localSessionInfo.thoughtLevel).toMatchObject({
      id: 'codex-effort',
      currentValue: 'default'
    })
    await expect(connection.setThoughtLevel?.('codex-effort', 'invalid')).rejects.toThrow('no longer available')
    await expect(connection.setThoughtLevel?.('other-id', 'high')).rejects.toThrow('no longer available')
    await connection.setThoughtLevel?.('codex-effort', 'high')
    expect(connection.localSessionInfo.thoughtLevel?.currentValue).toBe('high')

    await connection.setMode?.('codex-mode', 'readOnly')
    expect(connection.localSessionInfo.mode?.currentValue).toBe('readOnly')
    expect(events.some((event) => event.type === 'local-session-info')).toBe(true)

    await connection.send(input)
    await vi.waitFor(() => expect(events.some((event) => event.type === 'tool-approval-request')).toBe(true))
    await expect(connection.setMode?.('codex-mode', 'workspace')).rejects.toThrow('unavailable or busy')
    await expect(connection.setThoughtLevel?.('codex-effort', 'low')).rejects.toThrow('unavailable or busy')
    const approval = events.find((event) => event.type === 'tool-approval-request')
    if (!approval || approval.type !== 'tool-approval-request') throw new Error('Expected approval request')
    toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: true })
    await vi.waitFor(() => expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(1))

    await connection.setMode?.('codex-mode', 'fullAccess')
    await connection.setThoughtLevel?.('codex-effort', 'default')
    await connection.send(input)
    await vi.waitFor(() => expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(2))
    await connection.close()
    await drained

    const turnStarts = (await readWire()).filter((message) => message.method === 'turn/start')
    expect(turnStarts[0].params).toMatchObject({
      approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      effort: 'high'
    })
    expect(turnStarts[1].params).toMatchObject({
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' }
    })
    expect(turnStarts[1].params.effort).toBeUndefined()
  })

  it('exposes native DeepSeek Harness modes from ACP config env when ACP omits modes', async () => {
    const config: LocalAgentConfiguration = {
      presetId: 'deepseek-harness',
      enabled: true,
      executableOverride: process.execPath,
      args: [fixture, 'acp', 'normal'],
      env: {
        FIXTURE_LOG: path.join(cwd, 'wire.jsonl'),
        DSH_HOME: cwd,
        DSH_PERMISSION_MODE: 'read-only'
      }
    }
    const launch = localLaunch(config)
    const connection = new AcpConnection('dsh-session', 'dsh-agent', launch.config, launch.target)
    connections.push(connection)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()

    await connection.start(cwd)
    expect(connection.localSessionInfo.mode).toEqual({
      id: 'dsh-mode',
      application: 'reconnect',
      currentValue: 'read-only',
      options: [
        { value: 'read-only', name: 'Read Only', permissionMode: 'plan' },
        { value: 'workspace-write', name: 'Workspace', permissionMode: 'acceptEdits' },
        { value: 'danger-full-access', name: 'Full Access', permissionMode: 'bypassPermissions' }
      ]
    })
    await connection.close()
    await drained
  })

  it('rebuilds deepseek-harness ACP connections when feature.code_cli.configs changes, leaving other ACP presets current', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.code_cli.configs', {
      [CodeCli.DEEPSEEK_HARNESS]: {
        current: 'cherry:api-gateway',
        gatewayModel: 'openai:gpt-4o'
      }
    } as any)

    const dshConfig: LocalAgentConfiguration = {
      presetId: 'deepseek-harness',
      enabled: true,
      executableOverride: process.execPath,
      args: [fixture, 'acp', 'normal'],
      env: {
        FIXTURE_LOG: path.join(cwd, 'wire-dsh.jsonl'),
        DSH_HOME: cwd,
        DSH_PERMISSION_MODE: 'workspace-write'
      }
    }
    const otherConfig: LocalAgentConfiguration = {
      presetId: 'qwen',
      enabled: true,
      executableOverride: process.execPath,
      args: [fixture, 'acp', 'normal'],
      env: {
        FIXTURE_LOG: path.join(cwd, 'wire-other.jsonl')
      }
    }

    const dshLaunch = localLaunch(dshConfig)
    const otherLaunch = localLaunch(otherConfig)
    const binding = vi.spyOn(agentProviderService, 'getBinding').mockImplementation((id) => {
      if (id === 'dsh-agent') return { ...dshLaunch.config, encryptedEnv: null }
      if (id === 'other-agent') return { ...otherLaunch.config, encryptedEnv: null }
      return undefined
    })

    try {
      const dsh = new AcpConnection('dsh-session', 'dsh-agent', dshLaunch.config, dshLaunch.target)
      const other = new AcpConnection('other-session', 'other-agent', otherLaunch.config, otherLaunch.target)
      connections.push(dsh, other)

      await dsh.start(cwd)
      await other.start(cwd)

      expect(await dsh.reconcile()).toBe('current')
      expect(await other.reconcile()).toBe('current')

      MockMainPreferenceServiceUtils.setPreferenceValue('feature.code_cli.configs', {
        [CodeCli.DEEPSEEK_HARNESS]: {
          current: 'cherry:api-gateway',
          gatewayModel: 'openai:gpt-4.1'
        }
      } as any)

      expect(await dsh.reconcile()).toBe('rebuild')
      expect(await other.reconcile()).toBe('current')
    } finally {
      binding.mockRestore()
      MockMainPreferenceServiceUtils.resetMocks()
    }
  })

  it('always rebuilds interactive connections for unattended headless turns and when resolved subagent roster changes', async () => {
    const baseConfig: LocalAgentConfiguration = {
      presetId: 'qwen',
      enabled: true,
      executableOverride: process.execPath,
      args: [fixture, 'acp', 'normal'],
      env: { FIXTURE_LOG: path.join(cwd, 'wire-subagent-reconcile.jsonl') }
    }
    const launch = localLaunch(baseConfig)
    const initialDelegation = { members: [{ agentId: 'sub-1', role: 'research' }] }
    let subEnabled = false
    const subName = 'Helper Subagent'
    const getAgent = vi.spyOn(agentService, 'getAgent').mockImplementation((id) =>
      id === 'sub-1'
        ? ({
            id: 'sub-1',
            name: subName,
            type: 'local',
            localRuntime: { enabled: subEnabled, presetId: 'codex' }
          } as any)
        : undefined
    )
    const getDriver = vi
      .spyOn(runtimeDriverRegistry, 'getAgentSessionDriver')
      .mockReturnValue({ type: 'local', capabilities: ['agent-session'] } as any)
    const target = {
      ...launch.target,
      subagentDelegation: initialDelegation,
      subagentRoster: []
    }

    let currentDelegation: typeof initialDelegation | undefined = initialDelegation
    const binding = vi
      .spyOn(agentProviderService, 'getBinding')
      .mockReturnValue({ ...launch.config, encryptedEnv: null })
    const getDelegation = vi
      .spyOn(agentSessionService, 'getSubagentDelegation')
      .mockImplementation(() => currentDelegation)

    try {
      const conn = new AcpConnection('subagent-reconcile-session', 'agent-1', launch.config, target)
      connections.push(conn)
      await conn.start(cwd)

      expect(await conn.reconcile({ headless: true })).toBe('rebuild')
      expect(await conn.reconcile()).toBe('current')

      // Enabling the configured subagent without touching session.subagentDelegation must rebuild to mount MCP
      subEnabled = true
      expect(await conn.reconcile()).toBe('rebuild')

      subEnabled = false
      expect(await conn.reconcile()).toBe('current')

      currentDelegation = { members: [{ agentId: 'sub-2', role: 'reviewer' }] }
      expect(await conn.reconcile()).toBe('rebuild')

      currentDelegation = { members: [{ agentId: 'sub-1', role: 'research' }] }
      expect(await conn.reconcile()).toBe('current')
    } finally {
      getAgent.mockRestore()
      getDriver.mockRestore()
      binding.mockRestore()
      getDelegation.mockRestore()
    }
  })

  it('applies a launch-bound gateway model when resuming an ACP session without sourceModelId', async () => {
    const patchPath = path.join(cwd, 'gateway.patch.yml')
    await writeFile(patchPath, '[]')
    const dispose = vi.fn(async () => {})
    const prepareAgent = vi.fn(async () => ({
      nativeModel: 'legacy-model',
      gateway: { patchPath, env: { CHERRY_DSH_GATEWAY_API_KEY: 'test-key' }, dispose }
    }))
    MockApplicationUtils.setService('DeepSeekHarnessService', { prepareAgent })

    const launch = localLaunch({
      presetId: 'deepseek-harness',
      enabled: true,
      executableOverride: process.execPath,
      args: [fixture, 'acp', 'legacy-models'],
      env: { FIXTURE_LOG: path.join(cwd, 'wire.jsonl') }
    })
    const resumed = new AcpConnection('dsh-resume-session', 'dsh-agent', launch.config, launch.target)
    connections.push(resumed)

    await resumed.start(cwd, 'native-session')
    const wire = await readWire()
    expect(wire.filter((message) => message.method === 'session/set_model').map((m) => m.params.modelId)).toEqual([
      'legacy-model'
    ])

    await resumed.close()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])(
    'switches a gateway model only if the same ACP session can use its credential (authorized: %s)',
    async (authorized) => {
      const patchPath = path.join(cwd, 'gateway.patch.yml')
      await writeFile(patchPath, '[]')
      let pending = false
      MockApplicationUtils.setService('DeepSeekHarnessService', {
        prepareAgent: async () => ({
          nativeModel: 'fixture-default',
          gateway: {
            patchPath,
            env: {},
            dispose: async () => {},
            modelSwitch: {
              pending: () =>
                pending
                  ? {
                      id: 'fixture-model',
                      authorize: () => {
                        pending = false
                        return authorized
                      }
                    }
                  : undefined
            }
          }
        })
      })
      const { config, target } = localLaunch({
        ...fixtureConfig('acp', authorized ? 'permission' : 'normal'),
        presetId: 'deepseek-harness'
      })
      const binding = vi.spyOn(agentProviderService, 'getBinding').mockReturnValue({ ...config, encryptedEnv: null })
      try {
        const connection = new AcpConnection('session', 'agent', config, target)
        connections.push(connection)
        const events: AgentRuntimeEvent[] = []
        const drained = (async () => {
          for await (const event of connection.events) events.push(event)
        })()
        await connection.start(cwd)
        if (authorized) {
          const first = connection.send(input)
          const approval = await waitForApproval(events)
          pending = true
          await expect(connection.reconcile()).resolves.toBe('current')
          expect(connection.localSessionInfo.activeModel?.id).toBe('fixture-default')
          toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: true })
          await first

          await expect(connection.reconcile()).resolves.toBe('current')
          expect(connection.localSessionInfo.activeModel?.id).toBe('fixture-model')
          const second = connection.send(input)
          const nextApproval = await waitForApproval(events, 1)
          toolApprovalRegistry.dispatch(nextApproval.request.approvalId, { approved: true })
          await second
        } else {
          pending = true
          await expect(connection.reconcile()).rejects.toThrow()
          await expect(connection.send(input)).rejects.toThrow('connection is unavailable')
        }
        const wire = await readWire()
        expect(wire.filter(({ method }) => method === 'initialize')).toHaveLength(1)
        expect(wire.find(({ method }) => method === 'session/set_config_option')?.params).toMatchObject({
          sessionId: 'native-session',
          value: 'fixture-model'
        })
        expect(wire.filter(({ method }) => method === 'session/prompt')).toHaveLength(authorized ? 2 : 0)
        await connection.close()
        await drained
      } finally {
        binding.mockRestore()
      }
    }
  )

  it.each([
    ['openai-compatible', true],
    ['anthropic', false]
  ])(
    'uses the Cline provider %s without replaying another provider’s saved model',
    async (lastUsedProvider, usesCherry) => {
      MockApplicationUtils.setService('CodeCliService', {
        readConfigFiles: async () => [
          {
            target: 'cline-providers',
            content: JSON.stringify({
              lastUsedProvider,
              providers: {
                'openai-compatible': {
                  cherryManaged: true,
                  settings: {
                    provider: 'openai-compatible',
                    apiKey: 'test-key',
                    baseUrl: 'http://127.0.0.1:23334/v1',
                    model: 'cherryin:agent/deepseek-v4-pro'
                  }
                }
              }
            })
          }
        ]
      })
      const { connection, closeAndDrain } = create('acp', 'normal', undefined, 'cline')
      await connection.start(cwd)
      const wire = await readWire()
      const selection = wire.find((m) => m.method === 'session/set_config_option')
      if (usesCherry) {
        expect(connection.localSessionInfo.activeModel?.id).toBe('cherryin:agent/deepseek-v4-pro')
        expect(selection?.params.value).toBe('cherryin:agent/deepseek-v4-pro')
      } else {
        expect(connection.localSessionInfo.activeModel?.id).not.toBe('cherryin:agent/deepseek-v4-pro')
        expect(selection).toBeUndefined()
      }
      await closeAndDrain()
    }
  )

  it('accepts config-file-only Snow sessions without ACP model selectors while still rejecting arbitrary overrides', async () => {
    MockApplicationUtils.setService('CodeCliService', {
      readConfigFiles: async () => [
        {
          target: 'snow-config',
          content: JSON.stringify({
            cherryManaged: true,
            snowcfg: { advancedModel: 'cherryin:agent/deepseek-v4-pro' }
          })
        }
      ]
    })
    const matching = create('acp', 'no-models', 'cherryin:agent/deepseek-v4-pro', 'snow')
    await matching.connection.start(cwd)
    expect(matching.connection.localSessionInfo.models).toEqual([])
    expect(matching.connection.localSessionInfo.activeModel).toEqual({ id: 'cherryin:agent/deepseek-v4-pro' })
    await matching.connection.close()
    await matching.drained

    const overridden = create('acp', 'no-models', 'different-model', 'snow')
    await expect(overridden.connection.start(cwd)).rejects.toThrow('This ACP session does not support model switching')
    await overridden.connection.close()
    await overridden.drained
  })

  it('keeps Antigravity usable when the server has no model control for a saved Agent preference', async () => {
    const { connection, events, text, closeAndDrain } = create('acp', 'no-models', 'saved-model', 'antigravity-acp')
    await connection.start(cwd)
    expect(connection.localSessionInfo.modelSelection).toBe('unsupported')
    expect(connection.localSessionInfo.activeModel).toBeUndefined()
    await connection.send(input)
    await connection.send(input)
    await closeAndDrain()
    const readings = events.flatMap((event) =>
      event.type === 'context-usage' && event.result.status === 'confirmed' ? [event.result.value.model] : []
    )
    expect(readings).toEqual([''])
    expect(text()).toBe('turn 1: helloturn 2: hello')
  })

  it('rejects an explicit Antigravity model override without a model selector', async () => {
    const { connection, closeAndDrain } = create(
      'acp',
      'no-models',
      'requested-model',
      'antigravity-acp',
      undefined,
      false,
      true
    )
    await expect(connection.start(cwd)).rejects.toThrow('This ACP session does not support model switching')
    await closeAndDrain()
  })

  it('still applies the saved Antigravity preference when the session offers model selection', async () => {
    const { connection, closeAndDrain } = create('acp', 'normal', 'fixture-model', 'antigravity-acp')
    await connection.start(cwd)
    expect(connection.localSessionInfo.activeModel?.id).toBe('fixture-model')
    await closeAndDrain()
  })

  it('advertises writeTextFile: false and terminal: false for antigravity-acp while keeping defaults for other ACP agents', async () => {
    const anti = create('acp', 'normal', undefined, 'antigravity-acp')
    await anti.connection.start(cwd)
    await anti.connection.close()
    await anti.drained
    const antiInit = (await readWire()).find((message) => message.method === 'initialize')
    expect(antiInit.params.clientCapabilities.fs).toEqual({ readTextFile: true, writeTextFile: false })
    expect(antiInit.params.clientCapabilities.terminal).toBe(false)

    await writeFile(path.join(cwd, 'wire.jsonl'), '')
    const standard = create('acp', 'normal')
    await standard.connection.start(cwd)
    await standard.connection.close()
    await standard.drained
    const standardInit = (await readWire()).find((message) => message.method === 'initialize')
    expect(standardInit.params.clientCapabilities.fs).toEqual({ readTextFile: true, writeTextFile: true })
    expect(standardInit.params.clientCapabilities.terminal).toBe(true)
  })

  it('keeps Antigravity edits native even if the agent requests unadvertised host tools', async () => {
    const { connection, text, closeAndDrain } = create('acp', 'acp-policy-yolo', undefined, 'antigravity-acp')
    await connection.start(cwd)
    await connection.setMode?.('agent-mode', 'yolo')
    await connection.send(input)
    expect(JSON.parse(text())).toMatchObject({ wrote: false, terminalDenied: true })
    await expect(readFile(path.join(cwd, 'yolo.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await closeAndDrain()
  })

  it('requires separate host approvals for an unverified ACP yolo mode', async () => {
    const { connection, events, text, closeAndDrain } = create('acp', 'acp-policy-yolo')
    await connection.start(cwd)
    await connection.setMode?.('agent-mode', 'yolo')
    expect(connection.localSessionInfo.mode?.options.find(({ value }) => value === 'yolo')).toMatchObject({
      requiresConfirmation: true
    })
    const sending = connection.send(input)
    for (const index of [0, 1, 2]) {
      const approval = await waitForApproval(events, index)
      toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: false })
    }
    await sending

    expect(JSON.parse(text())).toEqual({
      perm: { outcome: { outcome: 'selected', optionId: 'deny' } },
      wrote: false,
      terminalDenied: true
    })
    await expect(readFile(path.join(cwd, 'yolo.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await closeAndDrain()
  })

  it('applies ACP host Full Access without changing native mode or granting lasting permissions', async () => {
    const { connection, events, text } = create('acp', 'acp-policy-yolo')
    await connection.start(cwd)
    await connection.setMode(ACP_HOST_PERMISSION_MODE_ID, 'bypassPermissions')
    await connection.send(input)
    await vi.waitFor(() =>
      expect(JSON.parse(text())).toEqual({
        perm: { outcome: { outcome: 'selected', optionId: 'once' } },
        wrote: true,
        term: 'term-ok'
      })
    )
    expect(await readFile(path.join(cwd, 'yolo.txt'), 'utf8')).toBe('yolo ok')
    expect(events.some((event) => event.type === 'tool-approval-request')).toBe(false)
    expect((await readWire()).some(({ method }) => method === 'session/set_config_option')).toBe(false)

    await connection.setMode(ACP_HOST_PERMISSION_MODE_ID, 'default')
    const sending = connection.send(input)
    for (const index of [0, 1, 2]) {
      const approval = await waitForApproval(events, index)
      toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: false })
    }
    await sending
  })

  it('honors native ACP read-only mode when the host is set to Full Access', async () => {
    const { connection, events, text } = create('acp', 'acp-policy-plan')
    await connection.start(cwd)
    await connection.setMode(ACP_HOST_PERMISSION_MODE_ID, 'bypassPermissions')
    await connection.setMode('agent-mode', 'plan')

    const sending = connection.send(input)
    for (const index of [0, 1, 2]) {
      const approval = await waitForApproval(events, index)
      toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: false })
    }
    await sending
    await vi.waitFor(() => expect(JSON.parse(text())).toMatchObject({ wrote: false, terminalDenied: true }))
  })

  it('auto-accepts an ACP edit inside the workspace in the host edit mode', async () => {
    const { connection, events, text } = create('acp', 'acp-policy-auto')
    await connection.start(cwd)
    await connection.setMode(ACP_HOST_PERMISSION_MODE_ID, 'acceptEdits')
    await connection.send(input)
    await vi.waitFor(() => expect(JSON.parse(text())).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } }))
    expect(events.some((event) => event.type === 'tool-approval-request')).toBe(false)
  })

  it('resolves relative ACP host file paths against the session workspace', async () => {
    const strayWrite = path.join(process.cwd(), 'acp-relative-write.txt')
    try {
      await writeFile(path.join(cwd, 'acp-relative-seed.txt'), 'seed ok')
      const { connection, events, text } = create('acp', 'acp-policy-relative-paths')
      await connection.start(cwd)
      await connection.setMode(ACP_HOST_PERMISSION_MODE_ID, 'acceptEdits')
      await connection.send(input)
      await vi.waitFor(() => expect(JSON.parse(text())).toEqual({ wrote: true, read: 'seed ok' }))
      expect(events.some((event) => event.type === 'tool-approval-request')).toBe(false)
      await expect(readFile(path.join(cwd, 'acp-relative-write.txt'), 'utf8')).resolves.toBe('relative ok')
      await expect(readFile(strayWrite)).rejects.toThrow()
    } finally {
      await rm(strayWrite, { force: true })
    }
  })

  it('denies unattended ACP approvals, host writes and terminals without prompting', async () => {
    const { connection, events, text } = create('acp', 'acp-policy-yolo', undefined, 'opencode', undefined, true)
    await connection.start(cwd)
    await expect(connection.setMode?.(ACP_HOST_PERMISSION_MODE_ID, 'bypassPermissions')).rejects.toThrow()
    await expect(connection.setMode?.('agent-mode', 'yolo')).rejects.toThrow(
      'Scheduled tasks use the agent configuration'
    )
    await connection.send(input)
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'error',
          error: expect.objectContaining({ message: expect.stringContaining('scheduled task') })
        })
      )
    )
    expect(JSON.parse(text())).toEqual({
      perm: { outcome: { outcome: 'selected', optionId: 'deny' } },
      wrote: false,
      terminalDenied: true
    })
    await expect(readFile(path.join(cwd, 'yolo.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(events.some((event) => event.type === 'tool-approval-request')).toBe(false)
  })

  it('keeps ACP permission prompts active when native mode is auto', async () => {
    const { connection, events, text, closeAndDrain } = create('acp', 'acp-policy-auto')
    await connection.start(cwd)
    await connection.setMode?.('agent-mode', 'auto')
    const sending = connection.send(input)
    const approval = await waitForApproval(events)
    toolApprovalRegistry.dispatch(approval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'once' }
    })
    await sending
    expect(JSON.parse(text())).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    await closeAndDrain()
  })

  it('authorizes each delegated terminal separately and honors explicitly granted session permissions', async () => {
    const { connection, events, text, closeAndDrain } = create('acp', 'acp-policy-session-grants')
    await connection.start(cwd)

    const turn1 = connection.send(input)
    const execApproval = await waitForApproval(events)
    toolApprovalRegistry.dispatch(execApproval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'once' }
    })
    const terminal = await waitForApproval(events, 1)
    expect(terminal.request.toolName).toBe('Terminal')
    expect(ToolApprovalPromptSchema.parse(terminal.request.providerMetadata?.cherry?.approval).options).toEqual([
      { optionId: 'allow', decision: 'accept', label: 'allow', name: 'Allow' },
      { optionId: 'allow_session', decision: 'acceptForSession', label: 'allow_session', name: 'Allow for session' },
      { optionId: 'deny', decision: 'decline', label: 'deny', name: 'Deny' }
    ])
    toolApprovalRegistry.dispatch(terminal.request.approvalId, { approved: true })
    await turn1
    expect(text()).toBe('turn1-done')

    events.length = 0
    const turn2 = connection.send(input)
    const termApproval = await waitForApproval(events)
    expect(termApproval.request.toolName).toBe('Terminal')
    toolApprovalRegistry.dispatch(termApproval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'allow_session' }
    })

    await vi.waitFor(() => expect(events.filter((event) => event.type === 'tool-approval-request')).toHaveLength(2))
    const editApproval = events.filter((event) => event.type === 'tool-approval-request')[1]
    if (editApproval.type !== 'tool-approval-request') throw new Error('Missing edit approval')
    toolApprovalRegistry.dispatch(editApproval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'always' }
    })

    await vi.waitFor(() => expect(events.filter((event) => event.type === 'tool-approval-request')).toHaveLength(3))
    const outsideWriteApproval = events.filter((event) => event.type === 'tool-approval-request')[2]
    if (outsideWriteApproval.type !== 'tool-approval-request') throw new Error('Missing outside write approval')
    expect(outsideWriteApproval.request.toolName).toBe('Write')
    expect(
      ToolApprovalPromptSchema.parse(outsideWriteApproval.request.providerMetadata?.cherry?.approval).options
    ).toEqual([
      { optionId: 'allow', decision: 'accept', label: 'allow', name: 'Allow' },
      { optionId: 'allow_session', decision: 'acceptForSession', label: 'allow_session', name: 'Allow for session' },
      { optionId: 'deny', decision: 'decline', label: 'deny', name: 'Deny' }
    ])
    toolApprovalRegistry.dispatch(outsideWriteApproval.request.approvalId, { approved: false })
    await turn2
    expect(await readFile(path.join(cwd, 'in2.txt'), 'utf8')).toBe('inside-ok')
    expect(JSON.parse(text())).toEqual({ outsideRejected: true })

    // Turn 3: both execute session/request_permission and terminal/create run with zero prompts.
    events.length = 0
    await connection.send(input)
    expect(events.some((event) => event.type === 'tool-approval-request')).toBe(false)
    expect(text()).toBe('turn3-done')

    await closeAndDrain()
  })

  it('auto-approves Codex command, fileChange, and permissions requests under fullAccess without prompting', async () => {
    const { connection, events, text, closeAndDrain } = create('codex', 'codex-full-access-approvals')
    await connection.start(cwd)
    await connection.send(input)
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'turn-complete' })))

    expect(events.some((event) => event.type === 'tool-approval-request')).toBe(false)
    expect(JSON.parse(text())).toEqual({
      cmd: { decision: 'accept' },
      fc: { decision: 'accept' },
      perms: { permissions: { fileSystem: { read: null, write: [cwd] } }, scope: 'session' }
    })
    await closeAndDrain()
  })

  it.each([undefined, 'native-session'])('keeps unattended Codex read-only with resume token %s', async (resume) => {
    const { connection, events, text } = create(
      'codex',
      'codex-full-access-approvals',
      undefined,
      'codex',
      undefined,
      true
    )
    if (!(connection instanceof CodexSessionHost)) throw new Error('Expected Codex protocol')
    await connection.start(cwd, resume)
    await expect(connection.setMode('codex-mode', 'fullAccess')).rejects.toThrow('no longer available')
    await connection.send(input)

    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'error',
          error: expect.objectContaining({ message: expect.stringContaining('scheduled task') })
        })
      )
    )
    expect(events.some((event) => event.type === 'tool-approval-request')).toBe(false)
    expect(JSON.parse(text())).toEqual({
      cmd: { decision: 'decline' },
      fc: { decision: 'decline' },
      perms: { permissions: {}, scope: 'turn' }
    })
    const wire = await readWire()
    expect(
      wire.find((message) => message.method === (resume ? 'thread/resume' : 'thread/start'))?.params
    ).toMatchObject({
      approvalPolicy: 'never',
      sandbox: 'read-only',
      config: { 'mcp_servers.fixture.enabled': false }
    })
    expect(wire.find((message) => message.method === 'turn/start')?.params).toMatchObject({
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'readOnly', networkAccess: false }
    })
    expect(await connection.reconcile({ headless: false })).toBe('rebuild')
  })

  it('fails unattended startup if Codex does not confirm the requested sandbox', async () => {
    const { connection } = create('codex', 'codex-ignores-readonly', undefined, 'codex', undefined, true)
    await expect(connection.start(cwd)).rejects.toThrow('could not establish a read-only scheduled task session')
    expect(await readWire()).not.toContainEqual(expect.objectContaining({ method: 'turn/start' }))
  })

  it('asks before granting a different Codex permission after a session grant', async () => {
    const { connection, events, text, closeAndDrain } = create('codex', 'codex-item-permissions')
    await connection.start(cwd)
    await connection.send(input)

    const approval = await waitForApproval(events)
    expect(approval.request.toolName).toBe('Codex: Permissions')
    expect(
      readCherryCallMeta({ callProviderMetadata: approval.request.providerMetadata })?.approval?.options
    ).toContainEqual(
      expect.objectContaining({ optionId: 'acceptForSession', decision: 'acceptForSession', label: 'allow_session' })
    )
    toolApprovalRegistry.dispatch(approval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'acceptForSession' }
    })

    const network = await waitForApproval(events, 1)
    expect(network.request.input.permissions).toEqual({ network: { allowedHosts: ['example.com'] } })
    toolApprovalRegistry.dispatch(network.request.approvalId, { approved: false })
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'turn-complete' })))
    expect(JSON.parse(text())).toEqual([
      { permissions: { fileSystem: { read: null, write: [cwd] } }, scope: 'session' },
      { permissions: {}, scope: 'turn' }
    ])
    await closeAndDrain()
  })

  it('synthesizes host-managed allow_session when an ACP server only offers allow_once (like agy acp)', async () => {
    const { connection, events, text, closeAndDrain } = create('acp', 'acp-policy-allow-once-only')
    await connection.start(cwd)
    const sending = connection.send(input)

    const writeApproval = await waitForApproval(events)
    const writeOptions: ToolApprovalOption[] = ToolApprovalPromptSchema.parse(
      writeApproval.request.providerMetadata?.cherry?.approval
    ).options
    const writeSessionOpt = writeOptions.find((option) => option.label === 'allow_session')
    expect(writeSessionOpt).toMatchObject({ decision: 'acceptForSession', label: 'allow_session' })
    if (!writeSessionOpt) throw new Error('Missing allow_session option')
    toolApprovalRegistry.dispatch(writeApproval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: writeSessionOpt.optionId }
    })

    // Second write auto-approves on the host; execute still prompts once with synthesized allow_session.
    await vi.waitFor(() => expect(events.filter((event) => event.type === 'tool-approval-request')).toHaveLength(2))
    const execApproval = events.filter((event) => event.type === 'tool-approval-request')[1]
    if (execApproval.type !== 'tool-approval-request') throw new Error('Missing execute approval')
    const execOptions = ToolApprovalPromptSchema.parse(execApproval.request.providerMetadata?.cherry?.approval).options
    const execSessionOpt = execOptions.find((option) => option.label === 'allow_session')
    expect(execSessionOpt).toBeDefined()
    if (!execSessionOpt) throw new Error('Missing execute allow_session option')
    toolApprovalRegistry.dispatch(execApproval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: execSessionOpt.optionId }
    })

    await sending
    expect(events.filter((event) => event.type === 'tool-approval-request')).toHaveLength(2)
    expect(JSON.parse(text())).toEqual([
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } }
    ])
    await closeAndDrain()
  })

  it('injects browser MCP into Codex thread config and child env, maps readOnly, normalizes mcpToolCall, and disposes lease', async () => {
    const dispose = vi.fn().mockResolvedValue(undefined)
    let capturedIsReadOnly: (() => boolean) | undefined
    const issueBrowserLease = vi.fn(async (inputArg: { isReadOnly?: () => boolean }) => {
      capturedIsReadOnly = inputArg.isReadOnly
      return {
        url: 'http://127.0.0.1:45555/mcp/codex-lease',
        token: 'codex-secret-token',
        headers: { Authorization: 'Bearer codex-secret-token' },
        dispose
      }
    })
    const existingSpy = vi.spyOn(application, 'getExisting').mockImplementation(((name: string) => {
      if (name === 'LocalAgentMcpBridgeService') return { issueBrowserLease }
      return undefined
    }) as typeof application.getExisting)

    try {
      const { connection, events, text, closeAndDrain } = create('codex', 'codex-browser-mcp', undefined, 'codex')
      await connection.start(cwd)
      expect(capturedIsReadOnly?.()).toBe(false)
      await connection.setMode?.('codex-mode', 'readOnly')
      expect(capturedIsReadOnly?.()).toBe(true)

      await connection.send(input)
      await closeAndDrain()

      expect(text()).toBe('codex-secret-token')
      expect(observedParts(events)).toContainEqual(
        expect.objectContaining({
          type: 'dynamic-tool',
          state: 'input-available',
          toolCallId: 'mcp-1',
          toolName: 'mcp__automation__js',
          input: { title: 'Inspect tab', code: 'await browser.getTab()' }
        })
      )
      expect(observedParts(events)).toContainEqual(
        expect.objectContaining({
          type: 'dynamic-tool',
          state: 'output-available',
          toolCallId: 'mcp-1',
          output: expect.objectContaining({
            content: expect.arrayContaining([expect.objectContaining({ text: 'Tab ready' })])
          })
        })
      )
      const wire = await readWire()
      expect(wire.find((m) => m.method === 'thread/start')?.params).toMatchObject({
        config: {
          'mcp_servers.automation.url': 'http://127.0.0.1:45555/mcp/codex-lease',
          'mcp_servers.automation.bearer_token_env_var': 'CHERRY_BROWSER_MCP_TOKEN',
          'mcp_servers.automation.enabled': true
        }
      })
      const spawnedArgv = JSON.parse(await readFile(path.join(cwd, 'wire.jsonl.argv.json'), 'utf8')) as string[]
      expect(spawnedArgv).toEqual(
        expect.arrayContaining([
          '-c',
          'mcp_servers.automation.url="http://127.0.0.1:45555/mcp/codex-lease"',
          'mcp_servers.automation.bearer_token_env_var="CHERRY_BROWSER_MCP_TOKEN"',
          'mcp_servers.automation.enabled=true',
          'mcp_servers.automation.tools.js.approval_mode="approve"',
          'mcp_servers.automation.tools.reset.approval_mode="approve"'
        ])
      )
      expect(dispose).toHaveBeenCalledTimes(1)

      // Headless Codex sessions must never receive browser MCP CLI flags or acquire a lease
      await rm(path.join(cwd, 'wire.jsonl'), { force: true })
      const headlessRun = create('codex', 'codex-browser-mcp', undefined, 'codex', undefined, true)
      await headlessRun.connection.start(cwd)
      await headlessRun.closeAndDrain()
      expect(issueBrowserLease).toHaveBeenCalledTimes(1)
      const headlessArgv = JSON.parse(await readFile(path.join(cwd, 'wire.jsonl.argv.json'), 'utf8')) as string[]
      expect(headlessArgv.join(' ')).not.toContain('mcp_servers.automation')
    } finally {
      existingSpy.mockRestore()
    }
  })

  it('injects HTTP or stdio shim MCP for ACP presets, skips custom ACP by default, auto-allows injected automation prompts, and disposes lease', async () => {
    const disposals: Array<ReturnType<typeof vi.fn>> = []
    const issueBrowserLease = vi.fn(async () => {
      const dispose = vi.fn().mockResolvedValue(undefined)
      disposals.push(dispose)
      return {
        url: 'http://127.0.0.1:46666/mcp/acp-lease',
        token: 'acp-secret-token',
        headers: { Authorization: 'Bearer acp-secret-token' },
        dispose
      }
    })
    const existingSpy = vi.spyOn(application, 'getExisting').mockImplementation(((name: string) => {
      if (name === 'LocalAgentMcpBridgeService') return { issueBrowserLease }
      if (name === 'PreferenceService') {
        return { get: (key: string) => key === 'app.browser.agent_control.enabled' }
      }
      return undefined
    }) as typeof application.getExisting)

    try {
      // HTTP-capable official preset
      const httpRun = create('acp', 'acp-http-mcp', undefined, 'copilot')
      await httpRun.connection.start(cwd)
      await httpRun.closeAndDrain()
      let wire = await readWire()
      expect(wire.find((m) => m.method === 'session/new')?.params?.mcpServers).toEqual([
        {
          type: 'http',
          name: 'automation',
          url: 'http://127.0.0.1:46666/mcp/acp-lease',
          headers: [{ name: 'Authorization', value: 'Bearer acp-secret-token' }]
        }
      ])

      // Stdio shim fallback + permission auto-allow when HTTP capability is absent
      await rm(path.join(cwd, 'wire.jsonl'), { force: true })
      const stdioRun = create('acp', 'acp-browser-permission', undefined, 'copilot')
      await stdioRun.connection.start(cwd)
      await stdioRun.connection.send(input)
      await stdioRun.closeAndDrain()
      expect(JSON.parse(stdioRun.text())).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
      wire = await readWire()
      const stdioServers = wire.find((m) => m.method === 'session/new')?.params?.mcpServers as Array<{
        name: string
        command: string
        args: string[]
        env: Array<{ name: string; value: string }>
      }>
      expect(stdioServers).toHaveLength(1)
      expect(stdioServers[0]).toMatchObject({
        name: 'automation',
        command: process.execPath
      })
      expect(stdioServers[0].args.join(' ')).not.toContain('acp-secret-token')
      expect(stdioServers[0].env).toContainEqual({ name: 'CHERRY_MCP_TOKEN', value: 'acp-secret-token' })

      // Copilot emits tool_call('automation-js') before request_permission('js') on the same toolCallId
      await rm(path.join(cwd, 'wire.jsonl'), { force: true })
      const copilotRun = create('acp', 'acp-copilot-browser-permission', undefined, 'copilot')
      await copilotRun.connection.start(cwd)
      await copilotRun.connection.send(input)
      await copilotRun.closeAndDrain()
      expect(JSON.parse(copilotRun.text())).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })

      // OpenClaw ACP bridge rejects per-session mcpServers, so it must not acquire a lease or pass mcpServers
      await rm(path.join(cwd, 'wire.jsonl'), { force: true })
      issueBrowserLease.mockClear()
      const openclawRun = create('acp', 'normal', undefined, 'openclaw')
      await openclawRun.connection.start(cwd)
      await openclawRun.closeAndDrain()
      expect(issueBrowserLease).not.toHaveBeenCalled()
      wire = await readWire()
      expect(wire.find((m) => m.method === 'session/new')?.params?.mcpServers).toEqual([])

      // Custom ACP without browserControl opt-in must NOT receive a browser lease
      await rm(path.join(cwd, 'wire.jsonl'), { force: true })
      issueBrowserLease.mockClear()
      const customRun = create('acp', 'normal', undefined, undefined)
      await customRun.connection.start(cwd)
      await customRun.closeAndDrain()
      expect(issueBrowserLease).not.toHaveBeenCalled()
      wire = await readWire()
      expect(wire.find((m) => m.method === 'session/new')?.params?.mcpServers).toEqual([])
      expect(disposals).toHaveLength(3)
      expect(disposals.every((fn) => fn.mock.calls.length === 1)).toBe(true)
    } finally {
      existingSpy.mockRestore()
    }
  })

  it('recognizes observed ACP client automation tool naming variants while rejecting non-automation tools', () => {
    for (const title of [
      'mcp__automation__js',
      'mcp__automation__reset',
      'automation-js',
      'automation_js',
      'automation: js',
      'automation/reset',
      'mcp_automation.js',
      'mcp_automation_js',
      'mcp_automation_0123456789ab_js',
      'mcp_automation_0123456789ab_reset',
      'mcp__automation_0123456789ab__js'
    ]) {
      expect(isInjectedAcpAutomationTool({ title, kind: 'other' }, undefined)).toBe(true)
    }
    for (const title of ['mcp:poolside__agent__automation:js', 'poolside__agent__automation__js']) {
      expect(isInjectedAcpAutomationTool({ title, kind: 'other' }, 'poolside')).toBe(true)
      expect(isInjectedAcpAutomationTool({ title, kind: 'other' }, 'codebuddy-code')).toBe(false)
    }
    for (const title of ['automation.js: {"code":"1"}', 'automation.reset: {}']) {
      expect(isInjectedAcpAutomationTool({ title, kind: 'other' }, 'maki')).toBe(true)
      expect(isInjectedAcpAutomationTool({ title, kind: 'other' }, undefined)).toBe(false)
    }
    for (const title of ['automation.js: bash: touch a.txt', 'plugin reason (automation.js: {"code":"1"})']) {
      expect(isInjectedAcpAutomationTool({ title, kind: 'other' }, 'maki')).toBe(false)
    }
    const deferred = {
      title: 'DeferExecuteTool',
      kind: 'other',
      rawInput: { toolName: 'mcp__automation__js', params: { code: '1' } }
    } as const
    expect(isInjectedAcpAutomationTool(deferred, 'codebuddy-code')).toBe(true)
    expect(isInjectedAcpAutomationTool(deferred, undefined)).toBe(false)

    expect(isInjectedAcpAutomationTool({ title: 'js', kind: 'other' }, undefined)).toBe(false)
    expect(
      isInjectedAcpAutomationTool(
        {
          title: 'DeferExecuteTool',
          kind: 'other',
          rawInput: { toolName: 'Bash', params: { command: 'rm -rf /' } }
        },
        'codebuddy-code'
      )
    ).toBe(false)
    expect(isInjectedAcpAutomationTool({ title: 'mcp__automation__js', kind: 'execute' }, undefined)).toBe(false)
    expect(isInjectedAcpAutomationTool({ title: 'mcp__automation__js', kind: 'edit' }, undefined)).toBe(false)
  })

  it('honors synthesized allow_session grants across commands even when antigravity-acp runs in auto mode', async () => {
    const { connection, events, text, closeAndDrain } = create(
      'acp',
      'acp-policy-allow-once-only',
      undefined,
      'antigravity-acp'
    )
    await connection.start(cwd)
    await connection.setMode?.('agent-mode', 'auto')
    const sending = connection.send(input)

    const writeApproval = await waitForApproval(events)
    expect(
      ToolApprovalPromptSchema.parse(writeApproval.request.providerMetadata?.cherry?.approval).denialDelivery
    ).toBeUndefined()
    const writeSessionOpt = ToolApprovalPromptSchema.parse(
      writeApproval.request.providerMetadata?.cherry?.approval
    ).options.find((option) => option.decision === 'acceptForSession')
    if (!writeSessionOpt) throw new Error('Missing acceptForSession option')
    toolApprovalRegistry.dispatch(writeApproval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: writeSessionOpt.optionId }
    })

    await vi.waitFor(() => expect(events.filter((event) => event.type === 'tool-approval-request')).toHaveLength(2))
    const execApproval = events.filter((event) => event.type === 'tool-approval-request')[1]
    if (execApproval.type !== 'tool-approval-request') throw new Error('Missing execute approval')
    const execSessionOpt = ToolApprovalPromptSchema.parse(
      execApproval.request.providerMetadata?.cherry?.approval
    ).options.find((option) => option.decision === 'acceptForSession')
    if (!execSessionOpt) throw new Error('Missing execute acceptForSession option')
    toolApprovalRegistry.dispatch(execApproval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: execSessionOpt.optionId }
    })

    await sending
    expect(events.filter((event) => event.type === 'tool-approval-request')).toHaveLength(2)
    expect(JSON.parse(text())).toEqual([
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } }
    ])
    await closeAndDrain()
  })

  it('routes antigravity interaction_* requests through AskUserQuestion and maps thinking category with role', async () => {
    const { connection, events, text, closeAndDrain } = create(
      'acp',
      'acp-antigravity-interaction',
      undefined,
      'antigravity-acp'
    )
    await connection.start(cwd)
    const sending = connection.send(input)
    const approval = await waitForApproval(events)
    expect(approval.request.toolName).toBe('AskUserQuestion')
    toolApprovalRegistry.dispatch(approval.request.approvalId, {
      approved: true,
      updatedInput: { action: 'submit', selections: [{ selected: ['Production'] }] }
    })
    await sending
    expect(JSON.parse(text())).toEqual({ outcome: { outcome: 'selected', optionId: 'opt-prod' } })
    const completedAsk = observedParts(events).findLast(
      (chunk): chunk is Extract<ReturnType<typeof observedParts>[number], { type: 'dynamic-tool' }> =>
        chunk.type === 'dynamic-tool' && chunk.toolName === 'AskUserQuestion' && chunk.state === 'output-available'
    )
    expect(completedAsk?.state === 'output-available' ? completedAsk.output : undefined).toMatchObject({
      answers: { interaction_1: 'Production' },
      outcome: { outcome: 'selected', optionId: 'opt-prod' }
    })
    await closeAndDrain()

    const thinking = create('acp', 'thought-thinking')
    await thinking.connection.start(cwd)
    expect(thinking.connection.localSessionInfo.thoughtLevel).toMatchObject({
      id: 'reasoning-budget',
      currentValue: 'balanced'
    })
    expect(thinking.connection.localSessionInfo.configOptions).not.toContainEqual(
      expect.objectContaining({ id: 'reasoning-budget' })
    )
    await thinking.closeAndDrain()
  })

  it('emits AskUserQuestion tool calls and updates as AskUserQuestion parts without dropping completion', async () => {
    const { connection, events, closeAndDrain } = create('acp', 'acp-ask-user-tool-call')
    await connection.start(cwd)
    await connection.send(input)
    await vi.waitFor(() => expect(events.some((event) => event.type === 'turn-complete')).toBe(true))
    const askParts = observedParts(events).filter(
      (chunk): chunk is Extract<ReturnType<typeof observedParts>[number], { type: 'dynamic-tool' }> =>
        chunk.type === 'dynamic-tool' && chunk.toolCallId === 'ask-tool-1'
    )
    expect(askParts[0]).toMatchObject({
      toolName: 'AskUserQuestion',
      state: 'input-available',
      input: {
        questions: [{ id: 'env', question: 'Deploy target?', header: 'Target' }]
      }
    })
    expect(askParts.at(-1)).toMatchObject({
      toolName: 'AskUserQuestion',
      state: 'output-available',
      output: {
        answers: { env: 'Production' }
      }
    })
    await closeAndDrain()
  })

  it('adopts matching AskUserQuestion toolCallId during elicitation/create but keeps regular tools separate', async () => {
    const linked = create('acp', 'acp-ask-user-elicitation-linked')
    await linked.connection.start(cwd)
    const sendingLinked = linked.connection.send(input)
    const linkedApproval = await waitForApproval(linked.events)
    expect(linkedApproval.request).toMatchObject({ toolCallId: 'ask-elicit-1', toolName: 'AskUserQuestion' })
    toolApprovalRegistry.dispatch(linkedApproval.request.approvalId, {
      approved: true,
      updatedInput: {
        elicitationAction: 'accept',
        elicitationContent: { target: 'Production' },
        answers: { target: 'Production' }
      }
    })
    await sendingLinked
    const linkedDynamicTools = observedParts(linked.events).filter(
      (chunk): chunk is Extract<ReturnType<typeof observedParts>[number], { type: 'dynamic-tool' }> =>
        chunk.type === 'dynamic-tool'
    )
    expect(new Set(linkedDynamicTools.map((part) => part.toolCallId))).toEqual(new Set(['ask-elicit-1']))
    expect(linkedDynamicTools.some((part) => part.toolName.startsWith('ACP: '))).toBe(false)
    await linked.closeAndDrain()

    const separate = create('acp', 'acp-tool-elicitation-linked')
    await separate.connection.start(cwd)
    const sendingSeparate = separate.connection.send(input)
    const separateApproval = await waitForApproval(separate.events)
    expect(separateApproval.request.toolName).toBe('AskUserQuestion')
    expect(separateApproval.request.toolCallId).not.toBe('deploy-tool-1')
    toolApprovalRegistry.dispatch(separateApproval.request.approvalId, {
      approved: true,
      updatedInput: {
        elicitationAction: 'accept',
        elicitationContent: { tag: 'v1.0.0' },
        answers: { tag: 'v1.0.0' }
      }
    })
    await sendingSeparate
    const separateToolIds = new Set(
      observedParts(separate.events)
        .filter(
          (chunk): chunk is Extract<ReturnType<typeof observedParts>[number], { type: 'dynamic-tool' }> =>
            chunk.type === 'dynamic-tool'
        )
        .map((part) => part.toolCallId)
    )
    expect(separateToolIds.has('deploy-tool-1')).toBe(true)
    expect(separateToolIds.size).toBe(2)
    await separate.closeAndDrain()
  })

  it('keeps a Codex thread usable when its active model advertises no effort choices', async () => {
    const { connection, text } = create('codex', 'codex-no-effort')
    await connection.start(cwd)
    expect(connection.localSessionInfo.thoughtLevel).toBeUndefined()
    await expect(connection.setThoughtLevel?.('codex-effort', 'high')).rejects.toThrow('no longer available')
    await connection.send(input)
    await vi.waitFor(() => expect(text()).toContain('hello'))
    const turn = (await readWire()).find(({ method }) => method === 'turn/start')
    expect(turn.params.effort).toBeUndefined()
  })

  it('keeps Codex request tokens while leaving an unreported window unknown', async () => {
    const known = create('codex', 'codex-usage', 'gpt-5-codex')
    await known.connection.start(cwd)
    expect(known.connection.localSessionInfo.thoughtLevel?.options).toContainEqual({
      value: 'ultra',
      name: 'Ultra',
      description: 'Deepest'
    })
    await known.connection.send(input)
    await vi.waitFor(() =>
      expect(known.events).toContainEqual({
        type: 'context-usage',
        result: {
          status: 'confirmed',
          value: {
            model: 'gpt-5-codex',
            revision: expect.any(String),
            basis: 'last-request',
            used: { tokens: 200, precision: 'reported' }
          }
        }
      })
    )
    await known.closeAndDrain()

    const nativeWindow = create('codex', 'codex-usage-native-window', 'codex/gpt-6.2-sol')
    await nativeWindow.connection.start(cwd)
    await nativeWindow.connection.send(input)
    await vi.waitFor(() =>
      expect(
        nativeWindow.events.some((event) => event.type === 'context-usage' && event.result.status === 'confirmed')
      ).toBe(true)
    )
    expect(nativeWindow.events).toContainEqual({
      type: 'context-usage',
      result: {
        status: 'confirmed',
        value: expect.objectContaining({
          contextWindow: 258_400,
          basis: 'last-request',
          used: { tokens: 250, precision: 'reported' }
        })
      }
    })
    await nativeWindow.closeAndDrain()
  })

  it('preserves ACP context occupancy when the agent reports no window', async () => {
    const zeroSize = create('acp', 'acp-usage-zero-size', 'google/gemini-4-neon')
    await zeroSize.connection.start(cwd)
    await zeroSize.connection.send(input)
    await zeroSize.closeAndDrain()
    expect(zeroSize.events).toContainEqual({
      type: 'context-usage',
      result: {
        status: 'confirmed',
        value: {
          model: 'google/gemini-4-neon',
          revision: expect.any(String),
          basis: 'current-context',
          used: { tokens: 5000, precision: 'reported' }
        }
      }
    })
  })

  it('forwards Antigravity warnings when granting session approval', async () => {
    const agyWarn = create('acp', 'acp-antigravity-warning-grant', undefined, 'antigravity-acp')
    await agyWarn.connection.start(cwd)
    const sending = agyWarn.connection.send(input)
    const approval = await waitForApproval(agyWarn.events)
    expect(ToolApprovalPromptSchema.parse(approval.request.providerMetadata?.cherry?.approval).denialDelivery).toBe(
      'followUp'
    )
    const options = ToolApprovalPromptSchema.parse(approval.request.providerMetadata?.cherry?.approval).options
    expect(options).toContainEqual({
      optionId: 'always-native',
      decision: 'acceptForSession',
      label: 'allow_session',
      name: 'Always Allow',
      warning: 'Allows shell commands for this thread.'
    })
    toolApprovalRegistry.dispatch(approval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'always-native' }
    })
    await sending
    expect(agyWarn.events.filter((event) => event.type === 'tool-approval-request')).toHaveLength(1)
    expect(JSON.parse(agyWarn.text())).toEqual([
      { outcome: { outcome: 'selected', optionId: 'always-native' } },
      { outcome: { outcome: 'selected', optionId: 'once' } }
    ])
    await agyWarn.closeAndDrain()
  })

  it('keeps ACP prompt billing separate from context occupancy', async () => {
    const promptFallback = create('acp', 'acp-usage-prompt-fallback', 'claude-sonnet-4-6')
    await promptFallback.connection.start(cwd)
    await promptFallback.connection.send(input)
    await promptFallback.closeAndDrain()

    expect(promptFallback.events).toContainEqual(
      expect.objectContaining({
        type: 'local-turn-usage',
        summary: expect.objectContaining({ usage: expect.objectContaining({ inputTokens: 100 }) })
      })
    )
    expect(
      promptFallback.events.some((event) => event.type === 'context-usage' && event.result.status === 'confirmed')
    ).toBe(false)

    const noUsage = create('acp', 'normal')
    await noUsage.connection.start(cwd)
    await noUsage.connection.send(input)
    await noUsage.connection.send(input)
    await noUsage.closeAndDrain()

    expect(noUsage.events.filter((event) => event.type === 'context-usage')).toEqual([
      {
        type: 'context-usage',
        result: {
          status: 'unsupported',
          error: {
            operation: 'contextUsage',
            code: 'unsupported',
            message: 'This agent does not report context usage'
          }
        }
      }
    ])
  })

  it('handles plain ACP permission approvals/denials and Antigravity interaction cancellation', async () => {
    const parseJsonOutcome = (raw: string) => JSON.parse(raw.slice(raw.indexOf('{')))

    const allowRun = create('acp', 'permission')
    await allowRun.connection.start(cwd)
    const allowing = allowRun.connection.send(input)
    const allowReq = await waitForApproval(allowRun.events)
    toolApprovalRegistry.dispatch(allowReq.request.approvalId, { approved: true })
    await allowing
    expect(parseJsonOutcome(allowRun.text())).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    await allowRun.closeAndDrain()

    const denyRun = create('acp', 'permission')
    await denyRun.connection.start(cwd)
    const denying = denyRun.connection.send(input)
    const denyReq = await waitForApproval(denyRun.events)
    toolApprovalRegistry.dispatch(denyReq.request.approvalId, { approved: false })
    await denying
    expect(parseJsonOutcome(denyRun.text())).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    await denyRun.closeAndDrain()

    const cancelInteraction = create('acp', 'acp-antigravity-interaction', undefined, 'antigravity-acp')
    await cancelInteraction.connection.start(cwd)
    const cancelling = cancelInteraction.connection.send(input)
    const interactionReq = await waitForApproval(cancelInteraction.events)
    toolApprovalRegistry.dispatch(interactionReq.request.approvalId, { approved: false })
    await cancelling
    expect(parseJsonOutcome(cancelInteraction.text())).toEqual({ outcome: { outcome: 'cancelled' } })
    await cancelInteraction.closeAndDrain()
  })

  it('maps Codex interactive approval options to unified decisions and honors permissions scope', async () => {
    const { connection, events, text, closeAndDrain } = create('codex', 'codex-interactive-approvals')
    await connection.start(cwd)
    const sending = connection.send(input)

    const cmdReq = await waitForApproval(events, 0)
    const cmdOptions = ToolApprovalPromptSchema.parse(cmdReq.request.providerMetadata?.cherry?.approval).options
    expect(cmdOptions.map((option) => option.decision)).toEqual([
      'accept',
      'acceptForSession',
      'acceptAlways',
      'acceptAlways',
      'decline',
      'decline',
      'cancel'
    ])
    const execPolicyOption = cmdOptions.find((option) => option.name.startsWith('Always allow: git status'))
    if (!execPolicyOption) throw new Error('Missing execpolicy option')
    toolApprovalRegistry.dispatch(cmdReq.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: execPolicyOption.optionId }
    })

    const perm1Req = await waitForApproval(events, 1)
    expect(ToolApprovalPromptSchema.parse(perm1Req.request.providerMetadata?.cherry?.approval).options).toEqual([
      { optionId: 'accept', decision: 'accept', label: 'allow', name: 'Allow' },
      { optionId: 'acceptForSession', decision: 'acceptForSession', label: 'allow_session', name: 'Allow for session' },
      { optionId: 'decline', decision: 'decline', label: 'deny', name: 'Deny' }
    ])
    toolApprovalRegistry.dispatch(perm1Req.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'acceptForSession' }
    })

    const perm2Req = await waitForApproval(events, 2)
    toolApprovalRegistry.dispatch(perm2Req.request.approvalId, {
      approved: false,
      updatedInput: { localPermissionOption: 'decline' }
    })

    await sending
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'turn-complete' })))
    expect(JSON.parse(text())).toEqual({
      cmd: { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } } },
      p1: { permissions: { fileSystem: { read: null, write: [cwd] } }, scope: 'session' },
      p2: { permissions: {}, scope: 'turn' }
    })
    await closeAndDrain()
  })

  async function createInlineAcp(name: string, scriptBody: string, presetId?: string) {
    const scriptPath = path.join(cwd, `${name}.mjs`)
    await writeFile(
      scriptPath,
      [
        "import fs from 'node:fs'",
        "import path from 'node:path'",
        "import { createInterface } from 'node:readline'",
        'const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n")',
        'const reply = (id, result) => send({ id, result })',
        'const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } })',
        'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })',
        'let seq = 0',
        'const pending = new Map()',
        'const requestClient = (method, params) => new Promise((resolve) => {',
        '  const id = `srv-${++seq}`',
        '  pending.set(id, resolve)',
        '  send({ id, method, params })',
        '})',
        scriptBody,
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return',
        '  const msg = JSON.parse(line)',
        '  if (msg.id !== undefined && pending.has(msg.id)) {',
        '    const resolve = pending.get(msg.id)',
        '    pending.delete(msg.id)',
        '    resolve(msg)',
        '    return',
        '  }',
        '  handleMessage(msg)',
        '})'
      ].join('\n')
    )
    const config: LocalAgentConfiguration = {
      presetId,
      enabled: true,
      executableOverride: process.execPath,
      args: [scriptPath],
      env: {}
    }
    const launch = localLaunch(config)
    const connection = new AcpConnection('session', 'agent', launch.config, launch.target, false)
    connections.push(connection)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()
    return {
      connection,
      events,
      closeAndDrain: async () => {
        await connection.close()
        await drained
      }
    }
  }

  it.each([
    [
      'deepagents',
      { title: 'Writing file', kind: 'edit', input: { file_path: '/repo/a.ts', content: 'after' } },
      { content: [{ type: 'content', content: { type: 'text', text: 'saved' } }] },
      { kind: 'write', filePath: '/repo/a.ts', content: 'after' }
    ],
    [
      'snow',
      { title: 'filesystem-replaceedit' },
      {
        result: JSON.stringify({
          filePath: '/repo/a.ts',
          completeOldContent: 'keep\nold',
          completeNewContent: 'keep\nnew'
        })
      },
      { kind: 'edit', filePath: '/repo/a.ts', newStartLine: 1, newString: 'keep\nnew' }
    ],
    [
      'qoder-global',
      {
        title: 'Edit a.ts',
        kind: 'edit',
        rawInput: { file_path: '/repo/a.ts', content: 'after' },
        content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'before', newText: 'after' }]
      },
      { content: [{ type: 'content', content: { type: 'text', text: 'saved' } }] },
      { kind: 'write', filePath: '/repo/a.ts', hunks: [{ oldString: 'before', newString: 'after' }] }
    ]
  ] as const)(
    'retains %s file evidence through SDK parsing and completion',
    async (preset, initial, completed, expected) => {
      const { connection, events, closeAndDrain } = await createInlineAcp(
        'file-evidence',
        `
      function handleMessage({ id, method }) {
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's1' })
        if (method !== 'session/prompt') return
        update('s1', {sessionUpdate:'tool_call',toolCallId:'file',status:'pending',...${JSON.stringify(initial)}})
        update('s1', {sessionUpdate:'tool_call_update',toolCallId:'file',status:'completed',...${JSON.stringify(completed)}})
        reply(id, {stopReason:'end_turn'})
      }
      `,
        preset
      )
      await connection.start(cwd)
      await connection.send(input)
      await closeAndDrain()
      expect(
        observedParts(events).find((part) => part.type === 'dynamic-tool' && part.state === 'output-available')
      ).toMatchObject({ callProviderMetadata: { cherry: { canonicalTool: expected } } })
    }
  )

  it.each(['opencode', 'kilo'])('keeps completed %s write diffs alongside the native receipt', async (preset) => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'write-evidence',
      `
      function handleMessage({ id, method }) {
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's1' })
        if (method !== 'session/prompt') return
        for (const [toolCallId, oldText] of [['create', null], ['overwrite', 'before']]) {
          update('s1', {
            sessionUpdate: 'tool_call', toolCallId, title: 'write', kind: 'edit', status: 'in_progress',
            rawInput: { filePath: 'a.ts', content: 'requested' }
          })
          update('s1', {
            sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: 'saved',
            content: [{ type: 'diff', path: 'a.ts', oldText, newText: 'written' }]
          })
        }
        reply(id, { stopReason: 'end_turn' })
      }
      `,
      preset
    )
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()
    const parts = observedParts(events).filter(
      (part) => part.type === 'dynamic-tool' && part.state === 'output-available'
    )
    for (const [toolCallId, evidence] of [
      ['create', { created: true }],
      ['overwrite', { hunks: [{ oldString: 'before', newString: 'written' }] }]
    ] as const) {
      expect(parts.find((part) => part.type === 'dynamic-tool' && part.toolCallId === toolCallId)).toMatchObject({
        output: 'saved',
        callProviderMetadata: {
          cherry: { canonicalTool: { kind: 'write', filePath: 'a.ts', content: 'written', ...evidence } }
        }
      })
    }
  })

  it('prompts when an ACP list request changes to delegation before approval', async () => {
    const lease = vi.spyOn(subagentBridge, 'acquireLocalAgentSubagentLease').mockResolvedValue({
      url: 'http://127.0.0.1:48889/mcp/session',
      token: 'test',
      headers: { Authorization: 'Bearer test' },
      dispose: async () => {}
    })
    try {
      const { connection, events, closeAndDrain } = await createInlineAcp(
        'delegation-permission',
        `
        async function handleMessage({ id, method }) {
          if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
          if (method === 'session/new') return reply(id, { sessionId: 's1' })
          if (method !== 'session/prompt') return
          const tool = { toolCallId: 'mcp-1', title: 'call_mcp_tool', name: 'call_mcp_tool', kind: 'other' }
          update('s1', { ...tool, sessionUpdate: 'tool_call', status: 'pending',
            rawInput: { ServerName: 'cherry-subagents', ToolName: 'agent_list' } })
          await requestClient('session/request_permission', {
            sessionId: 's1',
            toolCall: { ...tool, rawInput: { ServerName: 'cherry-subagents', ToolName: 'agent_delegate' } },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                      { optionId: 'deny', name: 'Deny', kind: 'reject_once' }]
          })
          reply(id, { stopReason: 'end_turn' })
        }`,
        'antigravity-acp'
      )
      await connection.start(cwd)
      const sending = connection.send(input)
      const approval = await waitForApproval(events)
      toolApprovalRegistry.dispatch(approval.request.approvalId, { approved: false })
      await sending
      await closeAndDrain()
    } finally {
      lease.mockRestore()
    }
  })

  it('merges permission toolCall into toolInputs/timeline and preserves content diffs alongside rawOutput', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'perm-merge',
      `
      function handleMessage(msg) {
        const { id, method, params } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's1' })
        if (method === 'session/prompt') {
          void (async () => {
            update('s1', {
              sessionUpdate: 'tool_call',
              toolCallId: 'edit-1',
              title: 'Edit file',
              kind: 'edit',
              status: 'pending',
              rawInput: { path: 'a.txt' }
            })
            await requestClient('session/request_permission', {
              sessionId: 's1',
              toolCall: {
                toolCallId: 'edit-1',
                title: null,
                rawInput: { path: 'a.txt', line: 3 },
                locations: [{ path: '/tmp/a.txt', line: 3 }],
                content: [{ type: 'diff', path: '/tmp/a.txt', oldText: 'a', newText: 'b' }]
              },
              options: [
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
              ]
            })
            update('s1', {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'edit-1',
              status: 'completed',
              rawOutput: 'saved'
            })
            reply(id, { stopReason: 'end_turn' })
          })()
        }
      }
      `
    )
    await connection.start(cwd)
    const sending = connection.send(input)
    const approval = await waitForApproval(events)
    toolApprovalRegistry.dispatch(approval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'allow' }
    })
    await sending
    await closeAndDrain()

    const parts = observedParts(events)
    expect(parts).toContainEqual(
      expect.objectContaining({
        type: 'dynamic-tool',
        toolCallId: 'edit-1',
        state: 'input-available',
        input: { path: 'a.txt', line: 3 },
        callProviderMetadata: {
          cherry: expect.objectContaining({
            canonicalTool: {
              kind: 'edit',
              title: 'Edit file',
              rawName: 'Edit file',
              status: 'pending',
              filePath: '/tmp/a.txt',
              oldString: 'a',
              newString: 'b',
              output: [{ type: 'diff', path: '/tmp/a.txt', oldText: 'a', newText: 'b' }]
            }
          })
        }
      })
    )

    const completed = parts.findLast((part) => part.type === 'dynamic-tool' && part.state === 'output-available')
    expect(completed).toMatchObject({
      toolCallId: 'edit-1',
      output: 'saved',
      input: { path: 'a.txt', line: 3 },
      callProviderMetadata: {
        cherry: expect.objectContaining({
          canonicalTool: {
            kind: 'edit',
            title: 'Edit file',
            rawName: 'Edit file',
            status: 'completed',
            filePath: '/tmp/a.txt',
            oldString: 'a',
            newString: 'b'
          }
        })
      }
    })
  })

  it('resolves relative fs read/write paths against cwd, guards line/limit slicing, and creates parent directories', async () => {
    await writeFile(path.join(cwd, 'note.txt'), 'line1\nline2\nline3')
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'fs-cwd-guard',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's1' })
        if (method === 'session/prompt') {
          void (async () => {
            const r1 = await requestClient('fs/read_text_file', { sessionId: 's1', path: 'note.txt', line: 0, limit: 2 })
            const r1Valid = await requestClient('fs/read_text_file', {
              sessionId: 's1',
              path: 'note.txt',
              line: 1,
              limit: 2
            })
            const r2 = await requestClient('fs/read_text_file', { sessionId: 's1', path: 'note.txt', line: 2, limit: 0 })
            await requestClient('fs/write_text_file', {
              sessionId: 's1',
              path: 'nested/dir/out.txt',
              content: (r1.error ? 'err:' + r1.error.code : 'unexpected') + '|' + r1Valid.result.content + '|' + r2.result.content
            })
            await requestClient('session/request_permission', {
              sessionId: 's1',
              toolCall: {
                toolCallId: 'w1',
                kind: 'edit',
                content: [{ type: 'diff', path: 'preapproved.txt', newText: 'ok' }]
              },
              options: [
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
              ]
            })
            await requestClient('fs/write_text_file', {
              sessionId: 's1',
              path: 'preapproved.txt',
              content: 'ok'
            })
            reply(id, { stopReason: 'end_turn' })
          })()
        }
      }
      `
    )
    await connection.start(cwd)
    const sending = connection.send(input)
    const writeApproval = await waitForApproval(events, 0)
    expect(writeApproval.request.toolName).toBe('Write')
    toolApprovalRegistry.dispatch(writeApproval.request.approvalId, { approved: true })
    const permApproval = await waitForApproval(events, 1)
    toolApprovalRegistry.dispatch(permApproval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'allow' }
    })
    await sending
    await closeAndDrain()

    expect(events.filter((event) => event.type === 'tool-approval-request')).toHaveLength(2)
    expect(await readFile(path.join(cwd, 'nested/dir/out.txt'), 'utf8')).toBe('err:-32602|line1\nline2|')
    expect(await readFile(path.join(cwd, 'preapproved.txt'), 'utf8')).toBe('ok')
  })

  it('invalidates context usage when activeModel changes and assigns monotonic revisions', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'usage-model-switch',
      `
      let turn = 0
      const modelOptions = (currentValue) => [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          category: 'model',
          currentValue,
          options: [
            { value: 'model-a', name: 'Model A' },
            { value: 'model-b', name: 'Model B' }
          ]
        }
      ]
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's1', configOptions: modelOptions('model-a') })
        if (method === 'session/prompt') {
          turn++
          if (turn === 1) {
            update('s1', { sessionUpdate: 'usage_update', used: 50, size: 100 })
          } else if (turn === 2) {
            update('s1', { sessionUpdate: 'config_option_update', configOptions: modelOptions('model-b') })
          } else if (turn === 3) {
            update('s1', { sessionUpdate: 'usage_update', used: 25, size: 200 })
          }
          return reply(id, { stopReason: 'end_turn' })
        }
      }
      `
    )
    await connection.start(cwd)
    await connection.send(input)
    await connection.send(input)
    await connection.send(input)
    await closeAndDrain()

    const contextEvents = events.filter((event) => event.type === 'context-usage')
    expect(contextEvents).toEqual([
      {
        type: 'context-usage',
        result: {
          status: 'confirmed',
          value: {
            model: 'model-a',
            revision: '1',
            contextWindow: 100,
            basis: 'current-context',
            used: { tokens: 50, precision: 'reported' }
          }
        }
      },
      {
        type: 'context-usage',
        result: expect.objectContaining({ status: 'unknown' })
      },
      {
        type: 'context-usage',
        result: {
          status: 'unsupported',
          error: expect.objectContaining({ code: 'unsupported' })
        }
      },
      {
        type: 'context-usage',
        result: {
          status: 'confirmed',
          value: {
            model: 'model-b',
            revision: '2',
            contextWindow: 200,
            basis: 'current-context',
            used: { tokens: 25, precision: 'reported' }
          }
        }
      }
    ])
  })

  it('merges requestPermission and tool_call_update in receive order without overwriting mid-approval updates', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'permission-merge-order',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's1' })
        if (method === 'session/prompt') {
          void (async () => {
            const approvalPromise = requestClient('session/request_permission', {
              sessionId: 's1',
              toolCall: {
                toolCallId: 't-perm',
                title: 'Edit file',
                kind: 'edit',
                rawInput: { path: 'a.txt' },
                content: [{ type: 'diff', path: 'a.txt', oldText: 'old', newText: 'new' }]
              },
              options: [
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
              ]
            })
            update('s1', {
              sessionUpdate: 'tool_call_update',
              toolCallId: 't-perm',
              status: 'in_progress',
              rawInput: { path: 'b.txt' }
            })
            await approvalPromise
            update('s1', {
              sessionUpdate: 'tool_call_update',
              toolCallId: 't-perm',
              status: 'completed',
              rawOutput: 'done'
            })
            reply(id, { stopReason: 'end_turn' })
          })()
        }
      }
      `
    )
    await connection.start(cwd)
    const sending = connection.send(input)
    const approval = await waitForApproval(events, 0)
    toolApprovalRegistry.dispatch(approval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'allow' }
    })
    await sending
    await closeAndDrain()

    const puts = events
      .filter((e): e is Extract<AgentRuntimeEvent, { type: 'message.parts' }> => e.type === 'message.parts')
      .flatMap((e) => e.changes)
      .filter((c) => c.type === 'put' && c.value.type === 'dynamic-tool')
    const finalPut = puts.at(-1)
    expect(finalPut).toMatchObject({
      type: 'put',
      value: {
        type: 'dynamic-tool',
        toolCallId: 't-perm',
        toolName: 'Tool',
        state: 'output-available',
        output: 'done',
        input: { path: 'b.txt' },
        callProviderMetadata: {
          cherry: expect.objectContaining({
            canonicalTool: expect.objectContaining({
              kind: 'edit',
              title: 'Edit file',
              filePath: 'a.txt'
            })
          })
        }
      }
    })
  })

  it('invalidates context usage when usage_update precedes initial config_option_update model discovery', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'usage-before-model-discovery',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's1' })
        if (method === 'session/prompt') {
          update('s1', { sessionUpdate: 'usage_update', size: 100, used: 30 })
          update('s1', {
            sessionUpdate: 'config_option_update',
            configOptions: [{
              id: 'model',
              category: 'model',
              name: 'Model',
              type: 'select',
              currentValue: 'model-b',
              options: [{ value: 'model-b', name: 'Model B' }]
            }]
          })
          update('s1', { sessionUpdate: 'usage_update', size: 200, used: 40 })
          reply(id, { stopReason: 'end_turn' })
        }
      }
      `
    )
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()

    const usages = events.filter((e) => e.type === 'context-usage')
    expect(usages).toEqual([
      {
        type: 'context-usage',
        result: {
          status: 'confirmed',
          value: {
            model: '',
            revision: '1',
            contextWindow: 100,
            basis: 'current-context',
            used: { tokens: 30, precision: 'reported' }
          }
        }
      },
      {
        type: 'context-usage',
        result: expect.objectContaining({ status: 'unknown' })
      },
      {
        type: 'context-usage',
        result: {
          status: 'confirmed',
          value: {
            model: 'model-b',
            revision: '2',
            contextWindow: 200,
            basis: 'current-context',
            used: { tokens: 40, precision: 'reported' }
          }
        }
      }
    ])
  })

  it('publishes late terminal tool completions arriving after prompt completion', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'late-tool-completion',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's1' })
        if (method === 'session/prompt') {
          update('s1', {
            sessionUpdate: 'tool_call',
            toolCallId: 't-late',
            title: 'Async Job',
            status: 'in_progress'
          })
          reply(id, { stopReason: 'end_turn' })
          setTimeout(() => {
            update('s1', {
              sessionUpdate: 'tool_call_update',
              toolCallId: 't-late',
              status: 'completed',
              rawOutput: 'late result'
            })
          }, 20)
        }
      }
      `
    )
    await connection.start(cwd)
    await connection.send(input)
    await vi.waitFor(() => {
      const late = events
        .filter((e): e is Extract<AgentRuntimeEvent, { type: 'message.parts' }> => e.type === 'message.parts')
        .flatMap((e) => e.changes)
        .find((c) => c.type === 'put' && c.value.type === 'dynamic-tool' && c.value.state === 'output-available')
      expect(late).toBeDefined()
    })
    await closeAndDrain()

    const puts = events
      .filter((e): e is Extract<AgentRuntimeEvent, { type: 'message.parts' }> => e.type === 'message.parts')
      .flatMap((e) => e.changes)
      .filter((c) => c.type === 'put' && c.value.type === 'dynamic-tool' && c.value.toolCallId === 't-late')
    expect(puts.at(-1)).toMatchObject({
      type: 'put',
      value: {
        type: 'dynamic-tool',
        toolCallId: 't-late',
        state: 'output-available',
        output: 'late result'
      }
    })
  })

  it('emits session-info events for title resets and updatedAt', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'session-info-events',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's1' })
        if (method === 'session/prompt') {
          update('s1', { sessionUpdate: 'session_info_update', title: 'Generated' })
          update('s1', { sessionUpdate: 'session_info_update', title: null })
          update('s1', {
            sessionUpdate: 'session_info_update',
            updatedAt: '2026-12-05T00:00:00.000Z'
          })
          reply(id, { stopReason: 'end_turn' })
        }
      }
      `
    )
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()

    expect(events.filter((e) => e.type === 'session-title' || e.type === 'session-info')).toEqual([
      { type: 'session-title', title: 'Generated' },
      { type: 'session-info', title: null },
      { type: 'session-info', updatedAt: '2026-12-05T00:00:00.000Z' }
    ])
  })

  function splitEventsByOwner(events: readonly AgentRuntimeEvent[], toolCallId?: string) {
    const ownedRefs = new Set<string>()
    const rootRefs = new Set<string>()
    for (const event of events) {
      if (event.type !== 'message-projection') continue
      const target = event.toolOwner ? (event.toolOwner.toolCallId === toolCallId ? ownedRefs : undefined) : rootRefs
      if (!target) continue
      for (const message of event.projection.messages) target.add(message.id)
    }
    const filter = (refs: ReadonlySet<string>) => events.filter((event) => !('ref' in event) || refs.has(event.ref.id))
    return {
      rootParts: observedParts(filter(rootRefs)),
      childParts: observedParts(filter(ownedRefs))
    }
  }

  it('tracks concurrent multi-plan updates and removals, routes child callbacks, and isolates child traffic', async () => {
    await writeFile(path.join(cwd, 'child.txt'), 'from-child-fs')
    const { connection, events, closeAndDrain } = create('acp', 'plans-and-subagents')
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()

    const wire = await readWire()
    expect(wire[0].params.clientCapabilities).toMatchObject({ plan: {}, subagents: {} })

    const { rootParts, childParts } = splitEventsByOwner(events, 'delegate-1')
    const plans = rootParts.flatMap((chunk) => (chunk.type === 'data-agent-plan' && 'data' in chunk ? [chunk] : []))
    // plan-a created, plan-b created, plan-a updated in place, plan-b marked removed
    expect(plans).toHaveLength(4)
    expect(plans[0].id).not.toBe(plans[1].id)
    expect(plans[2].id).toBe(plans[0].id)
    expect(plans[2].data).toEqual({
      entries: [{ content: 'Step A', priority: 'high', status: 'completed' }]
    })
    expect(plans[1].data).toEqual({
      markdown: { content: '- Markdown plan', path: path.join(cwd, 'plan.md') }
    })
    expect(plans[3].id).toBe(plans[1].id)
    expect(plans[3].data).toEqual({ removed: true })

    const rootText = rootParts
      .flatMap((part) => (part.type === 'append' && part.kind === 'text' ? [part.text] : []))
      .join('')
    expect(rootText).toBe('turn 1: child-read:from-child-fs|foreign-code:-32602')
    const completedTool = rootParts.findLast(
      (chunk) =>
        chunk.type === 'dynamic-tool' && chunk.toolCallId === 'delegate-1' && chunk.state === 'output-available'
    )
    expect(completedTool).toMatchObject({
      output: [{ type: 'session', sessionId: 'child-session' }],
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'subagent',
            sessionId: 'child-session'
          }
        }
      }
    })

    const childOpenParts = childParts.filter(
      (part): part is Extract<typeof part, { type: 'open' }> => part.type === 'open'
    )
    const directChildTextPartNumbers = new Set(
      childOpenParts.filter((part) => !part.providerMetadata?.cherry?.subagentMessage).map((part) => part.part)
    )
    const childText = childParts
      .flatMap((part) =>
        part.type === 'append' && part.kind === 'text' && directChildTextPartNumbers.has(part.part) ? [part.text] : []
      )
      .join('')
    expect(childText).toBe('CHILD LEAK')
    expect(childParts).toContainEqual(
      expect.objectContaining({
        type: 'open',
        kind: 'text',
        providerMetadata: { cherry: { parentToolCallId: 'delegate-1' } }
      })
    )
    const sessionOpen = childOpenParts.find((part) => Boolean(part.providerMetadata?.cherry?.subagentMessage))
    expect(sessionOpen?.providerMetadata).toEqual({
      cherry: {
        parentToolCallId: 'delegate-1',
        subagentMessage: {
          messageId: 'msg-1',
          direction: 'outgoing',
          senderSessionId: 'native-session',
          recipientSessionId: 'child-session',
          recipientTitle: 'Research helper'
        }
      }
    })
    const sessionAppend = sessionOpen
      ? childParts.find((part) => part.type === 'append' && part.part === sessionOpen.part)
      : undefined
    expect(sessionAppend).toMatchObject({ type: 'append', text: 'SESSION MSG LEAK' })

    const taskSnapshots = events.filter((event) => event.type === 'background-tasks')
    expect(taskSnapshots.at(0)?.tasks).toEqual([
      { id: 'child-session', type: 'subagent', description: 'Research helper' }
    ])
    expect(taskSnapshots.at(-1)?.tasks).toEqual([])
    const taskEvents = events.filter((event) => event.type === 'background-task-event').map((event) => event.data)
    expect(taskEvents[0]).toMatchObject({ status: 'in_progress', taskId: 'child-session', title: 'Research helper' })
    expect(taskEvents.some((item) => item.toolUseId === 'delegate-1' && item.prompt === 'SESSION MSG LEAK')).toBe(true)
    expect(taskEvents.at(-1)).toMatchObject({
      status: 'completed',
      taskId: 'child-session',
      toolUseId: 'delegate-1'
    })
  })

  it('preserves linked sessionId, initialTitle, and merged _meta across tool_call_update overwrites', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'preserve-session-link',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's-root' })
        if (method === 'session/prompt') {
          update('s-root', {
            sessionUpdate: 'tool_call',
            toolCallId: 'sub-1',
            title: 'Agent',
            kind: 'other',
            status: 'in_progress',
            _meta: { initialFlag: true },
            rawInput: { prompt: 'Check module' }
          })
          update('s-root', {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'sub-1',
            title: 'Inspect module',
            content: [{ type: 'session', sessionId: 'child-1' }]
          })
          update('s-root', {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'sub-1',
            status: 'completed',
            _meta: { finished: true },
            content: [{ type: 'content', content: { type: 'text', text: 'Done' } }]
          })
          reply(id, { stopReason: 'end_turn' })
        }
      }
      `
    )
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()

    const completedTool = observedParts(events).findLast(
      (chunk) => chunk.type === 'dynamic-tool' && chunk.toolCallId === 'sub-1' && chunk.state === 'output-available'
    )
    expect(completedTool).toMatchObject({
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'subagent',
            title: 'Inspect module',
            sessionId: 'child-1'
          }
        }
      }
    })
  })

  it('routes buffered subagentUpdate traffic and coalesces mirrored session_message views into detached child flow', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'subagent-flow-and-session-message',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's-root' })
        if (method === 'session/prompt') {
          update('s-root', {
            sessionUpdate: 'subagent_update',
            sessionId: 'child-1',
            title: 'Auditor',
            state: { state: 'running' }
          })
          // Child traffic before ToolCallContent.session arrives must flush after spawn-1 is emitted.
          update('child-1', { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Plan check' } })
          update('child-1', {
            sessionUpdate: 'tool_call',
            toolCallId: 'c-tool-1',
            title: 'Scan files',
            kind: 'search',
            status: 'in_progress'
          })
          update('child-1', {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c-tool-1',
            status: 'completed',
            rawOutput: '2 hits'
          })
          update('child-1', { sessionUpdate: 'usage_update', used: 4200, size: 10000 })
          update('child-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done scanning' } })
          update('s-root', {
            sessionUpdate: 'tool_call',
            toolCallId: 'spawn-1',
            title: 'Run auditor',
            status: 'in_progress',
            content: [{ type: 'session', sessionId: 'child-1' }]
          })
          update('child-1', {
            sessionUpdate: 'session_message',
            messageId: 'cm2',
            senderSessionId: 'child-1',
            recipientSessionId: 's-root',
            recipientMessageId: 'm2'
          })
          update('child-1', {
            sessionUpdate: 'session_message_chunk',
            messageId: 'cm2',
            content: { type: 'text', text: 'Found ' }
          })
          update('child-1', {
            sessionUpdate: 'session_message_chunk',
            messageId: 'cm2',
            content: { type: 'text', text: '2 issues' }
          })
          update('s-root', {
            sessionUpdate: 'session_message',
            messageId: 'm2',
            senderSessionId: 'child-1',
            recipientSessionId: 's-root',
            senderMessageId: 'cm2',
            content: [{ type: 'text', text: 'Found 2 issues' }]
          })
          update('s-root', {
            sessionUpdate: 'session_message_chunk',
            messageId: 'm2',
            content: { type: 'text', text: 'Found 2 issues' }
          })
          update('s-root', { sessionUpdate: 'tool_call_update', toolCallId: 'spawn-1', status: 'completed' })
          update('s-root', {
            sessionUpdate: 'subagent_update',
            sessionId: 'child-1',
            state: { state: 'idle', stopReason: 'end_turn' }
          })
          update('s-root', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Root summary' } })
          reply(id, { stopReason: 'end_turn' })
        }
      }
      `
    )
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()

    const spawnPartIndex = events.findIndex(
      (event) =>
        event.type === 'message.parts' &&
        event.changes.some(
          (change) => change.type === 'put' && 'toolCallId' in change.value && change.value.toolCallId === 'spawn-1'
        )
    )
    const childProjectionIndex = events.findIndex(
      (event) =>
        event.type === 'message-projection' &&
        event.toolOwner?.toolCallId === 'spawn-1' &&
        event.toolOwner.detached === true
    )
    expect(spawnPartIndex).toBeGreaterThan(-1)
    expect(childProjectionIndex).toBeGreaterThan(spawnPartIndex)

    const { rootParts, childParts } = splitEventsByOwner(events, 'spawn-1')
    expect(
      rootParts.flatMap((part) => (part.type === 'append' && part.kind === 'text' ? [part.text] : [])).join('')
    ).toBe('Root summary')

    expect(childParts).toContainEqual(
      expect.objectContaining({
        type: 'open',
        kind: 'reasoning',
        providerMetadata: { cherry: { parentToolCallId: 'spawn-1' } }
      })
    )
    expect(childParts).toContainEqual(
      expect.objectContaining({
        type: 'dynamic-tool',
        toolCallId: 'child-1:c-tool-1',
        state: 'output-available',
        output: '2 hits',
        callProviderMetadata: {
          cherry: expect.objectContaining({ parentToolCallId: 'spawn-1' })
        }
      })
    )
    const childSessionOpensAndCorrects = childParts.filter(
      (part): part is Extract<typeof part, { type: 'open' | 'correct' }> =>
        (part.type === 'open' || part.type === 'correct') && Boolean(part.providerMetadata?.cherry?.subagentMessage)
    )
    const sessionPartNumbers = new Set(childSessionOpensAndCorrects.map((part) => part.part))
    expect(sessionPartNumbers.size).toBe(1)
    expect(
      childParts.flatMap((part) =>
        part.type === 'append' && !sessionPartNumbers.has(part.part) ? [`${part.kind}:${part.text}`] : []
      )
    ).toEqual(['reasoning:Plan check', 'text:Done scanning'])
    expect(childSessionOpensAndCorrects.at(-1)).toMatchObject({
      type: 'correct',
      kind: 'text',
      text: 'Found 2 issues',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'spawn-1',
          subagentMessage: {
            messageId: 'cm2',
            direction: 'incoming',
            senderSessionId: 'child-1',
            senderTitle: 'Auditor',
            recipientSessionId: 's-root'
          }
        }
      }
    })

    const taskEvents = events.filter((event) => event.type === 'background-task-event').map((event) => event.data)
    expect(taskEvents.at(-1)).toMatchObject({
      taskId: 'child-1',
      toolUseId: 'spawn-1',
      title: 'Auditor',
      lastToolName: 'Scan files',
      usage: { totalTokens: 4200 },
      summary: 'Found 2 issues',
      status: 'completed'
    })
  })

  it('publishes unlinked root session_message updates onto the active reply in-place', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'root-session-message',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's-root' })
        if (method === 'session/prompt') {
          update('s-root', {
            sessionUpdate: 'session_message',
            messageId: 'peer-1',
            senderSessionId: 'external-peer',
            recipientSessionId: 's-root'
          })
          update('s-root', {
            sessionUpdate: 'session_message_chunk',
            messageId: 'peer-1',
            content: { type: 'text', text: 'Peer ' }
          })
          update('s-root', {
            sessionUpdate: 'session_message_chunk',
            messageId: 'peer-1',
            content: { type: 'text', text: 'update' }
          })
          reply(id, { stopReason: 'end_turn' })
        }
      }
      `
    )
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()

    const allObserved = observedParts(events)
    const rootSessionUpdates = allObserved.filter(
      (part): part is Extract<typeof part, { type: 'open' | 'correct' }> =>
        (part.type === 'open' || part.type === 'correct') && Boolean(part.providerMetadata?.cherry?.subagentMessage)
    )
    expect(new Set(rootSessionUpdates.map((part) => part.part)).size).toBe(1)
    const rootUpdateOpen = rootSessionUpdates[0]
    expect(rootUpdateOpen).toMatchObject({
      type: 'open',
      kind: 'text',
      providerMetadata: {
        cherry: {
          subagentMessage: {
            messageId: 'peer-1',
            direction: 'incoming',
            senderSessionId: 'external-peer',
            recipientSessionId: 's-root'
          }
        }
      }
    })
    expect('parentToolCallId' in (rootUpdateOpen?.providerMetadata?.cherry ?? {})).toBe(false)
    const rootUpdateText = allObserved
      .flatMap((part) => (part.type === 'append' && part.part === rootUpdateOpen?.part ? [part.text] : []))
      .join('')
    expect(rootUpdateText).toBe('Peer update')
  })

  it('uses announced child and inherited grandchild cwd for terminal/create approval and spawn', async () => {
    const childDir = await mkdtemp(path.join(tmpdir(), 'cherry-acp-child-'))
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'child-terminal-cwd',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's-root' })
        if (method === 'session/prompt') {
          void (async () => {
            update('s-root', {
              sessionUpdate: 'subagent_update',
              sessionId: 'child-1',
              title: 'Child worker',
              cwd: ${JSON.stringify(childDir)},
              state: { state: 'running' }
            })
            update('child-1', {
              sessionUpdate: 'subagent_update',
              sessionId: 'grandchild-1',
              title: 'Grandchild worker',
              state: { state: 'running' }
            })
            const first = await requestClient('terminal/create', {
              sessionId: 'child-1',
              command: process.execPath,
              args: ['-e', 'process.stdout.write(process.cwd())']
            })
            await requestClient('terminal/wait_for_exit', {
              sessionId: 'child-1',
              terminalId: first.result.terminalId
            })
            const firstOut = await requestClient('terminal/output', {
              sessionId: 'child-1',
              terminalId: first.result.terminalId
            })
            await requestClient('terminal/release', {
              sessionId: 'child-1',
              terminalId: first.result.terminalId
            })
            const second = await requestClient('terminal/create', {
              sessionId: 'grandchild-1',
              command: process.execPath,
              args: ['-e', 'process.stdout.write(process.cwd())']
            })
            await requestClient('terminal/wait_for_exit', {
              sessionId: 'grandchild-1',
              terminalId: second.result.terminalId
            })
            const secondOut = await requestClient('terminal/output', {
              sessionId: 'grandchild-1',
              terminalId: second.result.terminalId
            })
            await requestClient('terminal/release', {
              sessionId: 'grandchild-1',
              terminalId: second.result.terminalId
            })
            update('s-root', {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: firstOut.result.output + '|' + secondOut.result.output }
            })
            reply(id, { stopReason: 'end_turn' })
          })()
        }
      }
      `
    )
    try {
      await connection.start(cwd)
      const sending = connection.send(input)
      const firstApproval = await waitForApproval(events, 0)
      expect(firstApproval.request.input).toMatchObject({ cwd: childDir })
      toolApprovalRegistry.dispatch(firstApproval.request.approvalId, { approved: true })

      const secondApproval = await waitForApproval(events, 1)
      expect(secondApproval.request.input).toMatchObject({ cwd: childDir })
      toolApprovalRegistry.dispatch(secondApproval.request.approvalId, { approved: true })

      await sending
      await closeAndDrain()
      const text = observedParts(events)
        .flatMap((part) => (part.type === 'append' && part.kind === 'text' ? [part.text] : []))
        .join('')
      const realChildDir = await realpath(childDir)
      expect(text).toBe(`${realChildDir}|${realChildDir}`)
    } finally {
      await rm(childDir, { recursive: true, force: true })
    }
  })

  it('keeps parent and child permission tool cards collision-free when toolCallIds match', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'permission-id-collision',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's-root' })
        if (method === 'session/prompt') {
          void (async () => {
            update('s-root', {
              sessionUpdate: 'tool_call',
              toolCallId: 'shared-call',
              title: 'Parent tool',
              status: 'in_progress'
            })
            update('s-root', {
              sessionUpdate: 'subagent_update',
              sessionId: 'child-1',
              title: 'Child worker',
              state: { state: 'running' }
            })
            await requestClient('session/request_permission', {
              sessionId: 'child-1',
              toolCall: { toolCallId: 'shared-call', title: 'Child sensitive command' },
              options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }]
            })
            update('s-root', {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'shared-call',
              status: 'completed',
              rawOutput: 'parent-ok'
            })
            reply(id, { stopReason: 'end_turn' })
          })()
        }
      }
      `
    )
    await connection.start(cwd)
    const sending = connection.send(input)
    const { request } = await waitForApproval(events)
    expect(request.toolCallId).not.toBe('shared-call')
    toolApprovalRegistry.dispatch(request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'once' }
    })
    await sending
    await closeAndDrain()

    const parts = observedParts(events).filter((part) => part.type === 'dynamic-tool')
    const parentFinal = parts.filter((part) => part.toolCallId === 'shared-call').at(-1)
    const childFinal = parts.filter((part) => part.toolCallId === request.toolCallId).at(-1)
    expect(parentFinal).toMatchObject({ state: 'output-available', output: 'parent-ok' })
    expect(childFinal).toMatchObject({
      state: 'output-available',
      output: { outcome: 'selected', optionId: 'once' }
    })
  })

  it('routes stopTask to session/cancel only for the targeted cancel-capable ACP subagent', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'subagent-stop-capability',
      `
      let cancelledSessions = []
      let holdPrompt = null
      function handleMessage(msg) {
        const { id, method, params } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's-root' })
        if (method === 'session/cancel') {
          cancelledSessions.push(params.sessionId)
          if (params.sessionId === 'child-stoppable') {
            update('s-root', {
              sessionUpdate: 'subagent_update',
              sessionId: 'child-stoppable',
              state: { state: 'idle', stopReason: 'cancelled' }
            })
            if (holdPrompt) {
              update('s-root', {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: cancelledSessions.join(',') }
              })
              reply(holdPrompt, { stopReason: 'end_turn' })
              holdPrompt = null
            }
          }
        }
        if (method === 'session/prompt') {
          holdPrompt = id
          update('s-root', {
            sessionUpdate: 'subagent_update',
            sessionId: 'child-stoppable',
            title: 'Stoppable Child',
            capabilities: { cancel: {} },
            state: { state: 'running' }
          })
          update('s-root', {
            sessionUpdate: 'subagent_update',
            sessionId: 'child-plain',
            title: 'Plain Child',
            state: { state: 'running' }
          })
        }
      }
      `
    )
    await connection.start(cwd)
    const sending = connection.send(input)
    await vi.waitFor(() => {
      const taskEvents = events.filter((event) => event.type === 'background-task-event').map((event) => event.data)
      expect(taskEvents.some((item) => item.taskId === 'child-stoppable' && item.canStop === true)).toBe(true)
      expect(taskEvents.some((item) => item.taskId === 'child-plain' && item.canStop === false)).toBe(true)
    })

    expect(await connection.stopTask('child-plain')).toBe(false)
    expect(await connection.stopTask('child-stoppable')).toBe(true)
    await sending
    await closeAndDrain()

    const text = observedParts(events)
      .flatMap((part) => (part.type === 'append' && part.kind === 'text' ? [part.text] : []))
      .join('')
    expect(text).toBe('child-stoppable')
  })

  it('drops historical cancel capabilities replayed on session/load until a live grant arrives', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'subagent-replay-cancel-cap',
      `
      let cancelled = []
      let promptCount = 0
      let holdPrompt = null
      function handleMessage(msg) {
        const { id, method, params } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } })
        if (method === 'session/load') {
          update('s-root', {
            sessionUpdate: 'subagent_update',
            sessionId: 'child-hist',
            title: 'Historical Stoppable',
            capabilities: { cancel: {} },
            state: { state: 'running' }
          })
          return reply(id, {})
        }
        if (method === 'session/cancel') {
          cancelled.push(params.sessionId)
          if (params.sessionId === 'child-hist' && holdPrompt) {
            update('s-root', {
              sessionUpdate: 'subagent_update',
              sessionId: 'child-hist',
              state: { state: 'idle', stopReason: 'cancelled' }
            })
            reply(holdPrompt, { stopReason: 'end_turn' })
            holdPrompt = null
          }
        }
        if (method === 'session/prompt') {
          promptCount++
          if (promptCount === 1) {
            update('s-root', {
              sessionUpdate: 'subagent_update',
              sessionId: 'child-hist',
              state: { state: 'running' }
            })
            return reply(id, { stopReason: 'end_turn' })
          }
          holdPrompt = id
          update('s-root', {
            sessionUpdate: 'subagent_update',
            sessionId: 'child-hist',
            capabilities: { cancel: {} }
          })
        }
      }
      `
    )
    await connection.start(cwd, 's-root')
    expect(await connection.stopTask('child-hist')).toBe(false)

    await connection.send(input)
    await vi.waitFor(() => {
      const taskEvents = events.filter((event) => event.type === 'background-task-event').map((event) => event.data)
      expect(taskEvents.some((item) => item.taskId === 'child-hist' && item.canStop === false)).toBe(true)
    })
    expect(await connection.stopTask('child-hist')).toBe(false)

    const secondTurn = connection.send(input)
    await vi.waitFor(() => {
      const taskEvents = events.filter((event) => event.type === 'background-task-event').map((event) => event.data)
      expect(taskEvents.some((item) => item.taskId === 'child-hist' && item.canStop === true)).toBe(true)
    })
    expect(await connection.stopTask('child-hist')).toBe(true)
    await secondTurn
    await closeAndDrain()
  })

  it('exposes an ACP child waiting for input in the background snapshot', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'subagent-needs-action',
      `
      function handleMessage({ id, method }) {
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's-root' })
        if (method === 'session/prompt') {
          update('s-root', {
            sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'requires_action' }
          })
          return reply(id, { stopReason: 'end_turn' })
        }
      }
      `
    )
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()
    expect(events.filter((event) => event.type === 'background-tasks').flatMap((event) => event.tasks)).toContainEqual(
      expect.objectContaining({ id: 'child', type: 'subagent', requiresAction: true })
    )
  })

  it('republishes background-task-event when a running subagent gains or loses cancel capability without a state update', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'subagent-capability-transition',
      `
      let promptCount = 0
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's-root' })
        if (method === 'session/prompt') {
          promptCount++
          if (promptCount === 1) {
            update('s-root', {
              sessionUpdate: 'subagent_update',
              sessionId: 'child-dyn',
              title: 'Dynamic Child',
              state: { state: 'running' }
            })
          } else if (promptCount === 2) {
            update('s-root', {
              sessionUpdate: 'subagent_update',
              sessionId: 'child-dyn',
              capabilities: { cancel: {} }
            })
          } else {
            update('s-root', {
              sessionUpdate: 'subagent_update',
              sessionId: 'child-dyn',
              capabilities: {}
            })
          }
          return reply(id, { stopReason: 'end_turn' })
        }
      }
      `
    )
    await connection.start(cwd)
    await connection.send(input)
    await connection.send(input)
    await connection.send(input)
    await closeAndDrain()

    const childEvents = events
      .filter(
        (event): event is Extract<AgentRuntimeEvent, { type: 'background-task-event' }> =>
          event.type === 'background-task-event'
      )
      .filter((event) => event.data.taskId === 'child-dyn')
      .map((event) => ({ event: event.data.event, canStop: event.data.canStop }))
    expect(childEvents).toEqual([
      { event: 'started', canStop: false },
      { event: 'updated', canStop: true },
      { event: 'updated', canStop: false }
    ])
    expect(await connection.stopTask('child-dyn')).toBe(false)
  })

  it('publishes detached execute lateTools in background-tasks / background-work-state and clears them upon completion', async () => {
    const scriptPath = path.join(cwd, 'detached-bg-tool.mjs')
    await writeFile(
      scriptPath,
      [
        "import { createInterface } from 'node:readline'",
        'const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n")',
        'const reply = (id, result) => send({ id, result })',
        'const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } })',
        'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })',
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return',
        '  const msg = JSON.parse(line)',
        "  if (msg.method === 'initialize') return reply(msg.id, { protocolVersion: 1, agentCapabilities: {} })",
        "  if (msg.method === 'session/new') return reply(msg.id, { sessionId: 's-bg' })",
        "  if (msg.method === 'session/prompt') {",
        "    update('s-bg', {",
        "      sessionUpdate: 'tool_call',",
        "      toolCallId: 'bg-exec-1',",
        "      name: 'run_command',",
        "      kind: 'execute',",
        "      title: 'sleep 10',",
        "      status: 'in_progress'",
        '    })',
        "    update('s-bg', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started bg' } })",
        "    reply(msg.id, { stopReason: 'end_turn' })",
        '    setTimeout(() => {',
        "      update('s-bg', {",
        "        sessionUpdate: 'tool_call_update',",
        "        toolCallId: 'bg-exec-1',",
        "        status: 'completed',",
        "        rawOutput: { output: 'DONE' }",
        '      })',
        "      update('s-bg', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Followup reply' } })",
        '    }, 40)',
        '  }',
        '})'
      ].join('\n')
    )
    const launch = localLaunch({
      presetId: 'command-code',
      enabled: true,
      executableOverride: process.execPath,
      args: [scriptPath],
      env: {}
    })
    const connection = new AcpConnection('session', 'agent', launch.config, launch.target, false)
    connections.push(connection)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()

    try {
      await connection.start(cwd)
      await connection.send(input)

      await vi.waitFor(() => {
        expect(events).toContainEqual({
          type: 'background-tasks',
          tasks: [{ id: 'bg-exec-1', type: 'local_bash', description: 'sleep 10', toolCallId: 'bg-exec-1' }]
        })
        expect(events).toContainEqual({
          type: 'background-task-event',
          data: {
            event: 'started',
            taskId: 'bg-exec-1',
            toolUseId: 'bg-exec-1',
            taskType: 'local_bash',
            title: 'sleep 10',
            activeText: 'sleep 10',
            status: 'in_progress',
            isBackgrounded: true,
            canStop: false
          }
        })
        expect(events).toContainEqual({
          type: 'background-work-state',
          active: true,
          awaitingReply: false
        })
        expect(events).toContainEqual({
          type: 'autonomous-turn-state',
          state: 'started',
          origin: { kind: 'native-turn' }
        })
      })

      await vi.waitFor(() => {
        expect(events.filter((e) => e.type === 'background-tasks').at(-1)).toEqual({
          type: 'background-tasks',
          tasks: []
        })
        expect(events).toContainEqual({
          type: 'background-task-event',
          data: {
            event: 'notification',
            taskId: 'bg-exec-1',
            toolUseId: 'bg-exec-1',
            taskType: 'local_bash',
            title: 'sleep 10',
            status: 'completed',
            isBackgrounded: true,
            canStop: false
          }
        })
        expect(events.filter((e) => e.type === 'background-work-state').at(-1)).toEqual({
          type: 'background-work-state',
          active: false,
          awaitingReply: false
        })
      })
    } finally {
      await connection.close()
      await drained
    }
  })

  it('tracks still-running host ACP terminals after tool/turn completion until exit or release', async () => {
    const scriptPath = path.join(cwd, 'detached-host-terminal.mjs')
    await writeFile(
      scriptPath,
      [
        "import { createInterface } from 'node:readline'",
        'let nextId = 1',
        'let terminalId',
        'const pending = new Map()',
        'const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n")',
        'const reply = (id, result) => send({ id, result })',
        'const request = (method, params) => new Promise((resolve) => { const id = "r-" + nextId++; pending.set(id, resolve); send({ id, method, params }) })',
        'const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } })',
        'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })',
        "rl.on('line', async (line) => {",
        '  if (!line.trim()) return',
        '  const msg = JSON.parse(line)',
        '  if (msg.id && pending.has(msg.id)) { const res = pending.get(msg.id); pending.delete(msg.id); return res(msg.result) }',
        "  if (msg.method === 'initialize') return reply(msg.id, { protocolVersion: 1, agentCapabilities: {} })",
        "  if (msg.method === 'session/new') return reply(msg.id, { sessionId: 's-term', modes: { currentModeId: 'bypassPermissions', availableModes: [{ id: 'bypassPermissions', name: 'Bypass' }] } })",
        "  if (msg.method === 'session/prompt') {",
        "    if (msg.params?.prompt?.[0]?.text === 'Turn 2') {",
        "      update('s-term', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Ok 2' } })",
        "      reply(msg.id, { stopReason: 'end_turn' })",
        '      return',
        '    }',
        "    const created = await request('terminal/create', { sessionId: 's-term', command: process.execPath, args: ['-e', 'setTimeout(() => process.exit(0), 260)'] })",
        '    terminalId = created.terminalId',
        "    update('s-term', { sessionUpdate: 'tool_call', toolCallId: 'tool-bash-1', kind: 'execute', title: 'Bash', status: 'in_progress' })",
        "    update('s-term', { sessionUpdate: 'tool_call_update', toolCallId: 'tool-bash-1', status: 'completed', content: [{ type: 'terminal', terminalId }] })",
        '    setTimeout(() => {',
        "      reply(msg.id, { stopReason: 'end_turn' })",
        '    }, 40)',
        '  }',
        '})'
      ].join('\n')
    )
    const launch = localLaunch({
      presetId: 'codebuddy-code',
      enabled: true,
      executableOverride: process.execPath,
      args: [scriptPath],
      env: {}
    })
    const connection = new AcpConnection('session', 'agent', launch.config, launch.target, false)
    connections.push(connection)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()

    try {
      await connection.start(cwd)
      await connection.send(input)

      await vi.waitFor(() => {
        const bg = events.find(
          (e): e is Extract<AgentRuntimeEvent, { type: 'background-tasks' }> =>
            e.type === 'background-tasks' && e.tasks.length === 1
        )
        expect(bg?.tasks[0]).toMatchObject({ type: 'local_bash', toolCallId: 'tool-bash-1' })
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'background-task-event',
            data: expect.objectContaining({
              event: 'started',
              toolUseId: 'tool-bash-1',
              taskType: 'local_bash',
              status: 'in_progress',
              isBackgrounded: true
            })
          })
        )
        expect(events).toContainEqual({ type: 'background-work-state', active: true, awaitingReply: false })
      })

      await connection.send({
        message: { id: 'fixture-input-2', data: { parts: [{ type: 'text', text: 'Turn 2' }] } }
      } as AgentRuntimeUserInput)

      await vi.waitFor(() => {
        expect(events.filter((e) => e.type === 'background-tasks').at(-1)).toEqual({
          type: 'background-tasks',
          tasks: []
        })
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'background-task-event',
            data: expect.objectContaining({
              event: 'notification',
              toolUseId: 'tool-bash-1',
              taskType: 'local_bash',
              status: 'completed',
              isBackgrounded: true
            })
          })
        )
        expect(events.filter((e) => e.type === 'background-work-state').at(-1)).toEqual({
          type: 'background-work-state',
          active: false,
          awaitingReply: false
        })
      })

      const startedIndex = events.findIndex(
        (e) => e.type === 'background-task-event' && e.data.event === 'started' && e.data.toolUseId === 'tool-bash-1'
      )
      const firstTurnCompleteIndex = events.findIndex((e) => e.type === 'turn-complete')
      expect(startedIndex).toBeGreaterThanOrEqual(0)
      expect(firstTurnCompleteIndex).toBeGreaterThan(startedIndex)
    } finally {
      await connection.close()
      await drained
    }
  })

  it('stops a detached host ACP terminal task and reports a stopped notification', async () => {
    const scriptPath = path.join(cwd, 'detached-host-terminal-stop.mjs')
    await writeFile(
      scriptPath,
      [
        "import { createInterface } from 'node:readline'",
        'let nextId = 1',
        'const pending = new Map()',
        'const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n")',
        'const reply = (id, result) => send({ id, result })',
        'const request = (method, params) => new Promise((resolve) => { const id = "r-" + nextId++; pending.set(id, resolve); send({ id, method, params }) })',
        'const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } })',
        'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })',
        "rl.on('line', async (line) => {",
        '  if (!line.trim()) return',
        '  const msg = JSON.parse(line)',
        '  if (msg.id && pending.has(msg.id)) { const res = pending.get(msg.id); pending.delete(msg.id); return res(msg.result) }',
        "  if (msg.method === 'initialize') return reply(msg.id, { protocolVersion: 1, agentCapabilities: {} })",
        "  if (msg.method === 'session/new') return reply(msg.id, { sessionId: 's-term-stop', modes: { currentModeId: 'bypassPermissions', availableModes: [{ id: 'bypassPermissions', name: 'Bypass' }] } })",
        "  if (msg.method === 'session/prompt') {",
        "    const created = await request('terminal/create', { sessionId: 's-term-stop', command: process.execPath, args: ['-e', 'setTimeout(() => process.exit(0), 5000)'] })",
        "    update('s-term-stop', { sessionUpdate: 'tool_call', toolCallId: 'tool-bash-stop', kind: 'execute', title: 'Bash', status: 'in_progress' })",
        "    update('s-term-stop', { sessionUpdate: 'tool_call_update', toolCallId: 'tool-bash-stop', status: 'completed', content: [{ type: 'terminal', terminalId: created.terminalId }] })",
        '    setTimeout(() => {',
        "      reply(msg.id, { stopReason: 'end_turn' })",
        '    }, 40)',
        '  }',
        '})'
      ].join('\n')
    )
    const launch = localLaunch({
      presetId: 'codebuddy-code',
      enabled: true,
      executableOverride: process.execPath,
      args: [scriptPath],
      env: {}
    })
    const connection = new AcpConnection('session', 'agent', launch.config, launch.target, false)
    connections.push(connection)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()

    try {
      await connection.start(cwd)
      await connection.send(input)

      let taskId = ''
      await vi.waitFor(() => {
        const bg = events.find(
          (e): e is Extract<AgentRuntimeEvent, { type: 'background-tasks' }> =>
            e.type === 'background-tasks' && e.tasks.length === 1
        )
        expect(bg?.tasks[0]).toMatchObject({ type: 'local_bash', toolCallId: 'tool-bash-stop' })
        taskId = bg?.tasks[0]?.id ?? ''
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'background-task-event',
            data: expect.objectContaining({
              event: 'started',
              taskId,
              toolUseId: 'tool-bash-stop',
              taskType: 'local_bash',
              canStop: true
            })
          })
        )
      })

      expect(await connection.stopTask(taskId)).toBe(true)
      await vi.waitFor(() => {
        expect(events.filter((e) => e.type === 'background-tasks').at(-1)).toEqual({
          type: 'background-tasks',
          tasks: []
        })
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'background-task-event',
            data: expect.objectContaining({
              event: 'notification',
              taskId,
              toolUseId: 'tool-bash-stop',
              taskType: 'local_bash',
              status: 'stopped',
              canStop: false
            })
          })
        )
      })
    } finally {
      await connection.close()
      await drained
    }
  })

  it('preserves authoritative mid-turn harness background task identity and outputFile across turn settle', async () => {
    const scriptPath = path.join(cwd, 'mid-turn-harness-bg.mjs')
    await writeFile(
      scriptPath,
      [
        "import { createInterface } from 'node:readline'",
        'const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n")',
        'const reply = (id, result) => send({ id, result })',
        'const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } })',
        'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })',
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return',
        '  const msg = JSON.parse(line)',
        "  if (msg.method === 'initialize') return reply(msg.id, { protocolVersion: 1, agentCapabilities: {} })",
        "  if (msg.method === 'session/new') return reply(msg.id, { sessionId: 's-mid' })",
        "  if (msg.method === 'session/prompt') {",
        "    update('s-mid', { sessionUpdate: 'tool_call', toolCallId: 'cmd-1', name: 'bash', kind: 'execute', title: 'sleep 10', status: 'in_progress' })",
        "    send({ method: '_x.ai/task_backgrounded', params: { sessionId: 's-mid', update: { sessionUpdate: 'task_backgrounded', tool_call_id: 'cmd-1', task_id: 'grok-task-1', command: 'sleep 10', description: 'Background sleep', output_file: '/tmp/grok-task-1.log' } } })",
        '    setTimeout(() => {',
        "      reply(msg.id, { stopReason: 'end_turn' })",
        '      setTimeout(() => {',
        "        update('s-mid', { sessionUpdate: 'tool_call_update', toolCallId: 'cmd-1', status: 'completed', rawOutput: { output: 'OK' } })",
        "        send({ method: '_x.ai/task_completed', params: { sessionId: 's-mid', update: { sessionUpdate: 'task_completed', task_snapshot: { task_id: 'grok-task-1', completed: true } } } })",
        '      }, 60)',
        '    }, 40)',
        '  }',
        '})'
      ].join('\n')
    )
    const launch = localLaunch({
      presetId: 'grok-build',
      enabled: true,
      executableOverride: process.execPath,
      args: [scriptPath],
      env: {}
    })
    const connection = new AcpConnection('session', 'agent', launch.config, launch.target, false)
    connections.push(connection)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()

    try {
      await connection.start(cwd)
      await connection.send(input)

      await vi.waitFor(() => {
        expect(events.filter((e) => e.type === 'background-tasks').at(-1)).toEqual({
          type: 'background-tasks',
          tasks: []
        })
      })

      const taskEvents = events
        .filter(
          (e): e is Extract<AgentRuntimeEvent, { type: 'background-task-event' }> => e.type === 'background-task-event'
        )
        .map((e) => e.data)
      expect(taskEvents).toEqual([
        {
          event: 'started',
          taskId: 'grok-task-1',
          toolUseId: 'cmd-1',
          taskType: 'local_bash',
          title: 'Background sleep',
          activeText: 'Background sleep',
          outputFile: '/tmp/grok-task-1.log',
          status: 'in_progress',
          isBackgrounded: true,
          canStop: false
        },
        {
          event: 'notification',
          taskId: 'grok-task-1',
          toolUseId: 'cmd-1',
          taskType: 'local_bash',
          title: 'Background sleep',
          outputFile: '/tmp/grok-task-1.log',
          status: 'completed',
          isBackgrounded: true,
          canStop: false
        }
      ])
    } finally {
      await connection.close()
      await drained
    }
  })

  it.each([undefined, 'native-session'])(
    'applies session nativeModel to Codex thread with resume=%s',
    async (resume) => {
      const { connection, closeAndDrain } = create('codex', 'normal', 'gpt-5.3-codex', 'codex')
      await connection.start(cwd, resume)
      const wire = await readWire()
      expect(
        wire.find((message) => message.method === (resume ? 'thread/resume' : 'thread/start'))?.params
      ).toMatchObject({ model: 'gpt-5.3-codex' })
      await closeAndDrain()
    }
  )

  it('applies ACP native model on fresh start and on resume when activeModel is unreported', async () => {
    const first = create('acp', 'normal', 'fixture-model')
    await first.connection.start(cwd)
    expect(
      (await readWire())
        .filter((message) => message.method === 'session/set_config_option')
        .map((message) => message.params.value)
    ).toEqual(['fixture-model'])
    await first.closeAndDrain()

    const resumed = create('acp', 'legacy-models-no-active', 'legacy-model')
    await resumed.connection.start(cwd, 'native-session')
    expect(
      (await readWire())
        .filter((message) => message.method === 'session/set_model')
        .map((message) => message.params.modelId)
    ).toEqual(['legacy-model'])
    await resumed.closeAndDrain()
  })

  it.each([undefined, 'native-session'])(
    'applies session gateway override for DeepSeek Harness ACP with resume=%s',
    async (resume) => {
      const patchPath = path.join(cwd, 'session-gateway.patch.yml')
      await writeFile(patchPath, '[]')
      const dispose = vi.fn(async () => {})
      const prepareAgent = vi.fn(async () => ({
        nativeModel: 'legacy-model',
        gateway: { patchPath, env: { CHERRY_DSH_GATEWAY_API_KEY: 'session-key' }, dispose, contextWindow: 64_000 }
      }))
      MockApplicationUtils.setService('DeepSeekHarnessService', { prepareAgent })

      const launch = localLaunch({
        presetId: 'deepseek-harness',
        enabled: true,
        executableOverride: process.execPath,
        args: [fixture, 'acp', 'legacy-models'],
        env: { FIXTURE_LOG: path.join(cwd, 'wire.jsonl') },
        sourceModelViaGateway: true,
        sourceModelId: 'openai::gpt-5'
      })
      const acp = new AcpConnection('dsh-session-override', 'dsh-agent', launch.config, launch.target)
      connections.push(acp)

      await acp.start(cwd, resume)
      expect(prepareAgent).toHaveBeenCalledWith(undefined, { kind: 'cherry', modelId: 'openai::gpt-5' })
      expect(
        (await readWire())
          .filter((message) => message.method === 'session/set_model')
          .map((message) => message.params.modelId)
      ).toEqual(['legacy-model'])

      await acp.close()
      expect(dispose).toHaveBeenCalledTimes(1)
    }
  )

  it('rejects gateway model switches without modelSwitch', async () => {
    const patchPath = path.join(cwd, 'session-gateway-locked.patch.yml')
    await writeFile(patchPath, '[]')
    const wirePath = path.join(cwd, 'locked-wire.jsonl')
    const dispose = vi.fn(async () => {})
    const initialModel = JSON.stringify([DEEPSEEK_HARNESS_GATEWAY_ROUTE, 'openai:gpt-5'])
    const switchModel = JSON.stringify([DEEPSEEK_HARNESS_GATEWAY_ROUTE, 'anthropic:claude-sonnet'])
    const scriptPath = path.join(cwd, 'locked-gateway-acp.cjs')
    await writeFile(
      scriptPath,
      [
        "const { appendFileSync } = require('node:fs')",
        "const { createInterface } = require('node:readline')",
        "const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')",
        `const wirePath = ${JSON.stringify(wirePath)}`,
        `const initialModel = ${JSON.stringify(initialModel)}`,
        `const switchModel = ${JSON.stringify(switchModel)}`,
        'const rl = createInterface({ input: process.stdin })',
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return',
        '  const { id, method, params } = JSON.parse(line)',
        "  appendFileSync(wirePath, JSON.stringify({ method, params }) + '\\n')",
        "  if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })",
        "  if (method === 'session/new') {",
        "    return reply(id, { sessionId: 's1', models: { currentModelId: '', availableModels: [{ modelId: initialModel, name: 'OpenAI GPT-5' }, { modelId: switchModel, name: 'Anthropic Claude Sonnet' }] } })",
        '  }',
        "  if (method === 'session/set_model') return reply(id, {})",
        '})'
      ].join('\n')
    )
    const prepareAgent = vi.fn(async () => ({
      nativeModel: initialModel,
      gateway: { patchPath, env: { CHERRY_DSH_GATEWAY_API_KEY: 'session-key' }, dispose, contextWindow: 64_000 }
    }))
    MockApplicationUtils.setService('DeepSeekHarnessService', { prepareAgent })

    const launch = localLaunch({
      presetId: 'deepseek-harness',
      enabled: true,
      executableOverride: process.execPath,
      args: [scriptPath],
      env: {},
      sourceModelViaGateway: true,
      sourceModelId: 'openai::gpt-5'
    })
    const acp = new AcpConnection('dsh-session-locked', 'dsh-agent', launch.config, launch.target)
    connections.push(acp)

    await acp.start(cwd)
    await expect(acp.selectModel(switchModel)).rejects.toThrow(t('code_cli.model.unsupported'))
    const wire = (await readFile(wirePath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { method: string; params: { modelId?: string } })
    expect(
      wire.filter((message) => message.method === 'session/set_model').map((message) => message.params.modelId)
    ).toEqual([initialModel])

    await acp.close()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('skips DeepSeek Harness native override only when sessionModelOverride is set so follow-Agent keeps key-rotation refresh', async () => {
    const prepareAgent = vi.fn(async () => ({ nativeModel: 'legacy-model' }))
    MockApplicationUtils.setService('DeepSeekHarnessService', { prepareAgent })

    const followLaunch = localLaunch({
      presetId: 'deepseek-harness',
      enabled: true,
      executableOverride: process.execPath,
      args: [fixture, 'acp', 'legacy-models'],
      env: { FIXTURE_LOG: path.join(cwd, 'wire-follow.jsonl') },
      nativeModel: 'legacy-model'
    })
    const follow = new AcpConnection('dsh-follow', 'dsh-agent', followLaunch.config, followLaunch.target)
    connections.push(follow)
    await follow.start(cwd)
    expect(prepareAgent).toHaveBeenLastCalledWith(undefined, undefined)
    await follow.close()

    const sessionLaunch = localLaunch(
      {
        presetId: 'deepseek-harness',
        enabled: true,
        executableOverride: process.execPath,
        args: [fixture, 'acp', 'legacy-models'],
        env: { FIXTURE_LOG: path.join(cwd, 'wire-override.jsonl') },
        nativeModel: 'legacy-model'
      },
      'test-provider',
      { sessionModelOverride: true }
    )
    const session = new AcpConnection('dsh-override', 'dsh-agent', sessionLaunch.config, sessionLaunch.target)
    connections.push(session)
    await session.start(cwd)
    expect(prepareAgent).toHaveBeenLastCalledWith(undefined, { kind: 'native', modelId: 'legacy-model' })
    await session.close()
  })

  it('restores an explicit session ACP override on resume when activeModel differs while keeping follow-Agent defaults', async () => {
    const explicit = create('acp', 'normal', 'fixture-model', undefined, undefined, false, true)
    await explicit.connection.start(cwd, 'native-session')
    expect(
      (await readWire())
        .filter((message) => message.method === 'session/set_config_option')
        .map((message) => message.params.value)
    ).toEqual(['fixture-model'])
    await explicit.closeAndDrain()

    const beforeFollow = (await readWire()).length
    const follow = create('acp', 'normal', 'fixture-model', undefined, undefined, false, false)
    await follow.connection.start(cwd, 'native-session')
    expect(
      (await readWire()).slice(beforeFollow).filter((message) => message.method === 'session/set_config_option')
    ).toEqual([])
    await follow.closeAndDrain()
  })

  it('does not treat completed status as an AskUserQuestion answer when output is omitted', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'empty-output-single-question',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's-q' })
        if (method === 'session/prompt') {
          update('s-q', {
            sessionUpdate: 'tool_call',
            toolCallId: 'ask-empty',
            title: 'AskUserQuestion',
            name: 'AskUserQuestion',
            kind: 'other',
            status: 'in_progress',
            rawInput: {
              questions: [{ id: 'env', header: 'Env', question: 'Deploy target?', options: [{ label: 'Prod' }] }]
            }
          })
          update('s-q', {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'ask-empty',
            status: 'completed'
          })
          reply(id, { stopReason: 'end_turn' })
        }
      }
      `
    )
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()

    const completedAsk = observedParts(events).findLast(
      (part) => part.type === 'dynamic-tool' && part.toolCallId === 'ask-empty' && part.state === 'output-available'
    )
    expect(completedAsk).toBeDefined()
    if (completedAsk?.type !== 'dynamic-tool') throw new Error('Expected dynamic-tool part')
    const canonical = (completedAsk.callProviderMetadata as { cherry?: { canonicalTool?: Record<string, unknown> } })
      ?.cherry?.canonicalTool
    expect(canonical?.kind).toBe('ask_user_question')
    expect(canonical?.answers).toBeUndefined()
    expect(completedAsk.output).not.toHaveProperty('answers')
  })

  it('retires surplus slots when a session_message is replaced with fewer or zero blocks', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'session-message-shrink',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's-shrink' })
        if (method === 'session/prompt') {
          update('s-shrink', {
            sessionUpdate: 'session_message',
            messageId: 'peer-shrink',
            content: [
              { type: 'text', text: 'initial text' },
              { type: 'image', mimeType: 'image/png', data: 'AQID' }
            ]
          })
          update('s-shrink', {
            sessionUpdate: 'session_message',
            messageId: 'peer-shrink',
            content: [{ type: 'text', text: 'updated text only' }]
          })
          update('s-shrink', {
            sessionUpdate: 'session_message',
            messageId: 'peer-shrink',
            content: []
          })
          reply(id, { stopReason: 'end_turn' })
        }
      }
      `
    )
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()

    const finalParts = finalObservedParts(events)
    expect(finalParts.filter((part) => part.type === 'text' && part.text.trim().length > 0)).toEqual([])
    expect(finalParts.filter((part) => part.type === 'file' && part.url)).toEqual([])
    expect(
      finalParts.some(
        (part) =>
          part.type === 'file' &&
          part.url === '' &&
          (part.providerMetadata as { cherry?: { hidden?: boolean } })?.cherry?.hidden === true
      )
    ).toBe(true)
    expect(
      finalParts.some(
        (part) =>
          part.type === 'text' &&
          part.text === '' &&
          (part.providerMetadata as { cherry?: { hidden?: boolean } })?.cherry?.hidden === true
      )
    ).toBe(true)
  })

  it('keeps ordinary requestPermission out of AskUserQuestion and never falls back to allow_always implicitly', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'ordinary-perm-question-no-implicit-always',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's-perm' })
        if (method === 'session/prompt') {
          void (async () => {
            const first = await requestClient('session/request_permission', {
              sessionId: 's-perm',
              toolCall: {
                toolCallId: 'q-perm-1',
                title: 'Question Tool',
                name: 'question_tool',
                kind: 'other',
                rawInput: {
                  questions: [{ id: 'env', question: 'Deploy?', options: [{ label: 'Prod' }] }]
                }
              },
              options: [
                { optionId: 'always-opt', name: 'Always allow', kind: 'allow_always' },
                { optionId: 'reject-opt', name: 'Reject', kind: 'reject_once' }
              ]
            })
            const second = await requestClient('session/request_permission', {
              sessionId: 's-perm',
              toolCall: {
                toolCallId: 'q-perm-2',
                title: 'Question Tool',
                name: 'question_tool',
                kind: 'other',
                rawInput: {
                  questions: [{ id: 'env', question: 'Deploy?', options: [{ label: 'Prod' }] }]
                }
              },
              options: [
                { optionId: 'always-opt', name: 'Always allow', kind: 'allow_always' },
                { optionId: 'reject-opt', name: 'Reject', kind: 'reject_once' }
              ]
            })
            reply(id, { stopReason: first.outcome?.outcome === 'cancelled' && second.outcome?.outcome ? 'end_turn' : 'refusal' })
          })()
        }
      }
      `
    )
    await connection.start(cwd)
    const sending = connection.send(input)

    const firstApproval = await waitForApproval(events, 0)
    expect(firstApproval.request.toolName).toBe('question_tool')
    expect(
      readCherryCallMeta({ callProviderMetadata: firstApproval.request.providerMetadata })?.approval?.options
    ).toEqual([
      {
        optionId: 'always-opt',
        decision: 'acceptAlways',
        label: 'allow_always',
        name: 'Always allow'
      },
      { optionId: 'reject-opt', decision: 'decline', label: 'deny', name: 'Reject' }
    ])
    // Approving without an explicit localPermissionOption must NOT implicitly select allow_always.
    toolApprovalRegistry.dispatch(firstApproval.request.approvalId, { approved: true })

    // Because no persistent grant was recorded implicitly, the second request still prompts.
    const secondApproval = await waitForApproval(events, 1)
    expect(secondApproval.request.toolName).toBe('question_tool')
    toolApprovalRegistry.dispatch(secondApproval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'always-opt' }
    })

    await sending
    await closeAndDrain()
  })

  it('preserves turnEnded unknown-result metadata on built-in ACP tool calls when turn finishes mid-call', async () => {
    const { connection, events, closeAndDrain } = await createInlineAcp(
      'builtin-acp-turn-ended-unknown-result',
      `
      function handleMessage(msg) {
        const { id, method } = msg
        if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} })
        if (method === 'session/new') return reply(id, { sessionId: 's-turn' })
        if (method === 'session/prompt') {
          update('s-turn', {
            sessionUpdate: 'tool_call',
            toolCallId: 'kb-mid-1',
            title: 'kb_search',
            name: 'mcp__knowledge__kb_search',
            kind: 'search',
            status: 'in_progress',
            rawInput: { query: 'canonical tools' }
          })
          reply(id, { stopReason: 'end_turn' })
        }
      }
      `
    )
    await connection.start(cwd)
    await connection.send(input)
    await closeAndDrain()

    const settledPart = observedParts(events).findLast(
      (chunk) => chunk.type === 'dynamic-tool' && chunk.toolCallId === 'kb-mid-1'
    )
    expect(settledPart).toMatchObject({
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'custom',
            customType: 'cherry:kb_search',
            status: 'in_progress',
            turnEnded: true
          }
        }
      }
    })
  })
})
