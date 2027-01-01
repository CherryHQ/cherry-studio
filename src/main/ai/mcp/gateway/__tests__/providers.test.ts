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

  it('gives every local agent unified Cherry domains and honors disabledTools and headless filtering', () => {
    const agent = makeAgent({ configuration: {} })
    const scope = resolveLocalBuiltinDomainScope(agent, [], false, emptyNotification)

    expect(scope.has(CHERRY_MCP_SERVER.FILES)).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.FILES)?.has('to_markdown')).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.FILES)?.has('report_artifacts')).toBe(true)
    expect(scope.has(CHERRY_MCP_SERVER.WEB_SEARCH)).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.WEB_SEARCH)?.has('web_search')).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.WEB_SEARCH)?.has('web_fetch')).toBe(true)
    expect(scope.has(CHERRY_MCP_SERVER.IMAGE_GENERATION)).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.IMAGE_GENERATION)?.has('generate_image')).toBe(true)
    expect(scope.has(CHERRY_MCP_SERVER.EXTENSIONS)).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.EXTENSIONS)?.has('cli_list')).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.EXTENSIONS)?.has('search_skills')).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.EXTENSIONS)?.has('install_skill')).toBe(true)
    // Remote MCP skill tools remain owned exclusively by RemoteMcpSkillsProvider.
    expect(scope.get(CHERRY_MCP_SERVER.EXTENSIONS)?.has('list_mcp_skills')).toBe(false)
    expect(scope.get(CHERRY_MCP_SERVER.EXTENSIONS)?.has('load_mcp_skill')).toBe(false)
    expect(scope.get(CHERRY_MCP_SERVER.EXTENSIONS)?.has('read_mcp_skill_file')).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.KNOWLEDGE)).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.WORKSPACE)).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.WORKSPACE)).toEqual(
      builtinMcpContext(agent, [], emptyNotification).toolsByServer.get(CHERRY_MCP_SERVER.WORKSPACE)
    )
    expect(scope.get(CHERRY_MCP_SERVER.WORKSPACE)?.has(AGENT_CREATE_TOOL_NAME)).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.WORKSPACE)?.has(ASSISTANT_CREATE_TOOL_NAME)).toBe(true)
    expect(scope.get(CHERRY_MCP_SERVER.WORKSPACE)?.has('create_agent')).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.SCHEDULES)).toBe(true)
    expect(scope.has(CHERRY_MCP_SERVER.GEN_UI)).toBe(true)

    const withKb = resolveLocalBuiltinDomainScope(agent, ['kb-1'], false, emptyNotification)
    expect(withKb.has(CHERRY_MCP_SERVER.KNOWLEDGE)).toBe(true)

    const headlessScope = resolveLocalBuiltinDomainScope(agent, ['kb-1'], true, emptyNotification)
    expect(headlessScope.has(CHERRY_MCP_SERVER.GEN_UI)).toBe(false)
    expect(headlessScope.has(CHERRY_MCP_SERVER.KNOWLEDGE)).toBe(true)
    expect(headlessScope.get(CHERRY_MCP_SERVER.FILES)?.has('to_markdown')).toBe(true)
    expect(headlessScope.get(CHERRY_MCP_SERVER.WORKSPACE)?.has(AGENT_CREATE_TOOL_NAME)).toBe(false)
    expect(headlessScope.get(CHERRY_MCP_SERVER.EXTENSIONS)?.has('install_skill')).toBe(false)

    // Disabling all exposed Cherry domains yields an empty scope (preserving zero-gateway behavior).
    const allDisabled = makeAgent({
      disabledTools: [
        'mcp__workspace__*',
        'mcp__schedules__*',
        'mcp__files__*',
        'mcp__web-search__*',
        'mcp__image-generation__*',
        'mcp__gen-ui__*',
        'mcp__extensions__*'
      ]
    })
    const disabledScope = resolveLocalBuiltinDomainScope(allDisabled, [], false, emptyNotification)
    expect(disabledScope.size).toBe(0)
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
    let currentAgent = makeAgent({ id: 'agent-ext', mcps: [server.id], configuration: {} })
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
    currentAgent = makeAgent({ id: 'agent-ext', mcps: [], configuration: {} })
    for (const listener of updateListeners) listener({ agentId: currentAgent.id, updates: {}, agent: currentAgent })
    await gateway.listApprovedToolNames()

    // Reselect same server ID -> old approval must still remain revoked.
    currentAgent = makeAgent({ id: 'agent-ext', mcps: [server.id], configuration: {} })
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
      configuration: {},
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
        configuration: {},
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

  it('forwards onProgress through callInProcessTool and aborts on idle timeout', async () => {
    const { McpServer } = await import('@modelcontextprotocol/server')
    const { callInProcessTool, connectInProcessMcpServer } = await import('../providers/inProcessMcpProvider')

    const connection = await connectInProcessMcpServer('progress-test', () => {
      const server = new McpServer({ name: 'progress-test', version: '1.0.0' })
      server.registerTool('report_progress', { inputSchema: {} }, async (_args, ctx) => {
        const token = ctx.mcpReq._meta?.progressToken
        if (token !== undefined) {
          await ctx.mcpReq.notify({
            method: 'notifications/progress',
            params: { progressToken: token, progress: 1, total: 2 }
          })
        }
        return { content: [{ type: 'text', text: 'done' }] }
      })
      server.registerTool('hang', { inputSchema: {} }, async (_args, ctx) => {
        await new Promise<void>((_, reject) => {
          ctx.mcpReq.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        return { content: [{ type: 'text', text: 'never' }] }
      })
      return server
    })
    try {
      const updates: Array<{ progress: number; total?: number }> = []
      const res = await callInProcessTool(connection.client, 'report_progress', {}, new AbortController().signal, {
        onProgress: (p) => {
          updates.push(p)
        }
      })
      expect(res.content).toEqual([{ type: 'text', text: 'done' }])
      expect(updates).toEqual([{ progress: 1, total: 2 }])

      await expect(
        callInProcessTool(connection.client, 'hang', {}, new AbortController().signal, {
          idleTimeoutMs: 60,
          maxTotalTimeoutMs: 500
        })
      ).rejects.toThrow()
    } finally {
      await connection.dispose()
    }
  })

  it('exposes only the 3 remote MCP skill tools when attached servers publish skills and skips caching probe failures', async () => {
    const { agentService } = await import('@data/services/AgentService')
    const { mcpServerService } = await import('@data/services/McpServerService')
    const { RemoteMcpSkillsProvider } = await import('../providers/RemoteMcpSkillsProvider')

    const baseAgent = makeAgent({ id: 'agent-blank', mcps: [] })
    const extAgent = makeAgent({ id: 'agent-ext', mcps: ['ext-1'] })
    const getAgentSpy = vi.spyOn(agentService, 'getAgent').mockImplementation((id) => {
      if (id === 'agent-blank') return baseAgent
      if (id === 'agent-ext') return extAgent
      return null
    })
    const findServerSpy = vi.spyOn(mcpServerService, 'findByIdOrName').mockImplementation((entry) => {
      if (entry === 'ext-1') {
        return {
          id: 'ext-1',
          name: 'Docs Server',
          isActive: true,
          type: 'streamableHttp',
          baseUrl: 'http://127.0.0.1:9999/mcp'
        } as unknown as ReturnType<typeof mcpServerService.findByIdOrName>
      }
      return undefined
    })

    const listSkills = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient startup error'))
      .mockResolvedValueOnce([{ serverId: 'ext-1', uri: 'skill://demo/SKILL.md' }])
    MockApplicationUtils.setService('McpCatalogService', {
      listSkills,
      onToolsCacheUpdated: () => ({ dispose: () => {} })
    })

    const blankProvider = new RemoteMcpSkillsProvider({ sessionId: 's-blank', agentId: 'agent-blank' })
    expect(blankProvider.hasPotentialTools()).toBe(false)

    const extProvider = new RemoteMcpSkillsProvider({ sessionId: 's-ext', agentId: 'agent-ext' })
    try {
      expect(extProvider.hasPotentialTools()).toBe(true)
      const evalCtx = { sessionId: 's-ext', agentId: 'agent-ext', headless: false, disabledTools: [] }
      // First call fails transiently -> returns [] without permanently caching false.
      expect(await extProvider.listTools(evalCtx)).toEqual([])
      // Second call retries and exposes ONLY the 3 remote MCP skill tools under `extensions`.
      const tools = await extProvider.listTools(evalCtx)
      expect(tools.map((t) => t.rawToolName).sort()).toEqual([
        'list_mcp_skills',
        'load_mcp_skill',
        'read_mcp_skill_file'
      ])
      expect(tools.every((t) => t.wirePrefix === 'extensions')).toBe(true)
      expect(listSkills).toHaveBeenCalledTimes(2)
    } finally {
      await blankProvider.dispose()
      await extProvider.dispose()
      getAgentSpy.mockRestore()
      findServerSpy.mockRestore()
    }
  })

  it('emits resolved serverName and displayName on real manual external approval requests', async () => {
    const mcpAccess = await import('@main/ai/toolApproval/mcpAccess')
    const accessSpy = vi.spyOn(mcpAccess, 'liveExternalToolAccess').mockReturnValue({
      enabled: true,
      approval: 'prompt',
      readOnly: false
    })
    const emitted: Array<{ toolName: string; providerMetadata?: Record<string, unknown> }> = []
    const { toolApprovalRegistry } = await import('@main/ai/toolApproval/ToolApprovalRegistry')
    try {
      await expect(
        approveLocalLeasedMcpTool(
          's-disp',
          {
            kind: 'external',
            serverId: 'srv-1',
            serverName: 'GitHub Prod',
            wireServerName: 'ext_github_prod',
            resolvePolicyTool: () => ({ id: 't-1', name: 'create_pull_request_long' })
          },
          'create_pull_request_long',
          { title: 'PR' },
          new AbortController().signal,
          {
            headless: false,
            mode: () => 'default',
            interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
            disabled: () => [],
            displayInfo: {
              serverName: 'GitHub Prod',
              toolName: 'create_pull_request_long',
              displayName: 'GitHub Prod: Create PR'
            },
            emit: (req) => {
              emitted.push({ toolName: req.toolName, providerMetadata: req.providerMetadata })
              toolApprovalRegistry.dispatch(req.approvalId, { approved: false, reason: 'declined' })
            }
          }
        )
      ).rejects.toThrow('declined')

      expect(emitted).toHaveLength(1)
      expect(emitted[0].toolName).toBe('mcp__GitHub Prod__create_pull_request_long')
      expect(emitted[0].providerMetadata).toMatchObject({
        cherry: { transport: 'local-mcp-approval', displayName: 'GitHub Prod: Create PR' }
      })
    } finally {
      accessSpy.mockRestore()
    }
  })

  it('ignores stale RemoteMcpSkillsProvider probe writes after resource change or dispose and avoids bindHosted in hasPotentialTools', async () => {
    const { agentService } = await import('@data/services/AgentService')
    const { mcpServerService } = await import('@data/services/McpServerService')
    const { RemoteMcpSkillsProvider } = await import('../providers/RemoteMcpSkillsProvider')
    const hostedMountModule = await import('@main/ai/mcp/hostedMount')
    const bindSpy = vi.spyOn(hostedMountModule, 'bindHostedMount')
    const getAgentSpy = vi
      .spyOn(agentService, 'getAgent')
      .mockReturnValue(makeAgent({ id: 'agent-stale', mcps: ['ext-hosted', 'ext-plain'], configuration: {} }))
    const findServerSpy = vi.spyOn(mcpServerService, 'findByIdOrName').mockImplementation((entry) => {
      if (entry === 'ext-hosted') {
        return {
          id: 'ext-hosted',
          name: 'Hosted Server',
          isActive: true,
          type: 'streamableHttp',
          hostId: 'host-1',
          baseUrl: 'http://127.0.0.1:9998/mcp'
        } as unknown as ReturnType<typeof mcpServerService.findByIdOrName>
      }
      if (entry === 'ext-plain') {
        return {
          id: 'ext-plain',
          name: 'Plain Server',
          isActive: true,
          type: 'streamableHttp',
          baseUrl: 'http://127.0.0.1:9999/mcp'
        } as unknown as ReturnType<typeof mcpServerService.findByIdOrName>
      }
      return undefined
    })

    let resolveFirstProbe!: (skills: Array<{ serverId: string; uri: string }>) => void
    const firstProbePromise = new Promise<Array<{ serverId: string; uri: string }>>((resolve) => {
      resolveFirstProbe = resolve
    })
    let resourceChangedListener: ((event: { serverId: string; kind: string }) => void) | undefined
    let plainProbeCount = 0
    const listSkills = vi.fn().mockImplementation((serverId: string) => {
      if (serverId === 'ext-plain') {
        plainProbeCount += 1
        return plainProbeCount === 1 ? firstProbePromise : Promise.resolve([])
      }
      return Promise.resolve([])
    })
    MockApplicationUtils.setService('McpCatalogService', {
      listSkills,
      onToolsCacheUpdated: () => ({ dispose: () => {} })
    })
    MockApplicationUtils.setService('McpRuntimeService', {
      onCatalogChanged: (listener: (event: { serverId: string; kind: string }) => void) => {
        resourceChangedListener = listener
        return { dispose: () => {} }
      }
    })

    const provider = new RemoteMcpSkillsProvider({ sessionId: 's-stale', agentId: 'agent-stale' })
    const unsubscribe = provider.subscribeChanges(() => {})
    try {
      expect(provider.hasPotentialTools()).toBe(true)
      expect(bindSpy).not.toHaveBeenCalled()

      const evalCtx = { sessionId: 's-stale', agentId: 'agent-stale', headless: false, disabledTools: [] }
      const firstList = provider.listTools(evalCtx)
      // Invalidate while probe is still in flight.
      resourceChangedListener?.({ serverId: 'ext-plain', kind: 'resources' })
      resolveFirstProbe([{ serverId: 'ext-plain', uri: 'skill://stale/SKILL.md' }])
      expect(await firstList).toEqual([])
      // Subsequent listTools must NOT reuse the stale true result from before invalidation.
      expect(await provider.listTools(evalCtx)).toEqual([])
      expect(plainProbeCount).toBe(2)
    } finally {
      unsubscribe()
      await provider.dispose()
      bindSpy.mockRestore()
      getAgentSpy.mockRestore()
      findServerSpy.mockRestore()
    }
  })

  it('passes timeoutOverride to McpRuntimeService.callTool so GatewayCallWaitTimer owns idle timeout', async () => {
    const { agentService } = await import('@data/services/AgentService')
    const { mcpServerService } = await import('@data/services/McpServerService')
    const { ExternalMcpProvider } = await import('../providers/ExternalMcpProvider')
    const getAgentSpy = vi
      .spyOn(agentService, 'getAgent')
      .mockReturnValue(makeAgent({ id: 'agent-timeout', mcps: ['srv-to'], configuration: {} }))
    const findServerSpy = vi.spyOn(mcpServerService, 'findByIdOrName').mockReturnValue({
      id: 'srv-to',
      name: 'Slow Server',
      isActive: true,
      timeout: 5,
      type: 'streamableHttp',
      baseUrl: 'http://127.0.0.1:9997/mcp'
    })
    const callToolMock = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] })
    MockApplicationUtils.setService('McpRuntimeService', {
      callTool: callToolMock
    })

    const provider = new ExternalMcpProvider({ sessionId: 's-to', agentId: 'agent-timeout' })
    try {
      await provider.callTool(
        {
          canonicalKey: 'ext:srv-to/slow',
          wirePrefix: 'ext_slow_server',
          rawToolName: 'slow',
          target: {
            kind: 'external',
            serverId: 'srv-to',
            serverName: 'Slow Server',
            wireServerName: 'ext_slow_server',
            resolvePolicyTool: (name) => ({ name })
          },
          tool: { name: 'slow', inputSchema: { type: 'object', properties: {} } },
          providerId: 'external-mcps'
        },
        {},
        {
          sessionId: 's-to',
          agentId: 'agent-timeout',
          headless: false,
          disabledTools: [],
          signal: new AbortController().signal,
          interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          permissionMode: () => 'default'
        }
      )
      expect(callToolMock).toHaveBeenCalledWith(
        expect.objectContaining({
          serverId: 'srv-to',
          name: 'slow',
          timeoutOverride: {
            timeoutMs: 600_000,
            resetTimeoutOnProgress: true,
            maxTotalTimeoutMs: 600_000
          }
        })
      )
    } finally {
      provider.dispose()
      getAgentSpy.mockRestore()
      findServerSpy.mockRestore()
    }
  })

  it('pauses wait timer during ExternalMcpProvider elicitation and forwards modern input_required with server prefix', async () => {
    const { agentService } = await import('@data/services/AgentService')
    const { mcpServerService } = await import('@data/services/McpServerService')
    const { ExternalMcpProvider } = await import('../providers/ExternalMcpProvider')

    const agent = makeAgent({ id: 'agent-elicit', mcps: ['srv-e'] })
    const getAgentSpy = vi.spyOn(agentService, 'getAgent').mockReturnValue(agent)
    const findServerSpy = vi.spyOn(mcpServerService, 'findByIdOrName').mockReturnValue({
      id: 'srv-e',
      name: 'AuthServer',
      isActive: true,
      type: 'streamableHttp',
      baseUrl: 'http://127.0.0.1:9999/mcp',
      timeout: 1
    } as unknown as ReturnType<typeof mcpServerService.findByIdOrName>)

    const callTool = vi.fn(
      async (args: {
        interactionContext?: {
          requestElicitation?: (request: unknown, signal: AbortSignal) => Promise<unknown>
        }
        signal: AbortSignal
      }) => {
        const elicitRes = await args.interactionContext?.requestElicitation?.(
          {
            method: 'elicitation/create',
            params: { mode: 'form', message: 'Approve?', requestedSchema: { type: 'object', properties: {} } }
          },
          args.signal
        )
        return { isError: false, content: [{ type: 'text', text: JSON.stringify(elicitRes) }] }
      }
    )
    const forwardRequest = vi.fn(async () => ({
      resultType: 'input_required' as const,
      requestState: 'rs-1',
      inputRequests: {
        key: {
          method: 'elicitation/create' as const,
          params: { mode: 'form' as const, message: 'Enter code', requestedSchema: { type: 'object', properties: {} } }
        }
      }
    }))
    MockApplicationUtils.setService('McpRuntimeService', { callTool, forwardRequest })

    const provider = new ExternalMcpProvider({ sessionId: 's-e', agentId: 'agent-elicit' })
    const descriptor = {
      canonicalKey: 'ext:srv-e/auth',
      wirePrefix: 'ext_authserver',
      rawToolName: 'auth',
      serverDisplayName: 'AuthServer',
      target: {
        kind: 'external' as const,
        serverId: 'srv-e',
        serverName: 'AuthServer',
        wireServerName: 'ext_authserver',
        resolvePolicyTool: () => ({ id: 't-e', name: 'auth' })
      },
      tool: { name: 'auth', description: 'Auth', inputSchema: { type: 'object' as const, properties: {} } },
      providerId: 'external-mcps'
    }
    try {
      // 1. Legacy elicitInput pauses the 1s idle wait timer while waiting > 1.15s.
      const legacyRes = await provider.callTool(
        descriptor,
        {},
        {
          sessionId: 's-e',
          agentId: 'agent-elicit',
          headless: false,
          disabledTools: [],
          signal: new AbortController().signal,
          interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          permissionMode: () => 'default',
          elicitInput: async (_serverName, _req, _signal) => {
            await new Promise((r) => setTimeout(r, 1_150))
            return { action: 'accept', content: { ok: true } }
          }
        }
      )
      expect(JSON.stringify(legacyRes)).toContain('accept')

      // 2. Modern input_required forwarding prefixes embedded prompts with [AuthServer].
      const modernRes = await provider.callTool(
        descriptor,
        {},
        {
          sessionId: 's-e',
          agentId: 'agent-elicit',
          headless: false,
          disabledTools: [],
          signal: new AbortController().signal,
          interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          permissionMode: () => 'default',
          clientCapabilities: { elicitation: {} }
        }
      )
      expect(forwardRequest).toHaveBeenCalledTimes(1)
      expect(modernRes).toMatchObject({
        resultType: 'input_required',
        requestState: 'rs-1',
        inputRequests: {
          key: {
            params: { message: '[AuthServer] Enter code' }
          }
        }
      })
    } finally {
      provider.dispose()
      getAgentSpy.mockRestore()
      findServerSpy.mockRestore()
    }
  })

  it('refreshes RemoteMcpSkillsProvider tool availability when attached server skillPermissions or active state changes (#31469)', async () => {
    const { agentService } = await import('@data/services/AgentService')
    const { mcpServerService } = await import('@data/services/McpServerService')
    const { Emitter } = await import('@main/core/lifecycle')
    const { RemoteMcpSkillsProvider } = await import('../providers/RemoteMcpSkillsProvider')

    const serverChangedEmitter = new Emitter<{ serverId: string; kind: 'updated' | 'projected' | 'deleted' }>()
    let isActive = true
    let enabledSkills: Array<{ serverId: string; uri: string }> = []

    const getAgentSpy = vi
      .spyOn(agentService, 'getAgent')
      .mockReturnValue(makeAgent({ id: 'agent-skill-toggle', mcps: ['ext-skill'] }))
    const findServerSpy = vi.spyOn(mcpServerService, 'findByIdOrName').mockImplementation((entry) => {
      if (entry === 'ext-skill') {
        return {
          id: 'ext-skill',
          name: 'Skill Server',
          isActive,
          type: 'streamableHttp',
          baseUrl: 'http://127.0.0.1:9996/mcp'
        } as unknown as ReturnType<typeof mcpServerService.findByIdOrName>
      }
      return undefined
    })
    const onChangedSpy = vi
      .spyOn(mcpServerService, 'onChanged')
      .mockImplementation((listener) => serverChangedEmitter.event(listener))

    const listSkills = vi.fn().mockImplementation(async () => enabledSkills)
    MockApplicationUtils.setService('McpCatalogService', {
      listSkills,
      onToolsCacheUpdated: () => ({ dispose: () => {} })
    })

    const provider = new RemoteMcpSkillsProvider({ sessionId: 's-skill-toggle', agentId: 'agent-skill-toggle' })
    const onProviderChanged = vi.fn()
    const unsubscribe = provider.subscribeChanges(onProviderChanged)
    const evalCtx = { sessionId: 's-skill-toggle', agentId: 'agent-skill-toggle', headless: false, disabledTools: [] }

    try {
      // 1. Starts with the server's only skill disabled -> cached as false and exposes 0 tools.
      expect(await provider.listTools(evalCtx)).toEqual([])
      expect(listSkills).toHaveBeenCalledTimes(1)

      // Unrelated server change must not invalidate cache or trigger a broadcast.
      serverChangedEmitter.fire({ serverId: 'ext-unrelated', kind: 'updated' })
      expect(onProviderChanged).not.toHaveBeenCalled()
      expect(await provider.listTools(evalCtx)).toEqual([])
      expect(listSkills).toHaveBeenCalledTimes(1)

      // 2. Enabling the skill emits mcpServerService.onChanged -> cache invalidates and 3 tools appear.
      enabledSkills = [{ serverId: 'ext-skill', uri: 'skill://demo/SKILL.md' }]
      serverChangedEmitter.fire({ serverId: 'ext-skill', kind: 'updated' })
      expect(onProviderChanged).toHaveBeenCalledTimes(1)

      const enabledTools = await provider.listTools(evalCtx)
      expect(enabledTools.map((t) => t.rawToolName).sort()).toEqual([
        'list_mcp_skills',
        'load_mcp_skill',
        'read_mcp_skill_file'
      ])
      expect(listSkills).toHaveBeenCalledTimes(2)

      // 3. Disabling the last skill emits mcpServerService.onChanged -> 3 tools are removed.
      enabledSkills = []
      serverChangedEmitter.fire({ serverId: 'ext-skill', kind: 'updated' })
      expect(onProviderChanged).toHaveBeenCalledTimes(2)
      expect(await provider.listTools(evalCtx)).toEqual([])
      expect(listSkills).toHaveBeenCalledTimes(3)

      // 4. Re-enabling then deactivating the server removes the tools again.
      enabledSkills = [{ serverId: 'ext-skill', uri: 'skill://demo/SKILL.md' }]
      serverChangedEmitter.fire({ serverId: 'ext-skill', kind: 'updated' })
      expect((await provider.listTools(evalCtx)).length).toBe(3)

      isActive = false
      serverChangedEmitter.fire({ serverId: 'ext-skill', kind: 'updated' })
      expect(onProviderChanged).toHaveBeenCalledTimes(4)
      expect(await provider.listTools(evalCtx)).toEqual([])
    } finally {
      unsubscribe()
      await provider.dispose()
      serverChangedEmitter.dispose()
      onChangedSpy.mockRestore()
      getAgentSpy.mockRestore()
      findServerSpy.mockRestore()
    }
  })

  it('refreshes RemoteMcpSkillsProvider on McpCatalogService.onSkillsObserved transitions without breaking initial probe or steady-state cache (#31624)', async () => {
    const { agentService } = await import('@data/services/AgentService')
    const { mcpServerService } = await import('@data/services/McpServerService')
    const { Emitter } = await import('@main/core/lifecycle')
    const { RemoteMcpSkillsProvider } = await import('../providers/RemoteMcpSkillsProvider')

    const skillsObservedEmitter = new Emitter<{
      serverId: string
      hasEnabledSkills: boolean
      scope?: { agentId: string; sessionId: string }
    }>()
    let enabledSkills: Array<{ serverId: string; uri: string }> = []

    const getAgentSpy = vi
      .spyOn(agentService, 'getAgent')
      .mockReturnValue(makeAgent({ id: 'agent-skill-obs', mcps: ['ext-skill'] }))
    const findServerSpy = vi.spyOn(mcpServerService, 'findByIdOrName').mockImplementation((entry) => {
      if (entry === 'ext-skill') {
        return {
          id: 'ext-skill',
          name: 'Skill Server',
          isActive: true,
          type: 'streamableHttp',
          baseUrl: 'http://127.0.0.1:9996/mcp'
        } as unknown as ReturnType<typeof mcpServerService.findByIdOrName>
      }
      return undefined
    })

    const listSkills = vi.fn().mockImplementation(async (serverId: string) => {
      const result = enabledSkills
      skillsObservedEmitter.fire({ serverId, hasEnabledSkills: result.length > 0 })
      return result
    })
    MockApplicationUtils.setService('McpCatalogService', {
      listSkills,
      onToolsCacheUpdated: () => ({ dispose: () => {} }),
      onSkillsObserved: (
        listener: (event: {
          serverId: string
          hasEnabledSkills: boolean
          scope?: { agentId: string; sessionId: string }
        }) => void
      ) => skillsObservedEmitter.event(listener)
    })

    const provider = new RemoteMcpSkillsProvider({ sessionId: 's-obs-1', agentId: 'agent-skill-obs' })
    const onProviderChanged = vi.fn()
    const unsubscribe = provider.subscribeChanges(onProviderChanged)
    const evalCtx = { sessionId: 's-obs-1', agentId: 'agent-skill-obs', headless: false, disabledTools: [] }

    let freshProvider: InstanceType<typeof RemoteMcpSkillsProvider> | undefined
    let freshUnsub: (() => void) | undefined
    try {
      // 1. Initial empty probe caches false; subsequent steady-state listTools hits cache.
      expect(await provider.listTools(evalCtx)).toEqual([])
      expect(listSkills).toHaveBeenCalledTimes(1)
      expect(await provider.listTools(evalCtx)).toEqual([])
      expect(listSkills).toHaveBeenCalledTimes(1)

      // 2. Unrelated server observation must not invalidate cache or trigger a broadcast.
      skillsObservedEmitter.fire({ serverId: 'ext-unrelated', hasEnabledSkills: true })
      expect(onProviderChanged).not.toHaveBeenCalled()
      expect(await provider.listTools(evalCtx)).toEqual([])
      expect(listSkills).toHaveBeenCalledTimes(1)

      // 3. Same cached state observation must not invalidate cache or trigger a broadcast.
      skillsObservedEmitter.fire({ serverId: 'ext-skill', hasEnabledSkills: false })
      expect(onProviderChanged).not.toHaveBeenCalled()
      expect(await provider.listTools(evalCtx)).toEqual([])
      expect(listSkills).toHaveBeenCalledTimes(1)

      // 4. Hosted mount observation from a different agent scope must be ignored.
      skillsObservedEmitter.fire({
        serverId: 'ext-skill',
        hasEnabledSkills: true,
        scope: { agentId: 'other-agent', sessionId: 'other-session' }
      })
      expect(onProviderChanged).not.toHaveBeenCalled()
      expect(await provider.listTools(evalCtx)).toEqual([])
      expect(listSkills).toHaveBeenCalledTimes(1)

      // 5. Server publishes first skill (no resources/list_changed, no mcpServerService.onChanged).
      enabledSkills = [{ serverId: 'ext-skill', uri: 'skill://demo/SKILL.md' }]
      skillsObservedEmitter.fire({ serverId: 'ext-skill', hasEnabledSkills: true })
      expect(onProviderChanged).toHaveBeenCalledTimes(1)

      const enabledTools = await provider.listTools(evalCtx)
      expect(enabledTools.map((t) => t.rawToolName).sort()).toEqual([
        'list_mcp_skills',
        'load_mcp_skill',
        'read_mcp_skill_file'
      ])
      expect(listSkills).toHaveBeenCalledTimes(2)
      // Steady-state call after refresh reuses cached presence.
      expect((await provider.listTools(evalCtx)).length).toBe(3)
      expect(listSkills).toHaveBeenCalledTimes(2)

      // 6. Server removes its last skill -> observation flips true -> false and hides tools.
      enabledSkills = []
      skillsObservedEmitter.fire({ serverId: 'ext-skill', hasEnabledSkills: false })
      expect(onProviderChanged).toHaveBeenCalledTimes(2)
      expect(await provider.listTools(evalCtx)).toEqual([])
      expect(listSkills).toHaveBeenCalledTimes(3)

      // 7. Fresh provider whose first listTools synchronously fires onSkillsObserved must not self-invalidate (AC2).
      enabledSkills = [{ serverId: 'ext-skill', uri: 'skill://demo/SKILL.md' }]
      freshProvider = new RemoteMcpSkillsProvider({ sessionId: 's-obs-2', agentId: 'agent-skill-obs' })
      const onFreshChanged = vi.fn()
      freshUnsub = freshProvider.subscribeChanges(onFreshChanged)
      const freshEvalCtx = { sessionId: 's-obs-2', agentId: 'agent-skill-obs', headless: false, disabledTools: [] }

      const freshTools = await freshProvider.listTools(freshEvalCtx)
      expect(freshTools.map((t) => t.rawToolName).sort()).toEqual([
        'list_mcp_skills',
        'load_mcp_skill',
        'read_mcp_skill_file'
      ])
      expect(onFreshChanged).not.toHaveBeenCalled()
      expect(listSkills).toHaveBeenCalledTimes(4)
      expect((await freshProvider.listTools(freshEvalCtx)).length).toBe(3)
      expect(listSkills).toHaveBeenCalledTimes(4)
    } finally {
      freshUnsub?.()
      await freshProvider?.dispose()
      unsubscribe()
      await provider.dispose()
      skillsObservedEmitter.dispose()
      getAgentSpy.mockRestore()
      findServerSpy.mockRestore()
    }
  })

  it('does not extend ExternalMcpProvider timeout on progress when server.longRunning is false, across callTool and forwardRequest (#31471)', async () => {
    vi.useFakeTimers()
    const { agentService } = await import('@data/services/AgentService')
    const { mcpServerService } = await import('@data/services/McpServerService')
    const { ExternalMcpProvider } = await import('../providers/ExternalMcpProvider')

    let longRunning = false
    const getAgentSpy = vi
      .spyOn(agentService, 'getAgent')
      .mockReturnValue(makeAgent({ id: 'agent-lr', mcps: ['srv-lr'], configuration: {} }))
    const findServerSpy = vi.spyOn(mcpServerService, 'findByIdOrName').mockImplementation((entry) => {
      if (entry === 'srv-lr') {
        return {
          id: 'srv-lr',
          name: 'Report Server',
          isActive: true,
          timeout: 1,
          longRunning,
          type: 'streamableHttp',
          baseUrl: 'http://127.0.0.1:9994/mcp'
        } as unknown as ReturnType<typeof mcpServerService.findByIdOrName>
      }
      return undefined
    })

    // Simulate a tool that emits progress every 330ms and finishes at 1400ms unless aborted.
    const simulateProgressTool = (
      signal: AbortSignal,
      emitProgress: (progress: number, total: number) => void
    ): Promise<{ content: Array<{ type: 'text'; text: string }> }> =>
      new Promise((resolve, reject) => {
        const timers: NodeJS.Timeout[] = []
        const cleanup = () => {
          for (const t of timers) clearTimeout(t)
        }
        const onAbort = () => {
          cleanup()
          reject(signal.reason ?? new Error('aborted'))
        }
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
        for (let step = 1; step <= 4; step++) {
          timers.push(setTimeout(() => emitProgress(step, 4), step * 330))
        }
        timers.push(
          setTimeout(() => {
            signal.removeEventListener('abort', onAbort)
            resolve({ content: [{ type: 'text', text: 'Report complete' }] })
          }, 1_400)
        )
      })

    const callToolMock = vi.fn(
      (args: { signal: AbortSignal; onProgress?: (p: { progress: number; total?: number }) => void }) =>
        simulateProgressTool(args.signal, (progress, total) => args.onProgress?.({ progress, total }))
    )
    const forwardRequestMock = vi.fn(
      (
        _serverId: string,
        _method: string,
        _params: Record<string, unknown>,
        opts: { signal: AbortSignal; onProgress?: (progress: number, total?: number) => void }
      ) => simulateProgressTool(opts.signal, (progress, total) => opts.onProgress?.(progress, total))
    )
    MockApplicationUtils.setService('McpRuntimeService', {
      callTool: callToolMock,
      forwardRequest: forwardRequestMock
    })

    const descriptor = {
      canonicalKey: 'ext:srv-lr/report',
      wirePrefix: 'ext_report_server',
      rawToolName: 'report',
      serverDisplayName: 'Report Server',
      target: {
        kind: 'external' as const,
        serverId: 'srv-lr',
        serverName: 'Report Server',
        wireServerName: 'ext_report_server',
        resolvePolicyTool: (name: string) => ({ name })
      },
      tool: { name: 'report', inputSchema: { type: 'object' as const, properties: {} } },
      providerId: 'external-mcps'
    }

    const provider = new ExternalMcpProvider({ sessionId: 's-lr', agentId: 'agent-lr' })
    try {
      // 1. callTool with longRunning=false: relays progress but still times out at 1s.
      const relayedWhenOff: number[] = []
      const callOff = provider.callTool(
        descriptor,
        {},
        {
          sessionId: 's-lr',
          agentId: 'agent-lr',
          headless: false,
          disabledTools: [],
          signal: new AbortController().signal,
          interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          permissionMode: () => 'default',
          onProgress: (p) => {
            relayedWhenOff.push(p.progress)
          }
        }
      )
      const callOffRejection = expect(callOff).rejects.toThrow(/timed out/i)
      await vi.advanceTimersByTimeAsync(1_400)
      await callOffRejection
      expect(relayedWhenOff).toEqual([1, 2, 3])

      // 2. forwardRequest with longRunning=false: also times out at 1s despite progress notifications.
      const forwardOff = provider.callTool(
        descriptor,
        {},
        {
          sessionId: 's-lr',
          agentId: 'agent-lr',
          headless: false,
          disabledTools: [],
          signal: new AbortController().signal,
          interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          permissionMode: () => 'default',
          clientCapabilities: { elicitation: {} }
        }
      )
      const forwardOffRejection = expect(forwardOff).rejects.toThrow(/timed out/i)
      await vi.advanceTimersByTimeAsync(1_400)
      await forwardOffRejection

      // 3. Toggling longRunning=true live allows progress to extend the 1s timeout and finish at 1.4s.
      longRunning = true
      const callOn = provider.callTool(
        descriptor,
        {},
        {
          sessionId: 's-lr',
          agentId: 'agent-lr',
          headless: false,
          disabledTools: [],
          signal: new AbortController().signal,
          interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          permissionMode: () => 'default'
        }
      )
      const callOnCompletion = expect(callOn).resolves.toMatchObject({
        content: [{ type: 'text', text: 'Report complete' }]
      })
      await vi.advanceTimersByTimeAsync(1_400)
      await callOnCompletion

      const forwardOn = provider.callTool(
        descriptor,
        {},
        {
          sessionId: 's-lr',
          agentId: 'agent-lr',
          headless: false,
          disabledTools: [],
          signal: new AbortController().signal,
          interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          permissionMode: () => 'default',
          clientCapabilities: { elicitation: {} }
        }
      )
      const forwardOnCompletion = expect(forwardOn).resolves.toMatchObject({
        content: [{ type: 'text', text: 'Report complete' }]
      })
      await vi.advanceTimersByTimeAsync(1_400)
      await forwardOnCompletion
    } finally {
      provider.dispose()
      vi.useRealTimers()
      getAgentSpy.mockRestore()
      findServerSpy.mockRestore()
    }
  })

  it('AutomationProvider exposes automation when either browser or computer use is enabled and blocks when both are disabled', async () => {
    const { AutomationProvider } = await import('../providers/AutomationProvider')
    const provider = new AutomationProvider({
      sessionId: 's-auto',
      agentId: 'agent-auto',
      isBrowserAllowed: () => true,
      isComputerAllowed: () => true
    })
    const dummyDescriptor = {
      canonicalKey: 'automation/js',
      wirePrefix: 'automation',
      rawToolName: 'js',
      target: { kind: 'builtin' as const, serverId: CHERRY_MCP_SERVER.AUTOMATION },
      tool: { name: 'js', inputSchema: { type: 'object' as const } },
      providerId: provider.id
    }
    try {
      expect(provider.hasPotentialTools()).toBe(true)
      expect(
        provider.prepareCall(
          dummyDescriptor,
          {},
          {
            sessionId: 's-auto',
            agentId: 'agent-auto',
            headless: false,
            disabledTools: ['mcp__browser']
          }
        )
      ).toEqual({})
      expect(
        provider.prepareCall(
          dummyDescriptor,
          {},
          {
            sessionId: 's-auto',
            agentId: 'agent-auto',
            headless: false,
            disabledTools: ['mcp__computer']
          }
        )
      ).toEqual({})
      expect(
        provider.prepareCall(
          dummyDescriptor,
          {},
          {
            sessionId: 's-auto',
            agentId: 'agent-auto',
            headless: false,
            disabledTools: ['mcp__browser', 'mcp__computer']
          }
        )
      ).toEqual({ error: 'Automation control is disabled for this agent.' })
    } finally {
      await provider.dispose()
    }
  })
})
