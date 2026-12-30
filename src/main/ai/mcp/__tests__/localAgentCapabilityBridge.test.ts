import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { mcpServerService } from '@data/services/McpServerService'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { BaseService, Emitter } from '@main/core/lifecycle'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

import { acquireLocalAgentCapabilityLeases } from '../localAgentCapabilityBridge'
import { LocalAgentMcpBridgeService } from '../LocalAgentMcpBridgeService'

describe('acquireLocalAgentCapabilityLeases', () => {
  const dbh = setupTestDatabase()
  const present = vi.fn()
  const callExternalTool = vi.fn()
  let tempDir: string
  let bridge: LocalAgentMcpBridgeService
  let terminal: Emitter<never>
  let idle: Emitter<never>
  let currentPermissionMode: AgentPermissionMode | undefined
  let mockCatalogService: unknown
  let mockMcpRuntimeService: unknown

  beforeEach(async () => {
    BaseService.resetInstances()
    present.mockReset()
    callExternalTool.mockReset()
    currentPermissionMode = 'default'
    mockCatalogService = undefined
    mockMcpRuntimeService = undefined
    tempDir = await mkdtemp(path.join(tmpdir(), 'cherry-local-cap-bridge-'))
    terminal = new Emitter()
    idle = new Emitter()

    vi.mocked(application.getPath).mockReturnValue(tempDir)
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent-local-1',
        type: 'local',
        name: 'Local Full Parity',
        instructions: '',
        orderKey: 'a0'
      })
      .run()
    dbh.db.transaction((tx) =>
      agentProviderService.setBindingTx(tx, 'agent-local-1', { presetId: 'opencode', enabled: true })
    )
    dbh.db.insert(agentWorkspaceTable).values({ id: 'ws-1', name: 'Workspace', path: tempDir, orderKey: 'a0' }).run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-1', agentId: 'agent-local-1', workspaceId: 'ws-1', name: 'Task', orderKey: 'a0' })
      .run()

    const get = application.getContainer().get.bind(application.getContainer())
    const prefs = {
      get: (key: string) => {
        if (key === 'chat.gen_ui.enabled') return true
        return undefined
      }
    }
    const runtimeService = {
      getTurnTrustedNotifyChannels: () => undefined,
      getLiveAssistantMessageId: () => 'assistant-1',
      presentLocalToolApproval: present,
      onTurnTerminal: terminal.event,
      onRuntimeIdle: idle.event
    }

    bridge = new LocalAgentMcpBridgeService()
    await bridge._doInit()

    vi.spyOn(application, 'get').mockImplementation(((name: string) => {
      if (name === 'PreferenceService') return prefs
      if (name === 'AgentSessionRuntimeService') return runtimeService
      if (name === 'LocalAgentMcpBridgeService') return bridge
      if (name === 'McpCatalogService' && mockCatalogService) return mockCatalogService
      if (name === 'McpRuntimeService' && mockMcpRuntimeService) return mockMcpRuntimeService
      return get(name as Parameters<typeof get>[0])
    }) as typeof application.get)
    vi.spyOn(application, 'getExisting').mockImplementation(((name: string) => {
      if (name === 'PreferenceService') return prefs
      if (name === 'AgentSessionRuntimeService') return runtimeService
      if (name === 'LocalAgentMcpBridgeService') return bridge
      if (name === 'McpCatalogService') return mockCatalogService
      if (name === 'McpRuntimeService' && mockMcpRuntimeService) return mockMcpRuntimeService
      if (name === 'McpTaskService') return undefined
      return get(name as Parameters<typeof get>[0])
    }) as typeof application.getExisting)
  })

  afterEach(async () => {
    await bridge._doStop()
    terminal.dispose()
    idle.dispose()
    vi.restoreAllMocks()
    await rm(tempDir, { recursive: true, force: true })
  })

  async function withClient<T>(
    lease: { url: string; headers: Readonly<Record<string, string>> },
    fn: (client: Client) => Promise<T>
  ): Promise<T> {
    const client = new Client({ name: 'test-cap-client', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(lease.url), {
      requestInit: { headers: { ...lease.headers } }
    })
    await client.connect(transport)
    try {
      return await fn(client)
    } finally {
      await transport.close().catch(() => {})
    }
  }

  async function listToolsForLease(lease: { url: string; headers: Readonly<Record<string, string>> }) {
    return withClient(lease, async (client) => (await client.listTools()).tools.map((tool) => tool.name))
  }

  it('bridges canonical builtin MCP servers (including extensions), respects selectedKnowledgeBaseIds and disabledTools, and enforces headless read-only policy', async () => {
    dbh.db
      .insert(knowledgeBaseTable)
      .values({
        id: 'kb-turn',
        name: 'Turn KB',
        status: 'completed',
        chunkSize: 1000,
        chunkOverlap: 200,
        orderKey: 'a0'
      })
      .run()

    const initial = await acquireLocalAgentCapabilityLeases({
      sessionId: 'session-1',
      agentId: 'agent-local-1',
      headless: false,
      signal: new AbortController().signal,
      selectedKnowledgeBaseIds: ['kb-turn'],
      permissionMode: () => currentPermissionMode,
      includeSkillBridge: false
    })
    try {
      const names = initial.leases.map((lease) => lease.name)
      expect(names).toContain('workspace')
      expect(names).toContain('knowledge')
      expect(names).toContain('schedules')
      expect(names).toContain('extensions')
      expect(names).toContain('files')
      expect(names).toContain('gen_ui')

      const workspaceLease = initial.leases.find((lease) => lease.name === 'workspace')!
      expect(await listToolsForLease(workspaceLease)).toEqual(
        expect.arrayContaining(['memory', 'config', 'config_update'])
      )

      const extensionsLease = initial.leases.find((lease) => lease.name === 'extensions')!
      expect(await listToolsForLease(extensionsLease)).toEqual(expect.arrayContaining(['search_skills', 'cli_list']))

      // Plan mode blocks mutating memory updates while allowing read-only memory search.
      currentPermissionMode = 'plan'
      await withClient(workspaceLease, async (client) => {
        const blocked = await client.callTool({
          name: 'memory',
          arguments: { action: 'update', content: '# Fact' }
        })
        expect(blocked.isError).toBe(true)
        expect((blocked.content as Array<{ text: string }>)[0].text).toMatch(/Plan mode is read-only/)

        const searchOk = await client.callTool({
          name: 'memory',
          arguments: { action: 'search', query: 'fact' }
        })
        expect(searchOk.isError).not.toBe(true)
      })

      // Interactive prompt-required tool triggers presentLocalToolApproval and honors user rejection.
      currentPermissionMode = 'default'
      mockBuiltinPlugins([], { 'builtin.workspace': { tools: { mcp: { config: { autoApprove: false } } } } })
      await withClient(workspaceLease, async (client) => {
        const pending = client.callTool({ name: 'config', arguments: {} })
        await vi.waitFor(() => expect(present).toHaveBeenCalledTimes(1))
        const [, approvalReq] = present.mock.lastCall!
        expect(approvalReq.toolName).toBe('mcp__workspace__config')
        toolApprovalRegistry.dispatch(approvalReq.approvalId, { approved: false, reason: 'User rejected' })
        const denied = await pending
        expect(denied.isError).toBe(true)
      })
    } finally {
      await initial.dispose()
    }

    agentService.updateAgent('agent-local-1', {
      knowledgeBaseIds: ['kb-turn'],
      disabledTools: ['mcp__workspace__config']
    })

    const headless = await acquireLocalAgentCapabilityLeases({
      sessionId: 'session-1',
      agentId: 'agent-local-1',
      headless: true,
      signal: new AbortController().signal,
      includeSkillBridge: true,
      attachedSkills: [
        {
          id: 'skill-1',
          name: 'Test Skill',
          folderName: 'test-skill',
          description: 'A test skill',
          directory: tempDir
        }
      ]
    })
    try {
      const names = headless.leases.map((lease) => lease.name)
      expect(names).toContain('knowledge')
      expect(names).toContain('workspace')
      expect(names).toContain('schedules')
      expect(names).toContain('cherry_skills')
      expect(names).not.toContain('gen_ui')
      expect(names).not.toContain('image_generation')

      const knowledgeLease = headless.leases.find((lease) => lease.name === 'knowledge')!
      const knowledgeTools = await listToolsForLease(knowledgeLease)
      expect(knowledgeTools).toContain('kb_search')
      expect(knowledgeTools).not.toContain('kb_manage')

      const workspaceLease = headless.leases.find((lease) => lease.name === 'workspace')!
      const workspaceTools = await listToolsForLease(workspaceLease)
      expect(workspaceTools).not.toContain('config')
      expect(workspaceTools).not.toContain('config_update')
      expect(workspaceTools).toContain('memory')

      // Headless scheduled runs allow memory search and block memory update/append.
      await withClient(workspaceLease, async (client) => {
        const search = await client.callTool({ name: 'memory', arguments: { action: 'search', query: 'x' } })
        expect(search.isError).not.toBe(true)

        const mutate = await client.callTool({ name: 'memory', arguments: { action: 'append', text: 'mutated' } })
        expect(mutate.isError).toBe(true)
        expect((mutate.content as Array<{ text: string }>)[0].text).toMatch(/read-only MCP tools/)
      })

      // Headless scheduled runs allow cron list/runs and block cron add/remove.
      const schedulesLease = headless.leases.find((lease) => lease.name === 'schedules')!
      await withClient(schedulesLease, async (client) => {
        const list = await client.callTool({ name: 'cron', arguments: { action: 'list' } })
        expect(list.isError).not.toBe(true)

        const add = await client.callTool({
          name: 'cron',
          arguments: { action: 'add', name: 'evil-job', message: 'hi', every: '5m' }
        })
        expect(add.isError).toBe(true)
        expect((add.content as Array<{ text: string }>)[0].text).toMatch(/read-only MCP tools/)
      })
    } finally {
      await headless.dispose()
    }
  })

  it('warms external MCP catalogs, filters agent.disabledTools, and enforces external MCP approval and headless read-only gates', async () => {
    const extServer = mcpServerService.create({
      name: 'GitHub',
      type: 'streamableHttp',
      baseUrl: 'https://example.com/mcp',
      isActive: true,
      toolSettings: {
        create_issue: { enabled: true, autoApprove: false },
        list_issues: { enabled: true, autoApprove: true }
      }
    })
    agentService.updateAgent('agent-local-1', {
      mcps: [extServer.id],
      disabledTools: ['mcp__cherry_github__delete_repo']
    })

    const warmToolsCache = vi.fn(async () => {})
    const catalogTools = [
      {
        id: 'mcp__github__list_issues',
        name: 'list_issues',
        serverId: extServer.id,
        serverName: 'GitHub',
        type: 'mcp' as const,
        description: 'List issues',
        inputSchema: { type: 'object' as const, properties: {} },
        annotations: { readOnlyHint: true }
      },
      {
        id: 'mcp__github__create_issue',
        name: 'create_issue',
        serverId: extServer.id,
        serverName: 'GitHub',
        type: 'mcp' as const,
        description: 'Create issue',
        inputSchema: { type: 'object' as const, properties: {} }
      },
      {
        id: 'mcp__github__delete_repo',
        name: 'delete_repo',
        serverId: extServer.id,
        serverName: 'GitHub',
        type: 'mcp' as const,
        description: 'Delete repo',
        inputSchema: { type: 'object' as const, properties: {} }
      }
    ]
    mockCatalogService = {
      warmToolsCache,
      listTools: () => catalogTools,
      onToolsCacheUpdated: new Emitter().event
    }
    mockMcpRuntimeService = {
      getConnectedServerInstructions: () => undefined,
      callTool: callExternalTool.mockResolvedValue({ content: [{ type: 'text', text: 'external-ok' }] })
    }

    const interactive = await acquireLocalAgentCapabilityLeases({
      sessionId: 'session-1',
      agentId: 'agent-local-1',
      headless: false,
      signal: new AbortController().signal,
      includeSkillBridge: false
    })
    try {
      expect(warmToolsCache).toHaveBeenCalledWith(extServer.id)
      const extLease = interactive.leases.find((lease) => lease.name === 'cherry_github')!
      expect(extLease).toBeDefined()
      expect(await listToolsForLease(extLease)).toEqual(['list_issues', 'create_issue'])

      await withClient(extLease, async (client) => {
        const autoRes = await client.callTool({ name: 'list_issues', arguments: {} })
        expect(autoRes.isError).not.toBe(true)

        present.mockClear()
        const manualCall = client.callTool({ name: 'create_issue', arguments: {} })
        await vi.waitFor(() => expect(present).toHaveBeenCalledTimes(1))
        const [, req] = present.mock.lastCall!
        expect(req.toolName).toBe('mcp__cherry_github__create_issue')
        toolApprovalRegistry.dispatch(req.approvalId, { approved: true })
        expect((await manualCall).isError).not.toBe(true)
      })
    } finally {
      await interactive.dispose()
    }

    // Headless scheduled runs only expose and allow auto-approved readOnlyHint external MCP tools.
    const headless = await acquireLocalAgentCapabilityLeases({
      sessionId: 'session-1',
      agentId: 'agent-local-1',
      headless: true,
      signal: new AbortController().signal,
      includeSkillBridge: false
    })
    try {
      const extLease = headless.leases.find((lease) => lease.name === 'cherry_github')!
      expect(await listToolsForLease(extLease)).toEqual(['list_issues'])
      await withClient(extLease, async (client) => {
        const blocked = await client.callTool({ name: 'create_issue', arguments: {} })
        expect(blocked.isError).toBe(true)
      })
    } finally {
      await headless.dispose()
    }
  })

  it('bridges active in-memory built-in MCP servers like @cherry/fetch while excluding @cherry/browser and waiting for cold tools/list warm', async () => {
    const fetchServer = mcpServerService.create({
      name: '@cherry/fetch',
      type: 'inMemory',
      isActive: true
    })
    const browserServer = mcpServerService.create({
      name: '@cherry/browser',
      type: 'inMemory',
      isActive: true
    })
    agentService.updateAgent('agent-local-1', {
      mcps: [fetchServer.id, browserServer.id]
    })

    let cacheWarmed = false
    const warmToolsCache = vi.fn(async (serverId: string) => {
      if (serverId !== fetchServer.id) return
      // Simulate a cold catalog taking >200ms (DEFAULT_AGENT_MCP_WARM_TIMEOUT_MS) so initial startup prewarm times out
      // and the stateless HTTP tools/list middleware must await warming instead of returning [].
      await new Promise((resolve) => setTimeout(resolve, 260))
      cacheWarmed = true
    })
    mockCatalogService = {
      warmToolsCache,
      listTools: (serverId: string) =>
        serverId === fetchServer.id && cacheWarmed
          ? [
              {
                id: 'mcp__cherry_fetch__fetch',
                name: 'fetch',
                serverId: fetchServer.id,
                serverName: '@cherry/fetch',
                type: 'mcp' as const,
                description: 'Fetch a URL',
                inputSchema: { type: 'object' as const, properties: { url: { type: 'string' } } },
                annotations: { readOnlyHint: true }
              }
            ]
          : [],
      onToolsCacheUpdated: new Emitter().event
    }
    mockMcpRuntimeService = {
      getConnectedServerInstructions: () => undefined,
      callTool: callExternalTool.mockResolvedValue({ content: [{ type: 'text', text: 'fetched-ok' }] })
    }

    const result = await acquireLocalAgentCapabilityLeases({
      sessionId: 'session-1',
      agentId: 'agent-local-1',
      headless: false,
      signal: new AbortController().signal,
      includeSkillBridge: false
    })
    try {
      const names = result.leases.map((lease) => lease.name)
      expect(names).toContain('cherry_fetch')
      expect(names).not.toContain('cherry_browser')
      expect(names).not.toContain('cherry_cherry_browser')

      const fetchLease = result.leases.find((lease) => lease.name === 'cherry_fetch')!
      expect(await listToolsForLease(fetchLease)).toEqual(['fetch'])
      await withClient(fetchLease, async (client) => {
        const res = await client.callTool({ name: 'fetch', arguments: { url: 'https://example.com' } })
        expect(res.isError).not.toBe(true)
      })
    } finally {
      await result.dispose()
    }
  })
})
