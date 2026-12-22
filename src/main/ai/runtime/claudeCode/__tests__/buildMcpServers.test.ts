import type * as NodeFs from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import path from 'node:path'

import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk'
import type { Client } from '@modelcontextprotocol/client'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as KnowledgeLookup from '@main/ai/tools/knowledgeLookup'
import { AGENT_TYPES, type AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

const {
  mockGetAgent,
  mockGetPathStatus,
  mockMkdir,
  mockRealpath,
  mockGetPath,
  mockPreferenceGet,
  mockListOrOutlineKnowledge,
  mockEnsureManagedDirectory
} = vi.hoisted(() => ({
  mockGetAgent: vi.fn(),
  mockGetPathStatus: vi.fn(),
  mockMkdir: vi.fn(),
  mockRealpath: vi.fn(),
  mockGetPath: vi.fn(() => resolvePath('/tmp/managed-workspaces')),
  mockPreferenceGet: vi.fn(() => undefined),
  mockListOrOutlineKnowledge: vi.fn(),
  mockEnsureManagedDirectory: vi.fn()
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
  return {
    ...module,
    application: {
      ...module.application,
      get: (name: string) =>
        name === 'AgentSessionRuntimeService'
          ? { getTurnTrustedNotifyChannels: () => undefined }
          : module.application.get(name),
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
  registerAppHostTools: vi.fn(),
  registerWorkspaceHostTools: vi.fn()
}))

vi.mock('@main/ai/mcp/servers/AssistantFileToolsServer', () => ({
  registerAssistantFileTools: vi.fn()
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

const WITHOUT_HOST_TOOLS: ReadonlySet<string> = new Set([
  'workspace',
  'knowledge',
  'schedules',
  'extensions',
  'files',
  'web-search',
  'image-generation',
  'gen-ui'
])
const WITH_HOST_TOOLS: ReadonlySet<string> = new Set([...WITHOUT_HOST_TOOLS, 'app'])

describe('resolveMountedMcpServers', () => {
  it('withdraws Cherry Assistant host servers once the session is channel-linked', () => {
    const agentRef = { type: 'claude-code', configuration: { builtin_role: 'assistant' } } as never
    expect(resolveMountedMcpServers(agentRef, { channelLinked: false }).has('app')).toBe(true)
    expect(resolveMountedMcpServers(agentRef, { channelLinked: true }).has('app')).toBe(false)
  })
})

const { builtinMcpContext } = await import('@main/ai/agents/builtin/builtinMcpContext')
const { automaticMcpNames } = await import('@main/ai/toolApproval/claudeGate')

describe('Claude MCP approval defaults', () => {
  function allowedFor(disabledTools: string[], host = false) {
    const context = builtinMcpContext(
      { ...agent, type: 'claude-code', configuration: host ? { builtin_role: 'assistant' } : {}, disabledTools },
      ['selected'],
      {
        sourceChannel: null,
        channels: [],
        allowAnyOwnedChannel: false
      }
    )
    return automaticMcpNames(context.visible, disabledTools)
  }
  it('lists only explicitly enabled auto-approvals by default', () => {
    const allowed = allowedFor([])

    expect(allowed).toContain('mcp__knowledge__kb_list')
    expect(allowed).not.toContain('mcp__knowledge__kb_manage')
    expect(allowed).not.toContain('mcp__knowledge__*')

    expect(allowed).not.toContain('mcp__extensions__install_skill')
    expect(allowed).not.toContain('mcp__extensions__install_mcp_server')
  })

  it('uses the Assistant tool defaults without granting a server wildcard', () => {
    const allowed = allowedFor([], true)
    expect(allowed).toContain('mcp__app__product_info')

    expect(allowed).toContain('mcp__knowledge__kb_list')
    expect(allowed).not.toContain('mcp__knowledge__kb_manage')
    expect(allowed).not.toContain('mcp__knowledge__*')
    expect(allowed).not.toContain('mcp__app__apply_setting')
    expect(allowed).not.toContain('mcp__workspace__create_agent')
    expect(allowed).not.toContain('mcp__app__diagnose')
    expect(allowed).not.toContain('mcp__app__*')

    expect(allowed).not.toContain('mcp__files__save_attachment')
    expect(allowed).not.toContain('mcp__files__*')
  })

  it('removes an exact disabled tool without affecting sibling auto-approvals', () => {
    const allowed = allowedFor(['mcp__web-search__web_fetch'])

    expect(allowed).not.toContain('mcp__web-search__web_fetch')
    expect(allowed).toContain('mcp__web-search__web_search')
  })

  it.each(['mcp__web-search', 'mcp__web-search__*', 'mcp__web_search__*'])(
    'removes server-wide disabled tools for %s',
    (rule) => {
      const allowed = allowedFor([rule])

      expect(allowed.some((toolName) => toolName.startsWith('mcp__web-search__'))).toBe(false)
      expect(allowed).toContain('mcp__workspace__memory')
    }
  )

  it('removes every MCP auto-approval for the global disabled rule', () => {
    expect(allowedFor(['mcp__*'], true)).toEqual([])
  })

  it('does not let the memory auto-approval override an exact disabled tool', () => {
    const allowed = allowedFor(['mcp__workspace__memory'])

    expect(allowed).not.toContain('mcp__workspace__memory')
  })
})

describe('buildMcpServers', () => {
  beforeEach(() => {
    mockGetAgent.mockReset()
  })

  it.each(['Only remember explicit requests.', ''])(
    'uses the saved memory override on the workspace server (%j)',
    async (memories) => {
      const result = buildMcpServers(
        session,
        { ...agent, configuration: { prompt_overrides: { memories } } },
        WITHOUT_HOST_TOOLS
      )
      const { instance } = result!['workspace'] as McpSdkServerConfigWithInstance
      const client = await connectMcpTestClient(instance)
      try {
        if (memories) expect(client.getInstructions() ?? '').toContain(memories)
        else expect(client.getInstructions() ?? '').not.toContain('FACT.md')
      } finally {
        await client.close()
      }
    }
  )

  it('serves memory tools and instructions when mounted', async () => {
    const agentDataDirectory = resolvePath('/data/Agents/agent-1')
    const result = buildMcpServers(session, agent, WITHOUT_HOST_TOOLS, undefined, undefined, agentDataDirectory)
    expect(Object.keys(result ?? {})).toEqual(
      expect.arrayContaining(['workspace', 'knowledge', 'schedules', 'extensions', 'files', 'web-search'])
    )
    const { instance } = result!['workspace'] as McpSdkServerConfigWithInstance
    const client = await connectMcpTestClient(instance)
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('memory')
    expect(client.getInstructions()).toContain(path.join(agentDataDirectory, 'memory', 'FACT.md'))
    await client.close()
  })

  it.each(AGENT_TYPES)('omits memory entirely for an opted-out %s agent', async (type) => {
    const disabledAgent = { ...agent, type, configuration: {}, disabledTools: ['mcp__workspace__memory'] }
    const mounted = resolveMountedMcpServers(disabledAgent, { channelLinked: false })
    const result = buildMcpServers(session, disabledAgent, mounted)
    const { instance } = result!['workspace'] as McpSdkServerConfigWithInstance
    const client = await connectMcpTestClient(instance)
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain('memory')
    } finally {
      await client.close()
    }
  })

  it('honors a saved memory opt-out under the former server name without hiding workspace tools', async () => {
    const disabledAgent = {
      ...agent,
      disabledTools: ['mcp__agent-memory__memory'],
      configuration: { prompt_overrides: { memories: 'Custom memory guidance' } }
    }
    const result = buildMcpServers(session, disabledAgent, WITHOUT_HOST_TOOLS)
    const { instance } = result!['workspace'] as McpSdkServerConfigWithInstance
    const client = await connectMcpTestClient(instance)
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name)
      expect(names).toContain('session_list')
      expect(names).not.toContain('memory')
      expect(client.getInstructions()).not.toContain('Custom memory guidance')
    } finally {
      await client.close()
    }
  })

  it('mounts extensions tools when resolved and omits open-env tools when sealed', async () => {
    const open = buildMcpServers(session, agent, WITHOUT_HOST_TOOLS)
    const { instance } = open!['extensions'] as McpSdkServerConfigWithInstance
    const openClient = await connectMcpTestClient(instance)
    try {
      expect((await openClient.listTools()).tools.map((tool) => tool.name)).toContain('install_mcp_server')
    } finally {
      await openClient.close()
    }
    const sealed = buildMcpServers(
      session,
      { ...agent, configuration: { builtin_role: 'support' } } as unknown as AgentEntity,
      WITHOUT_HOST_TOOLS
    )
    const { instance: sealedInstance } = sealed!['extensions'] as McpSdkServerConfigWithInstance
    const sealedClient = await connectMcpTestClient(sealedInstance)
    try {
      expect((await sealedClient.listTools()).tools.map((tool) => tool.name)).not.toContain('install_mcp_server')
    } finally {
      await sealedClient.close()
    }
  })

  it('defaults workspace host create tools to the session effective model, not just the agent default (#20819 port)', async () => {
    const { registerWorkspaceHostTools } = await import('@main/ai/mcp/servers/assistant')
    const registerMock = vi.mocked(registerWorkspaceHostTools)
    const withOverride = { ...session, model: 'provider::session-model' } as unknown as AgentSessionEntity
    const agentWithModel = {
      ...agent,
      type: 'claude-code',
      model: 'provider::agent-model',
      configuration: { builtin_role: 'assistant' }
    } as unknown as AgentEntity

    registerMock.mockClear()
    const result = buildMcpServers(
      withOverride,
      agentWithModel,
      WITH_HOST_TOOLS,
      undefined,
      undefined,
      '/data/Agents/agent-1'
    )
    const cfg = result!['workspace'] as McpSdkServerConfigWithInstance
    const client = await connectMcpTestClient(cfg.instance)
    await client.close()
    expect(registerMock).toHaveBeenCalledWith(expect.anything(), 'provider::session-model', expect.any(Array))

    registerMock.mockClear()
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
    const cfg2 = result2!['workspace'] as McpSdkServerConfigWithInstance
    const client2 = await connectMcpTestClient(cfg2.instance)
    await client2.close()
    expect(registerMock).toHaveBeenCalledWith(expect.anything(), 'provider::connection-model', expect.any(Array))
  })

  // Each call opens a new connection, so the per-connection tool decisions re-read the Agent.
  const clients: Client[] = []
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()))
  })
  async function serverClient(result: ReturnType<typeof buildMcpServers>, key: string): Promise<Client> {
    if (!result) throw new Error('buildMcpServers returned no servers')
    const { instance } = result[key] as McpSdkServerConfigWithInstance
    const client = await connectMcpTestClient(instance)
    clients.push(client)
    return client
  }

  async function knowledgeToolNames(result: ReturnType<typeof buildMcpServers>): Promise<string[]> {
    const { tools } = await (await serverClient(result, 'knowledge')).listTools()
    return tools.map((tool) => tool.name)
  }

  it.each(['Report the final files once.', ''])(
    'retains a resolved prompt override on initialize (%j)',
    async (guidance) => {
      mockGetAgent.mockReturnValue(agent)
      const built = buildMcpServers(
        session,
        agent,
        WITHOUT_HOST_TOOLS,
        undefined,
        undefined,
        undefined,
        [],
        undefined,
        null,
        undefined,
        undefined,
        undefined,
        { files: guidance }
      )
      const filesClient = await serverClient(built, 'files')
      const schedulesClient = await serverClient(built, 'schedules')
      expect(filesClient.getInstructions() ?? '').not.toContain('## Reporting deliverables')
      expect(schedulesClient.getInstructions()).toContain('cron')
      if (guidance) expect(filesClient.getInstructions()?.split(guidance)).toHaveLength(2)
    }
  )

  it('hides the kb_* tools from knowledge when the agent has no bound knowledge base', async () => {
    mockGetAgent.mockReturnValue(agent)
    const names = await knowledgeToolNames(buildMcpServers(session, agent, WITHOUT_HOST_TOOLS))

    expect(names).not.toContain('kb_search')
    expect(names).not.toContain('kb_manage')
  })

  it('exposes the kb_* tools from knowledge when the agent is bound to a knowledge base', async () => {
    const boundAgent = { id: 'agent-1', mcps: [], knowledgeBaseIds: ['kb_a'] } as unknown as AgentEntity
    mockGetAgent.mockReturnValue(boundAgent)
    const names = await knowledgeToolNames(buildMcpServers(session, boundAgent, WITHOUT_HOST_TOOLS))
    expect(names).toEqual(expect.arrayContaining(['kb_search', 'kb_read', 'kb_list', 'kb_manage']))
  })

  it('exposes the kb_* tools from a frozen composer selection when the Agent has no binding', async () => {
    mockGetAgent.mockReturnValue(agent)
    const names = await knowledgeToolNames(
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

    expect(await knowledgeToolNames(servers)).toContain('kb_search')

    mockGetAgent.mockReturnValue(undefined)
    expect(await knowledgeToolNames(servers)).not.toContain('kb_search')
  })

  /** Run kb_list through the server and report the id set the scope closure handed to the core. */
  async function scopePassedToKnowledgeCore(result: ReturnType<typeof buildMcpServers>): Promise<readonly string[]> {
    mockListOrOutlineKnowledge.mockReset().mockResolvedValue({ bases: [] })
    await (await serverClient(result, 'knowledge')).callTool({ name: 'kb_list', arguments: {} })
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

    expect(await knowledgeToolNames(servers)).toContain('kb_search')
    expect(await knowledgeToolNames(servers)).not.toContain('kb_search')
  })

  it('re-reads knowledge bindings for each new knowledge connection', async () => {
    const boundAgent = { id: 'agent-1', mcps: [], knowledgeBaseIds: ['kb_a'] } as unknown as AgentEntity
    mockGetAgent.mockReturnValueOnce(boundAgent).mockReturnValueOnce({ ...boundAgent, knowledgeBaseIds: [] })
    const servers = buildMcpServers(session, boundAgent, WITHOUT_HOST_TOOLS)

    expect(await knowledgeToolNames(servers)).toContain('kb_read')
    expect(await knowledgeToolNames(servers)).not.toContain('kb_read')
  })

  it('injects host file tools and app server only for Cherry Assistant sessions', async () => {
    const { registerAssistantFileTools } = await import('@main/ai/mcp/servers/AssistantFileToolsServer')
    const fileMock = vi.mocked(registerAssistantFileTools)
    fileMock.mockClear()
    const plain = buildMcpServers(session, agent, WITHOUT_HOST_TOOLS)
    const plainFiles = await serverClient(plain, 'files')
    expect(plain?.app).toBeUndefined()
    expect(fileMock).not.toHaveBeenCalled()
    expect((await plainFiles.listTools()).tools.map((t) => t.name)).not.toContain('move_to_trash')

    const assistant = buildMcpServers(
      session,
      { ...agent, type: 'claude-code', configuration: { builtin_role: 'assistant' } } as unknown as AgentEntity,
      WITH_HOST_TOOLS
    )
    expect(assistant?.app).toBeDefined()
    await serverClient(assistant, 'files')
    expect(fileMock).toHaveBeenCalled()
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
