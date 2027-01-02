import { InMemoryTransport, type Client } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { setupTestDatabase } from '@test-helpers/db'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { createMcpSkillsFixture } from '@test-helpers/mcpSkills'
import { callKeyOf, createPiTestGate } from '@test-helpers/piTestSupport'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentMcpServerTable } from '@data/db/schemas/assistantRelations'
import { agentService } from '@data/services/AgentService'
import { mcpServerService } from '@data/services/McpServerService'
import { ClientMcpConnection } from '@main/ai/mcp/connections/ClientMcpConnection'
import type { McpConnection } from '@main/ai/mcp/connections/McpConnection'
import { RemoteMcpSkillsProvider } from '@main/ai/mcp/gateway/providers/RemoteMcpSkillsProvider'
import { SessionMcpGateway } from '@main/ai/mcp/gateway/SessionMcpGateway'
import { McpCatalogService } from '@main/ai/mcp/McpCatalogService'
import { McpRuntimeService } from '@main/ai/mcp/McpRuntimeService'
import { CLAUDE_TOOL_GUARD_RULES } from '@main/ai/runtime/claudeCode/guardRules'
import { createClaudeGate } from '@main/ai/toolApproval/claudeGate'
import { createPiInteractionPorts } from '@main/ai/toolApproval/piToolGate'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { BaseService } from '@main/core/lifecycle'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import { remoteSkillTools } from '@shared/ai/tools/mcpSourcePolicy'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { McpSkillPermission } from '@shared/data/types/mcpServer'

import { registerRemoteMcpSkills, registerSkillMarketplace } from '../skills'

const transport = vi.hoisted(() => ({ connect: vi.fn<() => Promise<McpConnection>>() }))
vi.mock('@main/ai/mcp/connections/ExternalMcpConnection', () => ({ createExternalMcpConnection: transport.connect }))

const agentId = 'skill-agent'
const sessionId = 'skill-session'
const factsUri = 'skill://reports/references/facts.txt'

