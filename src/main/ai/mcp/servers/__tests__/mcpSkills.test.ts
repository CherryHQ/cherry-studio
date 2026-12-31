import { InMemoryTransport, type Client } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { setupTestDatabase } from '@test-helpers/db'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { createMcpSkillsFixture } from '@test-helpers/mcpSkills'
import { callKeyOf, createPiTestGate } from '@test-helpers/piTestSupport'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentMcpServerTable } from '@data/db/schemas/assistantRelations'
import { agentService } from '@data/services/AgentService'
import { mcpServerService } from '@data/services/McpServerService'
import { ClientMcpConnection } from '@main/ai/mcp/connections/ClientMcpConnection'
import type { McpConnection } from '@main/ai/mcp/connections/McpConnection'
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
    const catalog = new McpCatalogService()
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
    mockMainLoggerService.warn.mockClear()
    fixture.repeatCursor(true)
    expect(payload(await client.callTool({ name: 'list_mcp_skills', arguments: {} }))).toMatchObject([
      { serverId, skills: [], error: expect.stringContaining('Repeated') }
    ])
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        agentId,
        serverId,
        elapsedMs: expect.any(Number),
        aborted: false,
        error: expect.any(Error)
      })
    )
    mockMainLoggerService.warn.mockClear()
    fixture.repeatCursor(false)
    fixture.advertise(false)
    await runtime.stopServer(serverId)
    expect(payload(await client.callTool({ name: 'list_mcp_skills', arguments: {} }))).toEqual([
      { serverId, skills: [] }
    ])
    expect(mockMainLoggerService.warn).not.toHaveBeenCalled()
  })

  it('rejects list_mcp_skills when the outer signal aborts instead of returning an empty list', async () => {
    mockMainLoggerService.warn.mockClear()
    const catalog = application.get('McpCatalogService')
    const listSkillsSpy = vi.spyOn(catalog, 'listSkills').mockImplementation(
      (_id, signal) =>
        new Promise((_resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason ?? new Error('aborted'))
            return
          }
          signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
        })
    )
    const abortController = new AbortController()
    const pending = client.callTool({ name: 'list_mcp_skills', arguments: {} }, { signal: abortController.signal })
    await vi.waitFor(() => expect(listSkillsSpy).toHaveBeenCalledTimes(1))
    abortController.abort(new Error('caller cancelled'))
    await expect(pending).rejects.toThrow()
    await vi.waitFor(() =>
      expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          agentId,
          serverId,
          aborted: true
        })
      )
    )
  })
})
