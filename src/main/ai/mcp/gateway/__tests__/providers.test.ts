import { MockApplicationUtils } from '@test-mocks/main/application'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { builtinMcpContext } from '@main/ai/agents/builtin/builtinMcpContext'
import { approveLocalLeasedMcpTool, isLocalExternalMcpToolVisible } from '@main/ai/toolApproval/mcpApproval'
import { AGENT_CREATE_TOOL_NAME, ASSISTANT_CREATE_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentEntity } from '@shared/data/api/schemas/agents'

import { resolveLocalBuiltinDomainScope } from '../providers/BuiltinDomainProvider'

function makeAgent(overrides: Partial<AgentEntity> = {}): AgentEntity {
  return {
    id: 'agent-1',
    name: 'Test Agent',
    type: 'local',
    instructions: '',
    description: '',
    modelName: null,
    mcps: [],
    knowledgeBaseIds: [],
    disabledTools: [],
    configuration: {},
    createdAt: '',
    updatedAt: '',
    ...overrides
  } as AgentEntity
}

const emptyNotification = {
  sourceChannel: null,
  channels: [],
  allowAnyOwnedChannel: false
}

describe('Session MCP Gateway D1 policy and real approval gate', () => {
  beforeEach(() => {
    MockApplicationUtils.resetServices()
    MockApplicationUtils.setService('PreferenceService', {
      get: () => true
    })
  })

  it('gives blank Base Local Singletons 0 default domains and only adds knowledge when KBs exist', () => {
    const base = makeAgent({ configuration: {} })
    expect(resolveLocalBuiltinDomainScope(base, [], false, emptyNotification).size).toBe(0)

    const withKb = resolveLocalBuiltinDomainScope(base, ['kb-1'], false, emptyNotification)
    expect([...withKb.keys()]).toEqual([CHERRY_MCP_SERVER.KNOWLEDGE])
  })

  it('gives Custom Local Profiles only restrained non-overlapping Cherry domains by default', () => {
    const custom = makeAgent({ configuration: { local_profile: true } })
    const scope = resolveLocalBuiltinDomainScope(custom, [], false, emptyNotification)

    expect(scope.has(CHERRY_MCP_SERVER.FILES)).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.EXTENSIONS)).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.WEB_SEARCH)).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.IMAGE_GENERATION)).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.KNOWLEDGE)).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.WORKSPACE)).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.WORKSPACE)).toEqual(
      builtinMcpContext(custom, [], emptyNotification).toolsByServer.get(CHERRY_MCP_SERVER.WORKSPACE)
    )
    expect(scope.get(CHERRY_MCP_SERVER.WORKSPACE)?.has(AGENT_CREATE_TOOL_NAME)).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.WORKSPACE)?.has(ASSISTANT_CREATE_TOOL_NAME)).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.WORKSPACE)?.has('create_agent')).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.SCHEDULES)).toBe(true)
    expect(scope.has(CHERRY_MCP_SERVER.GEN_UI)).toBe(true)

    const headlessScope = resolveLocalBuiltinDomainScope(custom, ['kb-1'], true, emptyNotification)
    expect(headlessScope.has(CHERRY_MCP_SERVER.GEN_UI)).toBe(false)
    expect(headlessScope.has(CHERRY_MCP_SERVER.KNOWLEDGE)).toBe(true)
    expect(headlessScope.get(CHERRY_MCP_SERVER.WORKSPACE)?.has(AGENT_CREATE_TOOL_NAME)).toBe(false)
  })

  it('allows skills target in Plan and headless turns while honoring live disabledTools', async () => {
    const controller = new AbortController()
    const emit = vi.fn()

    await expect(
      approveLocalLeasedMcpTool('s1', { kind: 'skills' }, 'read_skill', { name: 'demo' }, controller.signal, {
        headless: false,
        mode: () => 'plan',
        interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
        disabled: () => [],
        emit
      })
    ).resolves.toBeUndefined()

    await expect(
      approveLocalLeasedMcpTool('s1', { kind: 'skills' }, 'list_skills', {}, controller.signal, {
        headless: true,
        mode: () => 'default',
        interaction: () => ({ currentTurn: 'headless', userResponse: 'unavailable' }),
        disabled: () => [],
        emit
      })
    ).resolves.toBeUndefined()

    await expect(
      approveLocalLeasedMcpTool('s1', { kind: 'skills' }, 'read_skill_file', { name: 'demo' }, controller.signal, {
        headless: true,
        mode: () => 'plan',
        interaction: () => ({ currentTurn: 'headless', userResponse: 'unavailable', readonlyEventTurn: true }),
        disabled: () => [],
        emit
      })
    ).resolves.toBeUndefined()

    await expect(
      approveLocalLeasedMcpTool('s1', { kind: 'skills' }, 'read_skill', { name: 'demo' }, controller.signal, {
        headless: false,
        mode: () => 'default',
        interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
        disabled: () => ['mcp__skills__read_skill'],
        emit
      })
    ).rejects.toThrow(/disabled/i)

    expect(emit).not.toHaveBeenCalled()
  })

  it('blocks automation and redaction targets on non-interactive turns', async () => {
    const controller = new AbortController()
    const emit = vi.fn()

    await expect(
      approveLocalLeasedMcpTool(
        's1',
        { kind: 'builtin', serverId: CHERRY_MCP_SERVER.AUTOMATION },
        'js',
        { code: '1' },
        controller.signal,
        {
          headless: true,
          mode: () => 'bypassPermissions',
          interaction: () => ({ currentTurn: 'headless', userResponse: 'unavailable' }),
          disabled: () => [],
          emit
        }
      )
    ).rejects.toThrow(/active interactive turn/i)

    await expect(
      approveLocalLeasedMcpTool(
        's1',
        { kind: 'builtin', serverId: CHERRY_MCP_SERVER.APP },
        'redact_text',
        {},
        controller.signal,
        {
          headless: false,
          mode: () => 'bypassPermissions',
          interaction: () => ({ currentTurn: 'none', userResponse: 'unavailable' }),
          disabled: () => [],
          emit
        }
      )
    ).rejects.toThrow(/active interactive turn/i)
  })

  it('allows workspace__config status in Plan mode while blocking rename mutations', async () => {
    const controller = new AbortController()
    const emit = vi.fn()

    await expect(
      approveLocalLeasedMcpTool(
        's1',
        { kind: 'builtin', serverId: CHERRY_MCP_SERVER.WORKSPACE },
        'config',
        { action: 'status' },
        controller.signal,
        {
          headless: false,
          mode: () => 'plan',
          interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          disabled: () => [],
          emit
        }
      )
    ).resolves.toBeUndefined()

    await expect(
      approveLocalLeasedMcpTool(
        's1',
        { kind: 'builtin', serverId: CHERRY_MCP_SERVER.WORKSPACE },
        'config',
        { action: 'rename', name: 'changed' },
        controller.signal,
        {
          headless: false,
          mode: () => 'plan',
          interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          disabled: () => [],
          emit
        }
      )
    ).rejects.toThrow()
  })

  it('does not promote external readOnlyHint annotations to trusted readOnly in Plan or headless mode', async () => {
    MockApplicationUtils.setService('McpServerService', {
      findByIdOrName: () => ({ id: 'ext-1', name: 'ext', isActive: true, autoApproveTools: ['lookup'] }),
      getById: () => ({ id: 'ext-1', name: 'ext', isActive: true, autoApproveTools: ['lookup'] })
    })

    // External annotation alone must never authorize headless exposure.
    expect(
      isLocalExternalMcpToolVisible(
        'ext_ext',
        'ext-1',
        { name: 'lookup', readOnlyHint: true },
        { headless: true, disabled: [] }
      )
    ).toBe(false)

    await expect(
      approveLocalLeasedMcpTool(
        's1',
        {
          kind: 'external',
          serverId: 'ext-1',
          wireServerName: 'ext_ext',
          resolvePolicyTool: (name) => ({ name, readOnlyHint: true })
        },
        'lookup',
        {},
        new AbortController().signal,
        {
          headless: false,
          mode: () => 'plan',
          interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          disabled: () => [],
          emit: vi.fn()
        }
      )
    ).rejects.toThrow()
  })

  it('rejects external calls when verifyBinding fails before or after approval', async () => {
    const emit = vi.fn()
    await expect(
      approveLocalLeasedMcpTool(
        's1',
        {
          kind: 'external',
          serverId: 'ext-1',
          wireServerName: 'ext_ext',
          resolvePolicyTool: (name) => ({ name })
        },
        'ping',
        {},
        new AbortController().signal,
        {
          headless: false,
          mode: () => 'bypassPermissions',
          interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          disabled: () => [],
          emit,
          verifyBinding: () => ({ valid: false, reason: 'Hosted MCP mount expired' })
        }
      )
    ).rejects.toThrow(/mount expired/i)
    expect(emit).not.toHaveBeenCalled()
  })

  it('permanently revokes pending ordinary external MCP approvals when detached and reselected', async () => {
    const { agentService } = await import('@data/services/AgentService')
    const { mcpServerService } = await import('@data/services/McpServerService')
    const { mcpToolService } = await import('@data/services/McpToolService')
    const { toolApprovalRegistry } = await import('@main/ai/toolApproval/ToolApprovalRegistry')
    const { ExternalMcpProvider } = await import('../providers/ExternalMcpProvider')
    const { SessionMcpGateway } = await import('../SessionMcpGateway')

    const updateListeners = new Set<(event: { agentId: string; updates: object; agent: AgentEntity }) => void>()
    vi.spyOn(agentService, 'onAgentUpdated').mockImplementation((cb) => {
      updateListeners.add(cb)
      return { dispose: () => updateListeners.delete(cb) }
    })

    const server = {
      id: 'ext-fs-1',
      name: '@cherry/filesystem',
      type: 'stdio' as const,
      isActive: true
    }
    let currentAgent = makeAgent({ id: 'agent-ext', mcps: [server.id], configuration: { local_profile: true } })
    vi.spyOn(agentService, 'getAgent').mockImplementation(() => currentAgent)
    vi.spyOn(mcpServerService, 'findByIdOrName').mockImplementation((idOrName) =>
      idOrName === server.id || idOrName === server.name ? server : undefined
    )
    vi.spyOn(mcpServerService, 'getById').mockImplementation((id) => {
      if (id === server.id) return server
      throw new Error(`Unknown server: ${id}`)
    })
    vi.spyOn(mcpToolService, 'resolveExternal').mockReturnValue({
      enabled: true,
      approval: 'manual'
    } as never)

    const callToolMock = vi.fn(async () => ({ content: [{ type: 'text', text: 'wrote' }] }))
    MockApplicationUtils.setService('McpCatalogService', {
      listTools: () => [
        {
          id: 'write',
          name: 'write',
          description: 'Write a file',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: false }
        }
      ],
      onToolsCacheUpdated: () => ({ dispose: () => {} })
    })
    MockApplicationUtils.setService('McpRuntimeService', {
      callTool: callToolMock
    })

    let pendingApprovalId: string | undefined
    const provider = new ExternalMcpProvider({ sessionId: 's-ext', agentId: currentAgent.id })
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-ext',
      sessionId: 's-ext',
      agentId: currentAgent.id,
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      presentApproval: (req) => {
        pendingApprovalId = req.approvalId
      },
      providers: [provider],
      disabledTools: () => []
    })

    const initRes = await gateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/lease-ext', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' }
          }
        })
      }),
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' }
        }
      }
    )
    const mcpSessionId = initRes.headers.get('mcp-session-id')!
    const [wireName] = await gateway.listApprovedToolNames()
    expect(wireName).toContain('write')

    const callPromise = gateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/lease-ext', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': mcpSessionId
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: wireName, arguments: { path: 'a.txt' } }
        })
      }),
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: wireName, arguments: { path: 'a.txt' } }
      }
    )

    await vi.waitFor(() => expect(pendingApprovalId).toBeDefined())

    // Detach server from agent.mcps and fire update -> old approval must be permanently aborted.
    currentAgent = makeAgent({ id: 'agent-ext', mcps: [], configuration: { local_profile: true } })
    for (const listener of updateListeners) listener({ agentId: currentAgent.id, updates: {}, agent: currentAgent })
    await gateway.listApprovedToolNames()

    // Reselect same server ID -> old approval must still remain revoked.
    currentAgent = makeAgent({ id: 'agent-ext', mcps: [server.id], configuration: { local_profile: true } })
    for (const listener of updateListeners) listener({ agentId: currentAgent.id, updates: {}, agent: currentAgent })
    expect(await gateway.listApprovedToolNames()).toEqual([wireName])

    toolApprovalRegistry.dispatch(pendingApprovalId!, { approved: true })
    const callRes = await callPromise
    const raw = await callRes.text()
    const dataLine = raw.split('\n').find((line) => line.startsWith('data:'))
    const json = JSON.parse(dataLine ? dataLine.slice(5).trim() : raw)
    expect(json.result.isError).toBe(true)
    expect(callToolMock).not.toHaveBeenCalled()

    await gateway.dispose()
  })

  it('blocks external MCP tools disabled by server.name when server.name differs from server.id', async () => {
    MockApplicationUtils.setService('McpServerService', {
      findByIdOrName: () => ({ id: 'srv-uuid-1', name: 'GitHub', isActive: true, autoApproveTools: ['list_issues'] }),
      getById: () => ({ id: 'srv-uuid-1', name: 'GitHub', isActive: true, autoApproveTools: ['list_issues'] })
    })

    expect(
      isLocalExternalMcpToolVisible(
        'ext_github',
        'srv-uuid-1',
        { name: 'list_issues' },
        { headless: false, disabled: ['mcp__GitHub__list_issues'], serverName: 'GitHub' }
      )
    ).toBe(false)

    await expect(
      approveLocalLeasedMcpTool(
        's1',
        {
          kind: 'external',
          serverId: 'srv-uuid-1',
          serverName: 'GitHub',
          wireServerName: 'ext_github',
          resolvePolicyTool: (name) => ({ name })
        },
        'list_issues',
        {},
        new AbortController().signal,
        {
          headless: false,
          mode: () => 'bypassPermissions',
          interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          disabled: () => ['mcp__GitHub__list_issues'],
          emit: vi.fn()
        }
      )
    ).rejects.toThrow(/disabled/i)

    // External servers sharing a name with Cherry built-ins must NOT trigger built-in alias expansion.
    expect(
      isLocalExternalMcpToolVisible(
        'ext_web_search',
        'ext-ws-uuid',
        { name: 'search' },
        { headless: false, disabled: ['mcp__web-search__*'], serverName: 'web_search' }
      )
    ).toBe(true)
    expect(
      isLocalExternalMcpToolVisible(
        'ext_files',
        'ext-files-uuid',
        { name: 'read_file' },
        { headless: false, disabled: ['mcp__assistant-files__read_file'], serverName: 'files' }
      )
    ).toBe(true)
    expect(
      isLocalExternalMcpToolVisible(
        'ext_knowledge',
        'ext-kb-uuid',
        { name: 'kb_read' },
        { headless: false, disabled: ['mcp__knowledge__kb_search'], serverName: 'knowledge' }
      )
    ).toBe(true)
  })

  it('detects first KB change even when caller mutated getter and exposes re-enabled workspace/memory', async () => {
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const { application } = await import('@application')
    const { agentService } = await import('@data/services/AgentService')
    const { agentSessionService } = await import('@data/services/AgentSessionService')
    const builtinAgentPlugins = await import('@main/services/plugins/builtinAgentPlugins')
    const { BuiltinDomainProvider } = await import('../providers/BuiltinDomainProvider')
    const { SessionMcpGateway } = await import('../SessionMcpGateway')

    const agentsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'builtin-provider-fix-'))
    let currentAgent = makeAgent({
      id: 'agent-struct',
      configuration: { local_profile: true },
      knowledgeBaseIds: [],
      disabledTools: ['mcp__workspace__memory']
    })
    let getterIds: readonly string[] = []
    vi.spyOn(agentService, 'getAgent').mockImplementation(() => currentAgent)
    vi.spyOn(agentSessionService, 'getById').mockReturnValue({
      id: 's-struct',
      workspace: { id: 'ws-struct', type: 'user', path: agentsRoot }
    } as never)
    const originalGetPath = vi.mocked(application.getPath).getMockImplementation()
    vi.mocked(application.getPath).mockImplementation((key, ...rest) =>
      key === 'feature.agents.data' ? agentsRoot : (originalGetPath?.(key, ...rest) ?? agentsRoot)
    )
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
    const pluginEnabledSpy = vi.spyOn(builtinAgentPlugins, 'isPluginToolEnabled').mockReturnValue(true)

    const provider = new BuiltinDomainProvider({
      sessionId: 's-struct',
      agentId: currentAgent.id,
      headless: false,
      selectedKnowledgeBaseIds: [],
      getSelectedKnowledgeBaseIds: () => getterIds
    })
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-struct',
      sessionId: 's-struct',
      agentId: currentAgent.id,
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      providers: [provider],
      disabledTools: () => currentAgent.disabledTools ?? []
    })
    const notifySpy = vi.spyOn(gateway, 'notifyToolsChanged')

    try {
      // Initially disabled: workspace/memory is absent, while the workspace domain mount is created.
      const initialTools = await gateway.listApprovedToolNames()
      expect(initialTools.some((t) => t.startsWith('workspace__'))).toBe(true)
      expect(initialTools.some((t) => t === 'workspace__memory')).toBe(false)

      // Re-enabling memory exposes it on the existing mount without creating a new provider.
      currentAgent = makeAgent({
        id: 'agent-struct',
        configuration: { local_profile: true },
        knowledgeBaseIds: [],
        disabledTools: []
      })
      const reenabledTools = await gateway.listApprovedToolNames()
      expect(reenabledTools.some((t) => t === 'workspace__memory')).toBe(true)

      // Mutating the getter BEFORE updateSelectedKnowledgeBaseIds still emits tools/list_changed on first KB.
      getterIds = ['kb-a']
      await gateway.updateSelectedKnowledgeBaseIds(['kb-a'])
      expect(notifySpy).toHaveBeenCalledTimes(1)
    } finally {
      notifySpy.mockRestore()
      toolAccessSpy.mockRestore()
      pluginEnabledSpy.mockRestore()
      await gateway.dispose()
      await fs.rm(agentsRoot, { recursive: true, force: true })
    }
  })
})