describe('remote skills MCP tools', () => {
  const dbh = setupTestDatabase()
  let runtime: McpRuntimeService
  let catalog: McpCatalogService
  let fixture: ReturnType<typeof createMcpSkillsFixture>
  let serverId: string
  let client: Client

  beforeEach(async () => {
    BaseService.resetInstances()
    fixture = createMcpSkillsFixture()
    dbh.db.insert(agentTable).values({ id: agentId, type: 'pi', name: 'Agent', instructions: '', orderKey: 'a0' }).run()
    serverId = mcpServerService.create({
      name: 'Reports origin',
      type: 'streamableHttp',
      baseUrl: 'http://127.0.0.1:1/mcp',
      isActive: true
    }).id
    dbh.db.insert(agentMcpServerTable).values({ agentId, mcpServerId: serverId }).run()
    runtime = new McpRuntimeService()
    catalog = new McpCatalogService()
    const container = application.getContainer()
    const get = container.get.bind(container)
    vi.spyOn(container, 'get').mockImplementation((name) => {
      if (name === 'McpRuntimeService') return runtime
      if (name === 'McpCatalogService') return catalog
      if (name === 'AgentSessionRuntimeService') return { getMcpInteractionHost: () => undefined }
      return get(name)
    })
    transport.connect.mockImplementation(async () => {
      const [upstream, peer] = InMemoryTransport.createLinkedPair()
      const handle = serveStdio(() => fixture.createServer(), { transport: peer, legacy: 'reject' })
      const connection = new ClientMcpConnection(
        { name: 'test', version: '1' },
        {
          capabilities: { elicitation: { form: {}, url: {} }, roots: {}, sampling: {} },
          versionNegotiation: { mode: { pin: '2026-07-28' } }
        },
        {
          toolsChanged: vi.fn(),
          promptsChanged: vi.fn(),
          resourcesChanged: vi.fn(),
          resourceUpdated: vi.fn(),
          log: vi.fn()
        }
      )
      connection.addCloseHook(() => handle.close())
      await connection.connect(upstream)
      return connection
    })
    await runtime._doInit()
    client = await connectMcpTestClient(() => {
      const server = new McpServer({ name: CHERRY_MCP_SERVER.EXTENSIONS, version: '1.0.0' })
      registerSkillMarketplace(server, agentId)
      registerRemoteMcpSkills(server, agentId, sessionId)
      return withComponentPreferences(server, CHERRY_MCP_SERVER.EXTENSIONS, {
        hostTools: Object.values(remoteSkillTools)
      })
    })
  })

  afterEach(async () => {
    await client?.close()
    await catalog?._doDestroy()
    await runtime?._doStop()
    vi.restoreAllMocks()
  })

  const reads = () => fixture.requests.filter((request) => request.startsWith('read:'))
  const load = () =>
    client.callTool({
      name: 'load_mcp_skill',
      arguments: { server_id: serverId, skill_uri: fixture.uri }
    })
  const read = (uri = factsUri) =>
    client.callTool({
      name: 'read_mcp_skill_file',
      arguments: { server_id: serverId, skill_uri: fixture.uri, resource_uri: uri }
    })
  const payload = (result: Awaited<ReturnType<Client['callTool']>>): unknown => {
    expect(result.isError).not.toBe(true)
    const block = result.content[0]
    if (block.type !== 'text') throw new Error('Expected a text tool result')
    return JSON.parse(block.text)
  }

  async function piRead(mode: AgentPermissionMode, toolName: string) {
    let prompts = 0
    const interactions = createPiInteractionPorts({
      root: () => thread,
      approval: {
        sessionId,
        workspacePath: '/tmp',
        agentDataPath: '/tmp/agent',
        additionalReadOnlyRoots: [],
        getPermissionMode: () => mode,
        getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
        isDisabled: () => false,
        mcp: new Map([
          [
            toolName,
            { serverId: 'extensions', serverName: 'extensions', name: toolName.replace(/^mcp__extensions__/, '') }
          ]
        ]),
        mountedServers: new Set(['extensions'])
      },
      toolCallIdentity: async () => ({ toolCallId: 'read' }),
      emit: (event) => {
        if (event.type !== 'tool-approval-request') return
        prompts++
        toolApprovalRegistry.dispatch(event.request.approvalId, { approved: true })
      }
    })
    const { fake: harness, gate } = createPiTestGate(interactions)
    const thread = await harness.createThread()
    const result = await harness.withCall(thread, (ports) =>
      gate.before(
        {
          thread,
          key: callKeyOf('read'),
          tool: toolName,
          args: z.json().parse({ server_id: serverId, skill_uri: fixture.uri, resource_uri: factsUri }),
          nested: false,
          signal: new AbortController().signal
        },
        { goalRound: false, callWindow: [] },
        { memory: ports.memory, readPlan: async () => false }
      )
    )
    return { result, prompts }
  }

  it.each(['auto', 'prompt', 'disabled'] satisfies McpSkillPermission[])(
    'applies persisted %s permission to both runtimes for loading and file reads',
    async (permission) => {
      mcpServerService.update(serverId, { skillPermissions: { [fixture.uri]: permission } })
      expect(mcpServerService.getById(serverId).skillPermissions).toEqual({ [fixture.uri]: permission })
      for (const mode of ['default', 'auto', 'bypassPermissions'] as const) {
        for (const name of ['mcp__extensions__load_mcp_skill', 'mcp__extensions__read_mcp_skill_file']) {
          const input = { server_id: serverId, skill_uri: fixture.uri }
          const mountedServers = new Set(['extensions'])
          const decision = await createClaudeGate(mountedServers).guard(CLAUDE_TOOL_GUARD_RULES, {
            toolName: name,
            input,
            permissionMode: mode,
            builtinRole: undefined,
            pluginDirectories: new Map(),
            cwd: '/tmp',
            agentDataPath: '/tmp/agent',
            isDisabled: () => false,
            interaction: { currentTurn: 'interactive', userResponse: 'stream' }
          })
          expect(decision?.effect).toBe(
            permission === 'disabled'
              ? 'deny'
              : permission === 'prompt' && mode !== 'bypassPermissions'
                ? 'ask'
                : undefined
          )
          const pi = await piRead(mode, name)
          expect(Boolean(pi.result.block)).toBe(permission === 'disabled')
          expect(pi.prompts).toBe(permission === 'prompt' && mode !== 'bypassPermissions' ? 1 : 0)
        }
      }
    }
  )

  it('hides disabled Skills from discovery, keeps them manageable, and blocks direct reads', async () => {
    mcpServerService.update(serverId, { skillPermissions: { [fixture.uri]: 'disabled' } })
    expect(payload(await client.callTool({ name: 'list_mcp_skills', arguments: {} }))).toEqual([
      { serverId, skills: [] }
    ])
    expect(await application.get('McpCatalogService').listSkills(serverId, undefined, true)).toMatchObject([
      { uri: fixture.uri }
    ])
    expect((await load()).isError).toBe(true)
    expect((await read()).isError).toBe(true)
    expect(reads()).toEqual([])
    mcpServerService.update(serverId, { skillPermissions: { [fixture.uri]: 'auto' } })
    expect(payload(await read())).toMatchObject({ content: { text: 'Report code: CHERRY-2640\n' } })
  })

  it('discovers metadata and loads only the entry file with its complete manifest', async () => {
    expect(payload(await client.callTool({ name: 'list_mcp_skills', arguments: {} }))).toMatchObject([
      { serverId, skills: [{ server_id: serverId, name: 'reports', skill_uri: fixture.uri }] }
    ])
    expect(reads()).toEqual([])
    expect(payload(await load())).toMatchObject({
      entry: { ...fixture.manifest(), serverId, serverName: 'Reports origin' },
      content: { uri: fixture.uri, text: fixture.files.get(fixture.uri) }
    })
    expect(reads()).toEqual([`read:${fixture.uri}`])
  })

  it('stops before reading a file if the user revokes automatic approval during manifest lookup', async () => {
    mcpServerService.update(serverId, { skillPermissions: { [fixture.uri]: 'auto' } })
    const get = runtime.getSkill.bind(runtime)
    vi.spyOn(runtime, 'getSkill').mockImplementationOnce(async (...args) => {
      const manifest = await get(...args)
      mcpServerService.update(serverId, { skillPermissions: { [fixture.uri]: 'prompt' } })
      return manifest
    })
    expect((await read()).isError).toBe(true)
    expect(reads()).toEqual([])
  })

  it('reads a supporting file without loading or reading SKILL.md first', async () => {
    expect(payload(await read())).toMatchObject({
      origin: { serverId, skillUri: fixture.uri },
      content: { uri: factsUri, text: 'Report code: CHERRY-2640\n' }
    })
    expect(reads()).toEqual([`read:${factsUri}`])
  })

  it('fetches the current manifest and bytes on every load and file read', async () => {
    payload(await load())
    payload(await read())
    const entry = `${fixture.files.get(fixture.uri)}Updated workflow.\n`
    fixture.files.set(fixture.uri, entry)
    fixture.files.set(factsUri, 'Report code: CURRENT\n')
    fixture.refresh()
    expect(payload(await read())).toMatchObject({ content: { text: 'Report code: CURRENT\n' } })
    expect(payload(await load())).toMatchObject({
      entry: fixture.manifest(),
      content: { text: entry }
    })
    expect(reads()).toEqual([`read:${fixture.uri}`, `read:${factsUri}`, `read:${factsUri}`, `read:${fixture.uri}`])
  })

  it.each(['text', 'blob'])('returns readable %s SKILL.md and preserves binary attachments', async (representation) => {
    const text = `${fixture.files.get(fixture.uri)}生成报告。\n`
    const binaryUri = 'skill://reports/assets/data.bin'
    const binary = Buffer.from([0, 255, 128, 1])
    fixture.files.set(fixture.uri, representation === 'blob' ? Buffer.from(text) : text)
    fixture.files.set(binaryUri, binary)
    fixture.refresh()
    expect(payload(await load())).toMatchObject({ content: { text } })
    expect(payload(await read(binaryUri))).toMatchObject({
      content: { uri: binaryUri, blob: binary.toString('base64') }
    })
  })

  it.each(['skill://reports/unlisted.txt', 'skill://reports/../secret.txt', 'skill://other/facts.txt'])(
    'rejects unlisted or escaped file %s before fetching its bytes',
    async (uri) => {
      expect((await read(uri)).isError).toBe(true)
      expect(reads()).toEqual([])
    }
  )

  it('rejects mismatched bytes and accepts a later read after the manifest is updated', async () => {
    fixture.files.set(factsUri, 'Changed bytes')
    const failed = await read()
    expect(failed.isError).toBe(true)
    expect(JSON.stringify(failed)).toContain('digest')
    fixture.refresh()
    expect(payload(await read())).toMatchObject({ content: { text: 'Changed bytes' } })
  })

  it('rejects entry frontmatter that differs from the manifest', async () => {
    const manifest = fixture.manifest()
    manifest.frontmatter.description = 'Different description'
    fixture.publish(manifest)
    const result = await load()
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).toContain('frontmatter')
  })

  it('reports dynamic manifests without fetching content', async () => {
    fixture.publish({ ...fixture.manifest(), resources: 'dynamic' })
    expect((await load()).isError).toBe(true)
    expect((await read()).isError).toBe(true)
    expect(reads()).toEqual([])
  })

  it.each(['wrong-uri', 'multiple-resources'])('rejects a %s resource response', async (response) => {
    const create = fixture.createServer
    vi.spyOn(fixture, 'createServer').mockImplementation(() => {
      const peer = create()
      peer.setRequestHandler('resources/read', async () => ({
        contents:
          response === 'wrong-uri'
            ? [{ uri: 'skill://reports/other.txt', text: 'unexpected' }]
            : [
                { uri: factsUri, text: 'Report code: CHERRY-2640\n' },
                { uri: fixture.uri, text: 'extra' }
              ],
        ttlMs: 0,
        cacheScope: 'private'
      }))
      return peer
    })
    const result = await read()
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).toContain('exactly the requested resource')
  })

  it.each(['disabled', 'deselected', 'unknown'])('rejects a %s server before querying it', async (state) => {
    if (state === 'disabled') mcpServerService.update(serverId, { isActive: false })
    else if (state === 'deselected') agentService.updateAgent(agentId, { mcps: [] })
    else serverId = 'unknown'
    expect((await load()).isError).toBe(true)
    expect((await read()).isError).toBe(true)
    expect(fixture.requests).toEqual([])
  })

  it('keeps server identities distinct and leaves ordinary resource reads unchanged', async () => {
    payload(await load())
    const other = mcpServerService.create({
      name: 'Other origin',
      type: 'streamableHttp',
      baseUrl: 'http://127.0.0.1:2/mcp',
      isActive: true
    })
    agentService.updateAgent(agentId, { mcps: [serverId, other.id] })
    expect(
      payload(
        await client.callTool({
          name: 'read_mcp_skill_file',
          arguments: { server_id: other.id, skill_uri: fixture.uri, resource_uri: factsUri }
        })
      )
    ).toMatchObject({
      origin: { serverId: other.id },
      content: { serverId: other.id, text: 'Report code: CHERRY-2640\n' }
    })
    fixture.files.set('resource://ordinary', 'Ordinary resource')
    expect(
      await runtime.getResource({
        serverId: other.id,
        uri: 'resource://ordinary',
        interactionContext: { sessionId },
        cacheMode: 'refresh'
      })
    ).toMatchObject({ contents: [{ serverId: other.id, text: 'Ordinary resource' }] })
  })

  it('reports a failed catalog separately from an empty successful catalog', async () => {
    fixture.repeatCursor(true)
    expect(payload(await client.callTool({ name: 'list_mcp_skills', arguments: {} }))).toMatchObject([
      { serverId, skills: [], error: expect.stringContaining('Repeated') }
    ])
    fixture.repeatCursor(false)
    fixture.advertise(false)
    await runtime.stopServer(serverId)
    expect(payload(await client.callTool({ name: 'list_mcp_skills', arguments: {} }))).toEqual([
      { serverId, skills: [] }
    ])
  })

  async function initGatewaySession(gateway: SessionMcpGateway, leaseId: string): Promise<string> {
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' }
      }
    }
    const res = await gateway.handleRequest(
      new Request(`http://127.0.0.1/v1/internal/mcp/${leaseId}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify(body)
      }),
      body
    )
    expect(res.status).toBe(200)
    const mcpSessionId = res.headers.get('mcp-session-id')
    expect(mcpSessionId).toBeTruthy()
    return mcpSessionId!
  }

  async function postGatewayJsonRpc(
    gateway: SessionMcpGateway,
    leaseId: string,
    mcpSessionId: string,
    body: Record<string, unknown>
  ) {
    const res = await gateway.handleRequest(
      new Request(`http://127.0.0.1/v1/internal/mcp/${leaseId}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': mcpSessionId
        },
        body: JSON.stringify(body)
      }),
      body
    )
    const text = await res.text()
    const dataLine = text
      .split('\n')
      .find((line) => line.startsWith('data:'))
      ?.slice(5)
      .trim()
    return { status: res.status, json: dataLine ? JSON.parse(dataLine) : JSON.parse(text) }
  }

  function countSkillsListRequests(): number {
    return fixture.requests.filter((request) => request === 'skills/list').length
  }

  it('exposes remote skill tools on an already-open SessionMcpGateway after the server publishes its first skill and the app reads the skill list (#31624)', async () => {
    let published = false
    const create = fixture.createServer
    vi.spyOn(fixture, 'createServer').mockImplementation(() => {
      const peer = create()
      const fallback = peer.fallbackRequestHandler
      peer.fallbackRequestHandler = async (request, ctx) => {
        if (!published && request.method === 'skills/list') {
          fixture.requests.push(request.method)
          return { resultType: 'complete', skills: [], ttlMs: 0, cacheScope: 'private' }
        }
        return fallback!(request, ctx)
      }
      return peer
    })

    // RemoteMcpSkillsProvider uses application.getExisting(), which reads MockApplicationUtils overrides.
    MockApplicationUtils.setService('McpRuntimeService', runtime)
    MockApplicationUtils.setService('McpCatalogService', catalog)

    const leaseId = 'lease-31624-open'
    const provider = new RemoteMcpSkillsProvider({ sessionId, agentId })
    const gateway = new SessionMcpGateway({
      leaseId,
      sessionId,
      agentId,
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'bypassPermissions',
      providers: [provider],
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      presentApproval: vi.fn()
    })

    const freshLeaseId = 'lease-31624-fresh'
    const freshSessionId = 'skill-session-fresh'
    const freshProvider = new RemoteMcpSkillsProvider({ sessionId: freshSessionId, agentId })
    const freshGateway = new SessionMcpGateway({
      leaseId: freshLeaseId,
      sessionId: freshSessionId,
      agentId,
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'bypassPermissions',
      providers: [freshProvider],
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      presentApproval: vi.fn()
    })

    const sseAbort = new AbortController()
    let readLoop: Promise<void> | undefined
    try {
      const mcpSessionId = await initGatewaySession(gateway, leaseId)
      const initial = await postGatewayJsonRpc(gateway, leaseId, mcpSessionId, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list'
      })
      expect(initial.status).toBe(200)
      expect(initial.json.result.tools).toEqual([])
      const countAfterOpen = countSkillsListRequests()
      expect(countAfterOpen).toBeGreaterThan(0)

      // Steady-state tools/list must reuse cached false without re-probing.
      const cachedEmpty = await postGatewayJsonRpc(gateway, leaseId, mcpSessionId, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list'
      })
      expect(cachedEmpty.json.result.tools).toEqual([])
      expect(countSkillsListRequests()).toBe(countAfterOpen)

      const sseRes = await gateway.handleRequest(
        new Request(`http://127.0.0.1/v1/internal/mcp/${leaseId}`, {
          method: 'GET',
          headers: { accept: 'text/event-stream', 'mcp-session-id': mcpSessionId },
          signal: sseAbort.signal
        })
      )
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let received = ''
      readLoop = (async () => {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          if (value) received += decoder.decode(value, { stream: true })
        }
      })().catch(() => undefined)

      // Server publishes its first skill without emitting resources/list_changed.
      published = true

      // App-side skill list read (Settings page uses includeDisabled=true) sees the default-enabled skill.
      const listedByApp = await application.get('McpCatalogService').listSkills(serverId, undefined, true)
      expect(listedByApp).toMatchObject([{ uri: fixture.uri }])

      // The already-open session must receive tools/list_changed and expose all 3 remote skill tools.
      await vi.waitFor(() => expect(received).toContain('notifications/tools/list_changed'), { timeout: 1_000 })
      const afterPublish = await postGatewayJsonRpc(gateway, leaseId, mcpSessionId, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/list'
      })
      expect(afterPublish.json.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
        'extensions__list_mcp_skills',
        'extensions__load_mcp_skill',
        'extensions__read_mcp_skill_file'
      ])

      const countAfterRefresh = countSkillsListRequests()
      const steadyAfterRefresh = await postGatewayJsonRpc(gateway, leaseId, mcpSessionId, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/list'
      })
      expect(steadyAfterRefresh.json.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
        'extensions__list_mcp_skills',
        'extensions__load_mcp_skill',
        'extensions__read_mcp_skill_file'
      ])
      expect(countSkillsListRequests()).toBe(countAfterRefresh)

      // Loading the newly published skill works on the same already-open session.
      const loaded = await postGatewayJsonRpc(gateway, leaseId, mcpSessionId, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'extensions__load_mcp_skill',
          arguments: { server_id: serverId, skill_uri: fixture.uri }
        }
      })
      expect(loaded.json.result.isError).not.toBe(true)
      const loadedPayload = JSON.parse(loaded.json.result.content[0].text)
      expect(loadedPayload).toMatchObject({
        entry: { uri: fixture.uri },
        content: { uri: fixture.uri, text: fixture.files.get(fixture.uri) }
      })

      // Control (AC2): a newly opened session immediately exposes all 3 remote skill tools.
      const freshMcpSessionId = await initGatewaySession(freshGateway, freshLeaseId)
      const freshList = await postGatewayJsonRpc(freshGateway, freshLeaseId, freshMcpSessionId, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list'
      })
      expect(freshList.json.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
        'extensions__list_mcp_skills',
        'extensions__load_mcp_skill',
        'extensions__read_mcp_skill_file'
      ])

      sseAbort.abort()
      await readLoop
    } finally {
      sseAbort.abort()
      await readLoop
      await freshGateway.dispose()
      await gateway.dispose()
      MockApplicationUtils.resetServices()
    }
  })

  it('does not wake an already-open session when listSkills(includeDisabled=true) observes only disabled skills (#31624)', async () => {
    mcpServerService.update(serverId, { skillPermissions: { [fixture.uri]: 'disabled' } })
    let published = false
    const create = fixture.createServer
    vi.spyOn(fixture, 'createServer').mockImplementation(() => {
      const peer = create()
      const fallback = peer.fallbackRequestHandler
      peer.fallbackRequestHandler = async (request, ctx) => {
        if (!published && request.method === 'skills/list') {
          fixture.requests.push(request.method)
          return { resultType: 'complete', skills: [], ttlMs: 0, cacheScope: 'private' }
        }
        return fallback!(request, ctx)
      }
      return peer
    })

    MockApplicationUtils.setService('McpRuntimeService', runtime)
    MockApplicationUtils.setService('McpCatalogService', catalog)

    const leaseId = 'lease-31624-disabled'
    const provider = new RemoteMcpSkillsProvider({ sessionId, agentId })
    const gateway = new SessionMcpGateway({
      leaseId,
      sessionId,
      agentId,
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'bypassPermissions',
      providers: [provider],
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      presentApproval: vi.fn()
    })

    const sseAbort = new AbortController()
    let readLoop: Promise<void> | undefined
    try {
      const mcpSessionId = await initGatewaySession(gateway, leaseId)
      const initial = await postGatewayJsonRpc(gateway, leaseId, mcpSessionId, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list'
      })
      expect(initial.json.result.tools).toEqual([])

      const sseRes = await gateway.handleRequest(
        new Request(`http://127.0.0.1/v1/internal/mcp/${leaseId}`, {
          method: 'GET',
          headers: { accept: 'text/event-stream', 'mcp-session-id': mcpSessionId },
          signal: sseAbort.signal
        })
      )
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let received = ''
      readLoop = (async () => {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          if (value) received += decoder.decode(value, { stream: true })
        }
      })().catch(() => undefined)

      published = true
      const listedByApp = await application.get('McpCatalogService').listSkills(serverId, undefined, true)
      expect(listedByApp).toMatchObject([{ uri: fixture.uri }])

      const countAfterAppRead = countSkillsListRequests()
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(received).not.toContain('notifications/tools/list_changed')

      const stillEmpty = await postGatewayJsonRpc(gateway, leaseId, mcpSessionId, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list'
      })
      expect(stillEmpty.json.result.tools).toEqual([])
      expect(countSkillsListRequests()).toBe(countAfterAppRead)

      sseAbort.abort()
      await readLoop
    } finally {
      sseAbort.abort()
      await readLoop
      await gateway.dispose()
      MockApplicationUtils.resetServices()
    }
  })
})
