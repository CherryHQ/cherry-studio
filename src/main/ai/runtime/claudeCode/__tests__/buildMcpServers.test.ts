import type * as NodeFs from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import path from 'node:path'

import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk'
import type { Client } from '@modelcontextprotocol/client'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as AssistantServer from '@main/ai/mcp/servers/assistant'
import { isMcpToolDisallowed } from '@main/ai/tools/adapters/claudeCode/toolConditions'
import type * as KnowledgeLookup from '@main/ai/tools/knowledgeLookup'
import { AGENT_TYPES, type AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { McpServer } from '@shared/data/types/mcpServer'

const {
  mockGetAgent,
  mockGetPathStatus,
  mockMkdir,
  mockRealpath,
  mockGetPath,
  mockPreferenceGet,
  mockListOrOutlineKnowledge,
  mockEnsureManagedDirectory,
  mockCallMcpTool
} = vi.hoisted(() => ({
  mockGetAgent: vi.fn(),
  mockGetPathStatus: vi.fn(),
  mockMkdir: vi.fn(),
  mockRealpath: vi.fn(),
  mockGetPath: vi.fn(() => resolvePath('/tmp/managed-workspaces')),
  mockPreferenceGet: vi.fn(() => undefined),
  mockListOrOutlineKnowledge: vi.fn(),
  mockEnsureManagedDirectory: vi.fn(),
  mockCallMcpTool: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>()
  return {
    ...actual,
    default: actual,
    promises: {
      ...actual.promises,
      mkdir: mockMkdir,
      realpath: mockRealpath
    }
  }
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const module = mockApplicationFactory({
    PreferenceService: { get: mockPreferenceGet }
  })
  const docsTools = ['search.docs', 'fetch'].map((name) => ({ name, inputSchema: { type: 'object' } }))
  const mcpServices: Record<string, unknown> = {
    McpCatalogService: {
      listTools: () => docsTools,
      listPrompts: async () => [{ name: 'summarize' }],
      listResources: async () => [{ name: 'document', uri: 'docs://document' }],
      onToolsCacheUpdated: () => ({ dispose: vi.fn() })
    },
    McpRuntimeService: {
      callTool: mockCallMcpTool,
      getConnectedServerInstructions: () => undefined,
      onCatalogChanged: () => ({ dispose: vi.fn() }),
      onResourceUpdated: () => ({ dispose: vi.fn() })
    }
  }
  return {
    ...module,
    application: {
      ...module.application,
      get: (name: string) =>
        name === 'AgentSessionRuntimeService'
          ? { getTurnTrustedNotifyChannels: () => undefined }
          : (mcpServices[name] ?? module.application.get(name)),
      getPath: mockGetPath
    }
  }
})

vi.mock('@main/utils/file', () => ({
  getPathStatus: mockGetPathStatus
}))

vi.mock('@main/ai/agents/agentDataDirectory', () => ({
  ensureAgentDataDirectory: vi.fn(),
  ensureAgentStorageDirectory: mockEnsureManagedDirectory
}))

vi.mock('@main/i18n', () => ({
  getAppLanguage: vi.fn(() => 'en-US'),
  t: vi.fn((key: string, vars?: { path?: string }) => `${key}:${vars?.path ?? ''}`)
}))

// Exercise the server factories eagerly: the real serveStdio only builds a
// server once a wire handshake arrives, which a unit test cannot drive.
vi.mock('@modelcontextprotocol/server/stdio', () => ({
  serveStdio: (
    factory: () => { connect: (transport: unknown) => Promise<unknown> },
    options?: { transport?: unknown }
  ) => factory().connect(options?.transport)
}))

vi.mock('@main/ai/mcp/servers/assistant', () => ({
  createAssistantServer: vi.fn()
}))

vi.mock('@main/ai/mcp/servers/AssistantFileToolsServer', () => ({
  createAssistantFileToolsServer: vi.fn()
}))

vi.mock('@data/services/AgentChannelService', () => ({
  agentChannelService: { findBySessionId: vi.fn(() => null), listChannels: vi.fn().mockResolvedValue([]) }
}))

vi.mock('@data/services/AgentService', () => ({
  agentService: { getAgent: mockGetAgent }
}))

// Spread the real module so the kb_* tool descriptions/schemas stay genuine; only the core call is
// spied, to observe the id set the scope closure actually hands down.
vi.mock('@main/ai/tools/knowledgeLookup', async (importOriginal) => ({
  ...(await importOriginal<typeof KnowledgeLookup>()),
  listOrOutlineKnowledge: mockListOrOutlineKnowledge
}))

const {
  AgentSessionWorkspaceError,
  adjustAllowedToolsForMcp,
  assertClaudeCodeWorkspaceDirectory,
  buildMcpServers,
  prepareClaudeCodeWorkspaceDirectory
} = await import('../settingsBuilder')
const { resolveMountedMcpServers } = await import('@main/ai/agents/builtin/builtinAgentCapabilities')

const agent = { id: 'agent-1', mcps: [] } as unknown as AgentEntity
const session = {
  id: 'sess-1',
  agentId: 'agent-1',
  workspaceId: 'ws-1',
  workspace: {
    id: 'ws-1',
    name: 'Workspace',
    path: resolvePath('/tmp/workspace'),
    type: 'user',
    orderKey: 'a0',
    createdAt: '2026-05-20T00:00:00.000Z',
    updatedAt: '2026-05-20T00:00:00.000Z'
  }
} as unknown as AgentSessionEntity

function makeSession(path: string, type: 'user' | 'system' = 'user'): AgentSessionEntity {
  return {
    id: 'sess-workspace',
    agentId: 'agent-1',
    workspaceId: 'ws-1',
    workspace: {
      id: 'ws-1',
      name: 'Workspace',
      path,
      type,
      orderKey: 'a0',
      createdAt: '2026-05-20T00:00:00.000Z',
      updatedAt: '2026-05-20T00:00:00.000Z'
    }
  } as unknown as AgentSessionEntity
}

const WITHOUT_HOST_TOOLS: ReadonlySet<string> = new Set(['cherry-tools', 'agent-memory', 'skills', 'mcp-manager'])
const WITH_HOST_TOOLS: ReadonlySet<string> = new Set([...WITHOUT_HOST_TOOLS, 'assistant', 'assistant-files'])

describe('resolveMountedMcpServers', () => {
  it('withdraws Cherry Assistant host servers once the session is channel-linked', () => {
    const agentRef = { type: 'claude-code', configuration: { builtin_role: 'assistant' } } as never
    expect(resolveMountedMcpServers(agentRef, { channelLinked: false }).has('assistant')).toBe(true)
    expect(resolveMountedMcpServers(agentRef, { channelLinked: true }).has('assistant')).toBe(false)
  })
})

describe('adjustAllowedToolsForMcp', () => {
  it('lists auto-approved cherry-tools + agent-memory for every agent, excluding the mutating kb_manage', () => {
    const allowed = adjustAllowedToolsForMcp(WITHOUT_HOST_TOOLS, [])

    // The mutating kb_manage tool must NOT be pre-approved by the SDK allowlist — it requires
    // per-call approval via canUseTool. A bare wildcard would silently re-include it.
    expect(allowed).not.toContain('mcp__cherry-tools__kb_manage')
    expect(allowed).not.toContain('mcp__cherry-tools__*')
    // read-only skill search is auto-approved; the mutating install_skill stays on per-call approval.

    expect(allowed).not.toContain('mcp__skills__install_skill')
    // install_mcp_server can launch an arbitrary local command — never pre-approved.
    expect(allowed).not.toContain('mcp__mcp-manager__install_mcp_server')
  })

  it('auto-approves only read-only Assistant tools', () => {
    const allowed = adjustAllowedToolsForMcp(WITH_HOST_TOOLS, [])

    expect(allowed).not.toContain('mcp__cherry-tools__kb_manage')
    expect(allowed).not.toContain('mcp__cherry-tools__*')
    expect(allowed).not.toContain('mcp__assistant__apply_setting')
    expect(allowed).not.toContain('mcp__assistant__create_agent')
    // diagnose reads local logs/source/config — it must go through per-call approval, so neither
    // the tool itself nor an assistant namespace wildcard may appear in the SDK pre-approval list.
    expect(allowed).not.toContain('mcp__assistant__diagnose')
    expect(allowed).not.toContain('mcp__assistant__*')

    expect(allowed).not.toContain('mcp__assistant-files__save_attachment')
    expect(allowed).not.toContain('mcp__assistant-files__*')
  })

  it('removes an exact disabled tool without affecting sibling auto-approvals', () => {
    const allowed = adjustAllowedToolsForMcp(WITHOUT_HOST_TOOLS, ['mcp__cherry-tools__web_fetch'])

    expect(allowed).not.toContain('mcp__cherry-tools__web_fetch')
    expect(allowed).toContain('mcp__cherry-tools__web_search')
  })

  it.each(['mcp__cherry-tools', 'mcp__cherry-tools__*'])('removes server-wide disabled tools for %s', (rule) => {
    const allowed = adjustAllowedToolsForMcp(WITHOUT_HOST_TOOLS, [rule])

    expect(allowed.some((toolName) => toolName.startsWith('mcp__cherry-tools__'))).toBe(false)
    expect(allowed).toContain('mcp__agent-memory__memory')
  })

  it('removes every MCP auto-approval for the global disabled rule', () => {
    expect(adjustAllowedToolsForMcp(WITH_HOST_TOOLS, ['mcp__*'])).toEqual([])
  })

  it('does not let the memory auto-approval override an exact disabled tool', () => {
    const allowed = adjustAllowedToolsForMcp(WITHOUT_HOST_TOOLS, ['mcp__agent-memory__memory'])

    expect(allowed).not.toContain('mcp__agent-memory__memory')
  })
})

describe('buildMcpServers', () => {
  beforeEach(() => {
    mockGetAgent.mockReset()
  })

  it('serves memory tools and instructions when mounted', async () => {
    const agentDataDirectory = resolvePath('/data/Agents/agent-1')
    const result = buildMcpServers(session, agent, WITHOUT_HOST_TOOLS, undefined, undefined, agentDataDirectory)
    expect(Object.keys(result ?? {})).toEqual(expect.arrayContaining(['cherry-tools', 'agent-memory', 'skills']))
    const { instance } = result!['agent-memory'] as McpSdkServerConfigWithInstance
    const client = await connectMcpTestClient(instance)
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['memory'])
    expect(client.getInstructions()).toContain(path.join(agentDataDirectory, 'memory', 'FACT.md'))
    await client.close()
  })

  it.each(AGENT_TYPES)('omits memory entirely for an opted-out %s agent', (type) => {
    const disabledAgent = { ...agent, type, configuration: {}, disabledTools: ['mcp__agent-memory__memory'] }
    const mounted = resolveMountedMcpServers(disabledAgent, { channelLinked: false })

    expect(buildMcpServers(session, disabledAgent, mounted)?.['agent-memory']).toBeUndefined()
  })

  it('mounts mcp-manager only when the session resolved it, never off the agent role', () => {
    expect(buildMcpServers(session, agent, WITHOUT_HOST_TOOLS)?.['mcp-manager']).toBeDefined()
    const sealed = new Set([...WITHOUT_HOST_TOOLS].filter((name) => name !== 'mcp-manager'))
    expect(buildMcpServers(session, agent, sealed)?.['mcp-manager']).toBeUndefined()
  })

  it('defaults the assistant server to the session effective model, not just the agent default (#20819 port)', async () => {
    const { createAssistantServer } = await import('@main/ai/mcp/servers/assistant')
    const createMock = vi.mocked(createAssistantServer)
    createMock.mockReturnValue({
      connect: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined)
    } as never)
    const withOverride = { ...session, model: 'provider::session-model' } as unknown as AgentSessionEntity
    const agentWithModel = { ...agent, model: 'provider::agent-model' } as unknown as AgentEntity

    // A session-level override steers the assistant default even though the
    // agent's own model is unchanged.
    createMock.mockClear()
    const result = buildMcpServers(
      withOverride,
      agentWithModel,
      WITH_HOST_TOOLS,
      undefined,
      undefined,
      '/data/Agents/agent-1'
    )
    const cfg = result!['assistant'] as McpSdkServerConfigWithInstance
    await cfg.instance.connect({} as never).catch(() => undefined)
    expect(createMock).toHaveBeenCalledWith('provider::session-model', undefined, undefined)

    // An explicit effectiveModelId (connection override) beats the session override.
    createMock.mockClear()
    const result2 = buildMcpServers(
      withOverride,
      agentWithModel,
      WITH_HOST_TOOLS,
      undefined,
      undefined,
      '/data/Agents/agent-1',
      [],
      undefined,
      'provider::connection-model'
    )
    const cfg2 = result2!['assistant'] as McpSdkServerConfigWithInstance
    await cfg2.instance.connect({} as never).catch(() => undefined)
    expect(createMock).toHaveBeenCalledWith('provider::connection-model', undefined, undefined)
  })

  // Each call opens a new connection, so the per-connection tool decisions re-read the Agent.
  const clients: Client[] = []
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()))
  })
  async function serverClient(result: ReturnType<typeof buildMcpServers>, serverKey: string): Promise<Client> {
    if (!result) throw new Error('buildMcpServers returned no servers')
    const { instance } = result[serverKey] as McpSdkServerConfigWithInstance
    const client = await connectMcpTestClient(instance)
    clients.push(client)
    return client
  }

  async function cherryToolNames(result: ReturnType<typeof buildMcpServers>): Promise<string[]> {
    const { tools } = await (await serverClient(result, 'cherry-tools')).listTools()
    return tools.map((tool) => tool.name)
  }

  const docsServer = { id: 'e63d49a7-5d1b-4ab8-8678-1e646ed5220d', name: 'Docs', isActive: true } satisfies McpServer
  const docsAgent = { ...agent, mcps: ['docs.v2'] }
  const mcpServerSnapshots = new Map([['docs.v2', docsServer]])

  function buildWithDocs(rule: string) {
    return buildMcpServers(
      session,
      docsAgent,
      WITHOUT_HOST_TOOLS,
      mcpServerSnapshots,
      undefined,
      undefined,
      [],
      undefined,
      undefined,
      (serverKey, wireToolName) => !isMcpToolDisallowed(serverKey, wireToolName, [rule])
    )
  }

  it('matches a normalized external record key and wire name while forwarding enabled calls', async () => {
    mockCallMcpTool.mockResolvedValueOnce({ content: [{ type: 'text', text: 'done' }] })
    const client = await serverClient(buildWithDocs('mcp__docs_v2__search_docs'), 'docs.v2')

    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['fetch'])
    expect(await client.callTool({ name: 'fetch', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'done' }]
    })
    expect(mockCallMcpTool).toHaveBeenCalledWith(expect.objectContaining({ serverId: docsServer.id, name: 'fetch' }))
  })

  it.each(['mcp__Docs__search_docs', 'mcp__Docs__*'])('keeps tools visible for display-name rule %s', async (rule) => {
    const client = await serverClient(buildWithDocs(rule), 'docs.v2')
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['search.docs', 'fetch'])
  })

  it.each(['mcp__docs_v2', 'mcp__docs_v2__*'])('hides only external tools under server rule %s', async (rule) => {
    const servers = buildWithDocs(rule)
    const client = await serverClient(servers, 'docs.v2')

    expect(client.getServerCapabilities()?.tools).toBeDefined()
    expect(await client.request({ method: 'tools/list' })).toEqual({ tools: [] })
    expect(await client.listPrompts()).toEqual({ prompts: [{ name: 'summarize' }] })
    expect(await client.listResources()).toEqual({ resources: [{ name: 'document', uri: 'docs://document' }] })
    expect(await cherryToolNames(servers)).toContain('web_search')
  })

  it('keeps all mounted servers serving an empty tool list under the global wildcard', async () => {
    const servers = buildWithDocs('mcp__*')
    const expectedKeys = [...WITHOUT_HOST_TOOLS, 'docs.v2'].sort()
    expect(Object.keys(servers ?? {}).sort()).toEqual(expectedKeys)

    for (const serverKey of expectedKeys) {
      const client = await serverClient(servers, serverKey)
      expect(client.getServerCapabilities()?.tools, serverKey).toBeDefined()
      expect(await client.request({ method: 'tools/list' }), serverKey).toEqual({ tools: [] })
    }
  })

  it('hides only navigate on the assistant server under an exact rule', async () => {
    const { createAssistantServer } = await import('@main/ai/mcp/servers/assistant')
    const actual = await vi.importActual<typeof AssistantServer>('@main/ai/mcp/servers/assistant')
    const createMock = vi.mocked(createAssistantServer)
    const assistant = { ...agent, type: 'claude-code', configuration: { builtin_role: 'assistant' } } as AgentEntity

    createMock.mockImplementationOnce(actual.createAssistantServer)
    const unfiltered = await serverClient(buildMcpServers(session, assistant, WITH_HOST_TOOLS), 'assistant')
    const { tools } = await unfiltered.listTools()
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['navigate', 'product_info']))

    createMock.mockImplementationOnce(actual.createAssistantServer)
    const filtered = await serverClient(
      buildMcpServers(
        session,
        assistant,
        WITH_HOST_TOOLS,
        undefined,
        undefined,
        undefined,
        [],
        undefined,
        undefined,
        (serverKey, wireToolName) => !isMcpToolDisallowed(serverKey, wireToolName, ['mcp__assistant__navigate'])
      ),
      'assistant'
    )
    expect((await filtered.listTools()).tools).toEqual(tools.filter((tool) => tool.name !== 'navigate'))
  })

  it('hides the kb_* tools from cherry-tools when the agent has no bound knowledge base', async () => {
    mockGetAgent.mockReturnValue(agent)
    const names = await cherryToolNames(buildMcpServers(session, agent, WITHOUT_HOST_TOOLS))

    expect(names).not.toContain('kb_search')
    expect(names).not.toContain('kb_manage')
  })

  it('exposes the kb_* tools from cherry-tools when the agent is bound to a knowledge base', async () => {
    const boundAgent = { id: 'agent-1', mcps: [], knowledgeBaseIds: ['kb_a'] } as unknown as AgentEntity
    mockGetAgent.mockReturnValue(boundAgent)
    const names = await cherryToolNames(buildMcpServers(session, boundAgent, WITHOUT_HOST_TOOLS))
    expect(names).toEqual(expect.arrayContaining(['kb_search', 'kb_read', 'kb_list', 'kb_manage']))
  })

  it('exposes the kb_* tools from a frozen composer selection when the Agent has no binding', async () => {
    mockGetAgent.mockReturnValue(agent)
    const names = await cherryToolNames(
      buildMcpServers(session, agent, WITHOUT_HOST_TOOLS, undefined, undefined, undefined, ['kb-selected'])
    )

    expect(names).toEqual(expect.arrayContaining(['kb_search', 'kb_read', 'kb_list', 'kb_manage']))
  })

  it('revokes unrestricted knowledge access when the built-in Assistant is deleted', async () => {
    const assistant = {
      id: 'agent-1',
      mcps: [],
      knowledgeBaseIds: [],
      configuration: { builtin_role: 'assistant' }
    } as unknown as AgentEntity
    mockGetAgent.mockReturnValue(assistant)
    const servers = buildMcpServers(session, assistant, WITH_HOST_TOOLS)

    expect(await cherryToolNames(servers)).toContain('kb_search')

    mockGetAgent.mockReturnValue(undefined)
    expect(await cherryToolNames(servers)).not.toContain('kb_search')
  })

  /** Run kb_list through the server and report the id set the scope closure handed to the core. */
  async function scopePassedToKnowledgeCore(result: ReturnType<typeof buildMcpServers>): Promise<readonly string[]> {
    mockListOrOutlineKnowledge.mockReset().mockResolvedValue({ bases: [] })
    await (await serverClient(result, 'cherry-tools')).callTool({ name: 'kb_list', arguments: {} })
    expect(mockListOrOutlineKnowledge).toHaveBeenCalledTimes(1)
    return mockListOrOutlineKnowledge.mock.calls[0][1]
  }

  // Tool *visibility* cannot catch a swapped `resolveKnowledgeBaseScope(selected, configured)` here —
  // both orders leave the scope non-empty, so the tools show up either way while the trust boundary
  // silently inverts. These two pin the resolved id set instead.
  it('narrows a bound Agent to the frozen composer selection', async () => {
    const boundAgent = { id: 'agent-1', mcps: [], knowledgeBaseIds: ['kb-a', 'kb-b'] } as unknown as AgentEntity
    mockGetAgent.mockReturnValue(boundAgent)

    const scope = await scopePassedToKnowledgeCore(
      buildMcpServers(session, boundAgent, WITHOUT_HOST_TOOLS, undefined, undefined, undefined, ['kb-a'])
    )

    expect(scope).toEqual(['kb-a'])
  })

  it('keeps the Agent binding when the frozen composer selection falls outside it', async () => {
    const boundAgent = { id: 'agent-1', mcps: [], knowledgeBaseIds: ['kb-bound'] } as unknown as AgentEntity
    mockGetAgent.mockReturnValue(boundAgent)

    const scope = await scopePassedToKnowledgeCore(
      buildMcpServers(session, boundAgent, WITHOUT_HOST_TOOLS, undefined, undefined, undefined, ['kb-selected'])
    )

    expect(scope).toEqual(['kb-bound'])
    expect(scope).not.toContain('kb-selected')
  })

  it('fails closed when the Agent backing a frozen composer selection is deleted', async () => {
    mockGetAgent.mockReturnValueOnce(agent).mockReturnValueOnce(undefined)
    const servers = buildMcpServers(session, agent, WITHOUT_HOST_TOOLS, undefined, undefined, undefined, [
      'kb-selected'
    ])

    expect(await cherryToolNames(servers)).toContain('kb_search')
    expect(await cherryToolNames(servers)).not.toContain('kb_search')
  })

  it('re-reads knowledge bindings for each new cherry-tools connection', async () => {
    const boundAgent = { id: 'agent-1', mcps: [], knowledgeBaseIds: ['kb_a'] } as unknown as AgentEntity
    mockGetAgent.mockReturnValueOnce(boundAgent).mockReturnValueOnce({ ...boundAgent, knowledgeBaseIds: [] })
    const servers = buildMcpServers(session, boundAgent, WITHOUT_HOST_TOOLS)

    expect(await cherryToolNames(servers)).toContain('kb_read')
    expect(await cherryToolNames(servers)).not.toContain('kb_read')
  })

  it('injects assistant file tools only for Cherry Assistant sessions', () => {
    const plain = buildMcpServers(session, agent, WITHOUT_HOST_TOOLS)
    const assistant = buildMcpServers(session, agent, WITH_HOST_TOOLS)

    expect(plain?.['assistant-files']).toBeUndefined()
    expect(assistant?.assistant).toBeDefined()
    expect(assistant?.['assistant-files']).toBeDefined()
  })
})

