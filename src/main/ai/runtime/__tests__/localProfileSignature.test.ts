import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { mcpServerService } from '@data/services/McpServerService'
import { agentDataDirectoryPath } from '@main/ai/agents/agentDataDirectory'
import { skillService } from '@main/ai/skills/SkillService'
import * as builtinAgentPlugins from '@main/services/plugins/builtinAgentPlugins'
import type { AgentEntity } from '@shared/data/api/schemas/agents'

import { computeLocalAgentSignaturesAsync } from '../../agentSession/localContext'
import { LocalConnection } from '../LocalConnection'
import type { AgentRuntimeUserInput } from '../types'

class TestLocalConnection extends LocalConnection {
  async send(_input: AgentRuntimeUserInput): Promise<void> {}
  protected async stop(): Promise<void> {}
  setTestSignatures(signatures: Awaited<ReturnType<typeof computeLocalAgentSignaturesAsync>>) {
    this.setProfileSignatures(signatures)
  }
  getTestCapabilityHost() {
    return this.capabilityHost
  }
}

describe('local profile split signatures and D2 hot-reload', () => {
  let agentsRoot: string

  beforeEach(async () => {
    agentsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-local-sig-'))
    MockApplicationUtils.resetServices()
    vi.spyOn(application, 'getPath').mockImplementation((key: string) =>
      key === 'feature.agents.data' ? agentsRoot : path.join(agentsRoot, key)
    )
    vi.spyOn(mcpServerService, 'findByIdOrName').mockReturnValue(undefined)
    vi.spyOn(skillService, 'listSync').mockReturnValue([])
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    await fs.rm(agentsRoot, { recursive: true, force: true })
  })

  const makeAgent = (overrides: Partial<AgentEntity> = {}): AgentEntity =>
    ({
      id: 'agent-local-1',
      name: 'Local Agent',
      type: 'local',
      instructions: 'Be helpful',
      mcps: [],
      knowledgeBaseIds: [],
      disabledTools: [],
      configuration: { env_vars: { FOO: '1' } },
      ...overrides
    }) as AgentEntity

  it('excludes SOUL.md, USER.md, memory/FACT.md, and disabledTools from signatures while tracking env and instructions', async () => {
    const agent = makeAgent()
    const agentDir = agentDataDirectoryPath(agentsRoot, agent.id)
    await fs.mkdir(path.join(agentDir, 'memory'), { recursive: true })
    await fs.writeFile(path.join(agentDir, 'SOUL.md'), 'initial soul')
    await fs.writeFile(path.join(agentDir, 'USER.md'), 'initial user')
    await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'fact v1')

    const base = await computeLocalAgentSignaturesAsync(agent)

    await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'fact v2 with much more text')
    const afterFact = await computeLocalAgentSignaturesAsync(agent)
    expect(afterFact.launchProfileSignature).toBe(base.launchProfileSignature)
    expect(afterFact.gatewayCapabilitySignature).toBe(base.gatewayCapabilitySignature)

    await fs.writeFile(path.join(agentDir, 'SOUL.md'), 'updated soul content')
    await fs.writeFile(path.join(agentDir, 'USER.md'), 'updated user content')
    const afterPersona = await computeLocalAgentSignaturesAsync(agent)
    expect(afterPersona.launchProfileSignature).toBe(base.launchProfileSignature)
    expect(afterPersona.gatewayCapabilitySignature).toBe(base.gatewayCapabilitySignature)

    const afterDisabled = await computeLocalAgentSignaturesAsync(
      makeAgent({ disabledTools: ['mcp__workspace__memory'] })
    )
    expect(afterDisabled.launchProfileSignature).toBe(base.launchProfileSignature)
    expect(afterDisabled.gatewayCapabilitySignature).toBe(base.gatewayCapabilitySignature)

    const afterEnv = await computeLocalAgentSignaturesAsync(makeAgent({ configuration: { env_vars: { FOO: '2' } } }))
    expect(afterEnv.launchProfileSignature).not.toBe(base.launchProfileSignature)
    expect(afterEnv.gatewayCapabilitySignature).toBe(base.gatewayCapabilitySignature)

    const afterInstructions = await computeLocalAgentSignaturesAsync(makeAgent({ instructions: 'Be terse' }))
    expect(afterInstructions.launchProfileSignature).not.toBe(base.launchProfileSignature)

    const afterKb = await computeLocalAgentSignaturesAsync(makeAgent({ knowledgeBaseIds: ['kb-1'] }))
    expect(afterKb.launchProfileSignature).toBe(base.launchProfileSignature)
    expect(afterKb.gatewayCapabilitySignature).not.toBe(base.gatewayCapabilitySignature)
  })

  it('does not spuriously rebuild a local agent with active browser control gateway', async () => {
    const localAgent = makeAgent({
      id: 'base-local',
      configuration: {}
    })
    vi.spyOn(agentService, 'getAgent').mockReturnValue(localAgent)
    const target = {
      kind: 'new' as const,
      providerId: 'local-backend',
      model: { kind: 'native-default' as const },
      sessionModelOverride: false,
      env: {},
      encryptedEnv: null
    }
    vi.spyOn(agentProviderService, 'getBinding').mockReturnValue({
      runtimeId: 'rt-local-backend',
      enabled: true,
      providerId: 'local-backend',
      browserControl: 'inherit',
      env: {},
      args: [],
      encryptedEnv: null
    })
    vi.spyOn(agentSessionService, 'getLocalModel').mockReturnValue(undefined)

    const connection = new TestLocalConnection(
      'session-1',
      localAgent.id,
      {
        runtimeId: 'rt-local-backend',
        enabled: true,
        providerId: 'local-backend',
        browserControl: 'inherit',
        env: {},
        args: []
      },
      target
    )
    const initial = await computeLocalAgentSignaturesAsync(localAgent)
    expect(initial.skillSignature).toBeTruthy()
    connection.setTestSignatures(initial)

    // Simulate active browser control lease on Base agent.
    vi.spyOn(connection.getTestCapabilityHost(), 'hasGateway', 'get').mockReturnValue(true)

    expect(await connection.reconcile({ headless: false })).toBe('current')
  })

  it('hot-reloads gateway capability changes only when an active SSE subscriber exists, else rebuilds', async () => {
    let currentAgent = makeAgent({ knowledgeBaseIds: [] })
    vi.spyOn(agentService, 'getAgent').mockImplementation(() => currentAgent)
    const target = {
      kind: 'new' as const,
      providerId: 'local-backend',
      model: { kind: 'native-default' as const },
      sessionModelOverride: false,
      env: {},
      encryptedEnv: null
    }
    vi.spyOn(agentProviderService, 'getBinding').mockReturnValue({
      enabled: true,
      providerId: 'local-backend',
      browserControl: 'disabled',
      env: {},
      encryptedEnv: null
    } as ReturnType<typeof agentProviderService.getBinding>)
    vi.spyOn(agentSessionService, 'getLocalModel').mockReturnValue(undefined)

    const connection = new TestLocalConnection(
      'session-2',
      currentAgent.id,
      {
        runtimeId: 'rt-local-backend',
        enabled: true,
        providerId: 'local-backend',
        browserControl: 'disabled',
        env: {},
        args: []
      },
      target
    )
    connection.setTestSignatures(await computeLocalAgentSignaturesAsync(currentAgent))

    const host = connection.getTestCapabilityHost()
    vi.spyOn(host, 'hasGateway', 'get').mockReturnValue(true)
    const notifySpy = vi.spyOn(host, 'notifyToolsChanged').mockResolvedValue(undefined)
    const sseSpy = vi.spyOn(host, 'canHotReloadTools').mockReturnValue(true)

    currentAgent = makeAgent({ knowledgeBaseIds: ['kb-new'] })
    expect(await connection.reconcile({ headless: false })).toBe('current')
    expect(notifySpy).toHaveBeenCalledTimes(1)

    // Without active SSE subscriber, fall back conservatively to rebuild.
    sseSpy.mockReturnValue(false)
    currentAgent = makeAgent({ knowledgeBaseIds: ['kb-new', 'kb-2'] })
    expect(await connection.reconcile({ headless: false })).toBe('rebuild')
    expect(notifySpy).toHaveBeenCalledTimes(1)
  })

  it('refreshes attached skills on skillSignature change with active SSE and ignores ephemeral turn KB selections', async () => {
    let currentAgent = makeAgent({ knowledgeBaseIds: ['kb-1'] })
    vi.spyOn(agentService, 'getAgent').mockImplementation(() => currentAgent)
    const target = {
      kind: 'new' as const,
      providerId: 'local-backend',
      model: { kind: 'native-default' as const },
      sessionModelOverride: false,
      env: {},
      encryptedEnv: null
    }
    vi.spyOn(agentProviderService, 'getBinding').mockReturnValue({
      enabled: true,
      providerId: 'local-backend',
      browserControl: 'disabled',
      env: {},
      encryptedEnv: null
    } as ReturnType<typeof agentProviderService.getBinding>)
    vi.spyOn(agentSessionService, 'getLocalModel').mockReturnValue(undefined)

    const connection = new TestLocalConnection(
      'session-3',
      currentAgent.id,
      {
        runtimeId: 'rt-local-backend',
        enabled: true,
        providerId: 'local-backend',
        browserControl: 'disabled',
        env: {},
        args: []
      },
      target
    )
    connection.setTestSignatures(await computeLocalAgentSignaturesAsync(currentAgent))

    // Ephemeral turn-level KB IDs update live lease scope without triggering rebuild or skill reload (F3/F14).
    const host = connection.getTestCapabilityHost()
    vi.spyOn(host, 'hasGateway', 'get').mockReturnValue(true)
    const skillBridgeSpy = vi.spyOn(host, 'hasSkillBridge', 'get').mockReturnValue(false)
    const notifySpy = vi.spyOn(host, 'notifyToolsChanged').mockResolvedValue(undefined)
    vi.spyOn(host, 'canHotReloadTools').mockReturnValue(true)
    const refreshSpy = vi.spyOn(host, 'refreshSkills')

    expect(await connection.reconcile({ headless: false, knowledgeBaseIds: ['ephemeral-kb'] })).toBe('current')
    expect(notifySpy).not.toHaveBeenCalled()

    // 0 -> >=1 skill change without a mounted SkillsProvider must rebuild instead of dropping the skill.
    vi.spyOn(skillService, 'listSync').mockReturnValue([
      { id: 'skill-1', name: 'Demo', folderName: 'demo', isEnabled: true }
    ] as ReturnType<typeof skillService.listSync>)
    vi.spyOn(skillService, 'list').mockResolvedValue([
      { id: 'skill-1', name: 'Demo', folderName: 'demo', description: '', isEnabled: true }
    ] as Awaited<ReturnType<typeof skillService.list>>)
    vi.spyOn(skillService, 'getInstalledSkillDirectory').mockReturnValue('/tmp/skills/demo')
    currentAgent = makeAgent({ knowledgeBaseIds: ['kb-1'] })
    expect(await connection.reconcile({ headless: false })).toBe('rebuild')
    expect(notifySpy).not.toHaveBeenCalled()

    // When SkillsProvider is already mounted with active SSE, refresh attachedSkills before pushing list_changed.
    skillBridgeSpy.mockReturnValue(true)
    expect(await connection.reconcile({ headless: false })).toBe('current')
    expect(refreshSpy).toHaveBeenCalledTimes(1)
    expect(notifySpy).toHaveBeenCalledTimes(1)
  })

  it('deduplicates turn-injected <attached_skills> updates and emits withdrawal when cleared', async () => {
    const agent = makeAgent()
    const target = {
      kind: 'new' as const,
      providerId: 'local-backend',
      model: { kind: 'native-default' as const },
      sessionModelOverride: false,
      env: {},
      encryptedEnv: null
    }
    const connection = new TestLocalConnection(
      'session-skills-turn',
      agent.id,
      {
        runtimeId: 'rt-local-backend',
        enabled: true,
        providerId: 'local-backend',
        browserControl: 'disabled',
        env: {},
        args: []
      },
      target
    )
    const host = connection.getTestCapabilityHost()
    const committed: string[] = []
    host.configureSkills([], true, {
      onCommitHash: (hash) => committed.push(hash)
    })

    // Empty skills before anything delivered -> silent.
    expect(host.prepareTurnSkillsUpdate()).toBeUndefined()

    host.refreshSkills([
      { id: 's1', name: 'Demo', folderName: 'demo', description: 'Demo skill', directory: '/tmp/demo' }
    ])
    const first = host.prepareTurnSkillsUpdate()
    expect(first?.block).toContain('demo')
    first?.commit()
    expect(committed).toHaveLength(1)

    // Unchanged skills -> deduplicated.
    expect(host.prepareTurnSkillsUpdate()).toBeUndefined()

    // Clearing previously delivered skills emits an explicit withdrawal update.
    host.refreshSkills([])
    const withdrawal = host.prepareTurnSkillsUpdate()
    expect(withdrawal?.block).toContain('No Cherry Studio skills are currently attached')
    withdrawal?.commit()
    expect(committed).toHaveLength(2)
    expect(host.prepareTurnSkillsUpdate()).toBeUndefined()
  })

  it('updates live ephemeral KB selection across consecutive turns and rebuilds only when gateway/tools are absent (F3)', async () => {
    const agent = makeAgent({ knowledgeBaseIds: [] })
    vi.spyOn(agentService, 'getAgent').mockReturnValue(agent)
    const target = {
      kind: 'new' as const,
      providerId: 'local-backend',
      model: { kind: 'native-default' as const },
      sessionModelOverride: false,
      env: {},
      encryptedEnv: null
    }
    vi.spyOn(agentProviderService, 'getBinding').mockReturnValue({
      runtimeId: 'rt-local-backend',
      enabled: true,
      providerId: 'local-backend',
      browserControl: 'disabled',
      env: {},
      args: [],
      encryptedEnv: null
    })
    vi.spyOn(agentSessionService, 'getLocalModel').mockReturnValue(undefined)

    let sseActive = false
    let latestSelectedIds: readonly string[] = []
    const updateSelectedKnowledgeBaseIds = vi.fn(async (ids: readonly string[]) => {
      latestSelectedIds = ids
    })
    const mockLease = {
      serverName: 'cherry_studio' as const,
      leaseId: 'lease-f3',
      url: 'http://127.0.0.1:1/mcp',
      token: 'tok',
      headers: {},
      listApprovedToolNames: async () => [],
      resolveToolDisplayInfo: () => undefined,
      hasActiveSseSubscriber: () => sseActive,
      notifyToolsChanged: async () => {},
      updateSelectedKnowledgeBaseIds,
      dispose: async () => {}
    }
    const issueSessionMcpGateway = vi.fn(async (input: { getSelectedKnowledgeBaseIds?: () => readonly string[] }) => {
      latestSelectedIds = input.getSelectedKnowledgeBaseIds?.() ?? []
      return mockLease
    })
    MockApplicationUtils.setService('ApiGatewayService', { issueSessionMcpGateway })

    // Initially gateway-less connection must rebuild when a turn introduces a KB selection.
    const noGatewayConn = new TestLocalConnection(
      'session-f3-nogw',
      agent.id,
      {
        runtimeId: 'rt-local-backend',
        enabled: true,
        providerId: 'local-backend',
        browserControl: 'disabled',
        env: {},
        args: []
      },
      target
    )
    expect(await noGatewayConn.reconcile({ headless: false, knowledgeBaseIds: ['kb-a'] })).toBe('rebuild')

    // Gateway started with kb-a transitions live to kb-b and then [] with zero restart.
    const conn = new TestLocalConnection(
      'session-f3-live',
      agent.id,
      {
        runtimeId: 'rt-local-backend',
        enabled: true,
        providerId: 'local-backend',
        browserControl: 'disabled',
        env: {},
        args: []
      },
      target
    )
    await conn.getTestCapabilityHost().acquireGateway({
      sessionId: 'session-f3-live',
      agentId: agent.id,
      headless: false,
      signal: new AbortController().signal,
      selectedKnowledgeBaseIds: ['kb-a']
    })
    expect(latestSelectedIds).toEqual(['kb-a'])

    expect(await conn.reconcile({ headless: false, knowledgeBaseIds: ['kb-b'] })).toBe('current')
    expect(updateSelectedKnowledgeBaseIds).toHaveBeenCalledWith(['kb-b'])
    expect(latestSelectedIds).toEqual(['kb-b'])

    expect(await conn.reconcile({ headless: false, knowledgeBaseIds: [] })).toBe('current')
    expect(updateSelectedKnowledgeBaseIds).toHaveBeenCalledWith([])
    expect(latestSelectedIds).toEqual([])

    // Gateway started with [] without SSE must rebuild when kb-c appears; with SSE it hot-reloads.
    const emptyKbConn = new TestLocalConnection(
      'session-f3-empty',
      agent.id,
      {
        runtimeId: 'rt-local-backend',
        enabled: true,
        providerId: 'local-backend',
        browserControl: 'disabled',
        env: {},
        args: []
      },
      target
    )
    await emptyKbConn.getTestCapabilityHost().acquireGateway({
      sessionId: 'session-f3-empty',
      agentId: agent.id,
      headless: false,
      signal: new AbortController().signal,
      selectedKnowledgeBaseIds: []
    })
    sseActive = false
    expect(await emptyKbConn.reconcile({ headless: false, knowledgeBaseIds: ['kb-c'] })).toBe('rebuild')
    sseActive = true
    expect(await emptyKbConn.reconcile({ headless: false, knowledgeBaseIds: ['kb-c'] })).toBe('current')
  })

  it('refreshes FACT.md independently of per-Agent disabledTools and withdraws cleared identity (F4)', async () => {
    const agent = makeAgent({ disabledTools: ['mcp__workspace__memory'] })
    const agentDir = agentDataDirectoryPath(agentsRoot, agent.id)
    await fs.mkdir(path.join(agentDir, 'memory'), { recursive: true })
    await fs.writeFile(path.join(agentDir, 'SOUL.md'), 'Persona v1')
    await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Fact v1')

    const pluginSpy = vi.spyOn(builtinAgentPlugins, 'isPluginToolEnabled').mockReturnValue(true)

    const conn = new TestLocalConnection(
      'session-f4',
      agent.id,
      {
        runtimeId: 'rt-local-backend',
        enabled: true,
        providerId: 'local-backend',
        browserControl: 'disabled',
        env: {},
        args: []
      },
      {
        kind: 'new',
        providerId: 'local-backend',
        model: { kind: 'native-default' },
        sessionModelOverride: false,
        env: {},
        encryptedEnv: null
      }
    )
    const host = conn.getTestCapabilityHost()

    // Per-Agent disabledTools must not suppress FACT.md when global Memory plugin is enabled.
    const first = await host.prepareTurnIdentityUpdate()
    expect(first?.block).toContain('Persona v1')
    expect(first?.block).toContain('Fact v1')
    first?.commit()

    // Unchanged identity is not re-sent on the next turn.
    expect(await host.prepareTurnIdentityUpdate()).toBeUndefined()

    // Updated FACT.md triggers a fresh-turn identity update.
    await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Fact v2')
    const second = await host.prepareTurnIdentityUpdate()
    expect(second?.block).toContain('Fact v2')
    expect(second?.block).not.toContain('Fact v1')
    second?.commit()

    // Clearing/deleting identity files explicitly withdraws prior contents.
    await fs.rm(path.join(agentDir, 'SOUL.md'))
    await fs.rm(path.join(agentDir, 'memory', 'FACT.md'))
    const withdrawal = await host.prepareTurnIdentityUpdate()
    expect(withdrawal?.block).toContain('Empty sections withdraw previous file contents')
    expect(withdrawal?.block).toContain('<soul>\n\n</soul>')
    expect(withdrawal?.block).toContain('<facts>\n\n</facts>')
    withdrawal?.commit()
    expect(await host.prepareTurnIdentityUpdate()).toBeUndefined()

    // Disabling the global Memory plugin omits facts even when FACT.md exists on disk.
    await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Secret global-off fact')
    pluginSpy.mockReturnValue(false)
    const globalOff = await host.prepareTurnIdentityUpdate()
    expect(globalOff?.block).toContain('<facts>\n\n</facts>')
    expect(globalOff?.block).not.toContain('Secret global-off fact')
  })

  it('emits tools/list_changed through real BuiltinDomainProvider on first KB selection and clears it cleanly', async () => {
    const { agentSessionService: sessionSvc } = await import('@data/services/AgentSessionService')
    const { BuiltinDomainProvider } = await import('@main/ai/mcp/gateway/providers/BuiltinDomainProvider')
    const { SessionMcpGateway } = await import('@main/ai/mcp/gateway/SessionMcpGateway')
    const { LocalSessionCapabilityHost } = await import('../LocalSessionCapabilityHost')

    const agent = makeAgent({ configuration: {}, knowledgeBaseIds: [] })
    vi.spyOn(agentService, 'getAgent').mockReturnValue(agent)
    vi.spyOn(sessionSvc, 'getById').mockReturnValue({
      id: 's-kb-sync',
      workspace: { id: 'ws-kb-sync', type: 'user', path: agentsRoot }
    } as never)
    MockApplicationUtils.setService('PreferenceService', { get: () => true })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getTurnTrustedNotifyChannels: () => undefined
    })
    const toolAccessSpy = vi.spyOn(builtinAgentPlugins, 'builtinToolAccess').mockReturnValue({
      enabled: true,
      autoApprove: true,
      alwaysAsk: false,
      interactiveOnly: false,
      readOnly: false
    })

    const host = new LocalSessionCapabilityHost()
    let gateway!: InstanceType<typeof SessionMcpGateway>
    let notificationCount = 0
    let notifySpy!: ReturnType<typeof vi.spyOn>
    MockApplicationUtils.setService('ApiGatewayService', {
      issueSessionMcpGateway: async (input: { getSelectedKnowledgeBaseIds?: () => readonly string[] }) => {
        const provider = new BuiltinDomainProvider({
          sessionId: 's-kb-sync',
          agentId: agent.id,
          headless: false,
          selectedKnowledgeBaseIds: [],
          getSelectedKnowledgeBaseIds: input.getSelectedKnowledgeBaseIds
        })
        gateway = new SessionMcpGateway({
          leaseId: 'lease-kb-sync',
          sessionId: 's-kb-sync',
          agentId: agent.id,
          headless: false,
          signal: new AbortController().signal,
          permissionMode: () => 'default',
          providers: [provider],
          disabledTools: () => []
        })
        notifySpy = vi.spyOn(gateway, 'notifyToolsChanged').mockImplementation(async () => {
          notificationCount += 1
          await gateway.listApprovedToolNames()
        })
        return {
          leaseId: 'lease-kb-sync',
          wireServerName: 'cherry_studio',
          url: 'http://127.0.0.1:0/v1/internal/mcp/lease-kb-sync',
          bearerToken: 'tok',
          approvedTools: [],
          hasActiveSseSubscriber: () => true,
          listApprovedToolNames: () => gateway.listApprovedToolNames(),
          resolveToolDisplayInfo: (w: string) => gateway.resolveToolDisplayInfo(w),
          notifyToolsChanged: () => gateway.notifyToolsChanged(),
          updateSelectedKnowledgeBaseIds: (ids: readonly string[]) => gateway.updateSelectedKnowledgeBaseIds(ids),
          dispose: () => gateway.dispose()
        }
      }
    })

    try {
      await host.acquireGateway({
        sessionId: 's-kb-sync',
        agentId: agent.id,
        headless: false,
        signal: new AbortController().signal,
        permissionMode: () => 'default',
        selectedKnowledgeBaseIds: []
      })
      const initialTools = await gateway.listApprovedToolNames()
      expect(initialTools.some((t) => t.startsWith('knowledge__'))).toBe(false)

      // [] -> ['kb-a']: provider must see previous [] and emit 1 list_changed notification.
      expect(await host.syncSelectedKnowledgeBaseIds(agent.id, ['kb-a'], { canMountGateway: true })).toBe('current')
      expect(notificationCount).toBe(1)
      expect((await gateway.listApprovedToolNames()).some((t) => t.startsWith('knowledge__'))).toBe(true)

      // ['kb-a'] -> ['kb-a']: unchanged emits 0 additional notifications.
      expect(await host.syncSelectedKnowledgeBaseIds(agent.id, ['kb-a'], { canMountGateway: true })).toBe('current')
      expect(notificationCount).toBe(1)

      // ['kb-a'] -> []: clears KB selection, emits 1 notification, removes knowledge__* tools.
      expect(await host.syncSelectedKnowledgeBaseIds(agent.id, [], { canMountGateway: true })).toBe('current')
      expect(notificationCount).toBe(2)
      expect((await gateway.listApprovedToolNames()).some((t) => t.startsWith('knowledge__'))).toBe(false)
    } finally {
      notifySpy?.mockRestore()
      toolAccessSpy.mockRestore()
      await host.dispose()
    }
  })
})