describe('prepareClaudeCodeWorkspaceDirectory', () => {
  const managedRoot = path.resolve('/tmp/managed-workspaces')

  beforeEach(() => {
    mockGetPathStatus.mockReset()
    mockMkdir.mockReset()
    mockRealpath.mockReset()
    mockRealpath.mockImplementation(async (targetPath: string) => targetPath)
    mockGetPath.mockReturnValue(managedRoot)
    mockEnsureManagedDirectory.mockImplementation(async (root: string, target: string) => {
      const [resolvedRoot, resolvedTarget] = await Promise.all([mockRealpath(root), mockRealpath(target)])
      const relative = path.relative(resolvedRoot, resolvedTarget)
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error('managed path escape')
      }
      await mockMkdir(target, { recursive: true })
    })
  })

  it('does not create a missing user workspace', async () => {
    mockGetPathStatus.mockResolvedValueOnce({ ok: false, reason: 'missing' })

    await expect(
      prepareClaudeCodeWorkspaceDirectory(makeSession(resolvePath('/tmp/user-workspace'), 'user'))
    ).rejects.toBeInstanceOf(AgentSessionWorkspaceError)

    expect(mockMkdir).not.toHaveBeenCalled()
  })

  it('creates a missing system workspace before asserting it', async () => {
    const workspacePath = path.join(managedRoot, 'sess-workspace')
    mockGetPathStatus.mockResolvedValueOnce({ ok: true, kind: 'directory' })
    mockMkdir.mockResolvedValueOnce(undefined)

    await prepareClaudeCodeWorkspaceDirectory(makeSession(workspacePath, 'system'))

    expect(mockMkdir).toHaveBeenCalledWith(workspacePath, { recursive: true })
  })

  it('rejects system workspace paths outside the managed root', async () => {
    await expect(
      prepareClaudeCodeWorkspaceDirectory(makeSession(resolvePath('/tmp/outside'), 'system'))
    ).rejects.toBeInstanceOf(AgentSessionWorkspaceError)

    expect(mockGetPathStatus).not.toHaveBeenCalled()
    expect(mockMkdir).not.toHaveBeenCalled()
  })

  it('rejects system workspace symlinks that resolve outside the managed root', async () => {
    const workspacePath = path.join(managedRoot, 'sess-link')
    mockRealpath.mockImplementation(async (targetPath: string) => {
      if (targetPath === managedRoot) return managedRoot
      if (targetPath === workspacePath) return path.resolve('/tmp/outside-workspace')
      return targetPath
    })

    await expect(prepareClaudeCodeWorkspaceDirectory(makeSession(workspacePath, 'system'))).rejects.toBeInstanceOf(
      AgentSessionWorkspaceError
    )

    expect(mockGetPathStatus).not.toHaveBeenCalled()
    expect(mockMkdir).not.toHaveBeenCalled()
  })

  it('keeps assertClaudeCodeWorkspaceDirectory as pure validation', async () => {
    mockGetPathStatus.mockResolvedValueOnce({ ok: false, reason: 'missing' })

    await expect(assertClaudeCodeWorkspaceDirectory('sess-1', resolvePath('/tmp/missing'))).rejects.toBeInstanceOf(
      AgentSessionWorkspaceError
    )

    expect(mockMkdir).not.toHaveBeenCalled()
  })
})
