import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import type { Client } from '@modelcontextprotocol/client'
import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockGetAgent, mockAssertAgentDataDirectory } = vi.hoisted(() => ({
  mockGetAgent: vi.fn(),
  mockAssertAgentDataDirectory: vi.fn()
}))

vi.mock('@data/services/AgentService', () => ({
  agentService: {
    getAgent: mockGetAgent
  }
}))

vi.mock('@main/ai/agents/agentDataDirectory', () => ({
  assertAgentDataDirectory: (...args: unknown[]) => mockAssertAgentDataDirectory(...args)
}))

const { McpServer } = await import('@modelcontextprotocol/server')
const { withComponentPreferences } = await import('@main/services/plugins/builtin/mcpPreferences')
const { CHERRY_MCP_SERVER } = await import('@shared/ai/tools/cherryToolIdentity')
const { memoryInstructions } = await import('@main/services/plugins/builtin/workspace/plugin')
const { registerAgentMemory } = await import('../agentMemory')

type Result = { isError?: boolean; content: Array<{ type: string; text?: string }> }
const clients: Client[] = []

async function createServer(): Promise<Client> {
  const ctx = { agentId, agentDataPath }
  const client = await connectMcpTestClient(() => {
    const server = new McpServer(
      { name: CHERRY_MCP_SERVER.WORKSPACE, version: '1.0.0' },
      { instructions: memoryInstructions(ctx.agentDataPath) }
    )
    registerAgentMemory(server, ctx)
    return withComponentPreferences(server, CHERRY_MCP_SERVER.WORKSPACE)
  })
  clients.push(client)
  return client
}

async function callTool(client: Client | Promise<Client>, args: Record<string, unknown>): Promise<Result> {
  return (await client).callTool({ name: 'memory', arguments: args })
}

let agentId: string
let agentDataPath: string

describe('agent-memory MCP server', () => {
  let agentsDataRoot: string
  let memoryPath: string

  beforeEach(async () => {
    vi.clearAllMocks()
    agentId = 'agent_1'
    mockGetAgent.mockReturnValue({ id: agentId })
    agentsDataRoot = await mkdtemp(path.join(os.tmpdir(), 'agent-memory-'))
    agentDataPath = path.join(agentsDataRoot, agentId)
    memoryPath = path.join(agentDataPath, 'memory')
    await mkdir(memoryPath, { recursive: true })
    await writeFile(path.join(agentDataPath, 'SOUL.md'), '')
    await writeFile(path.join(agentDataPath, 'USER.md'), '')
    mockAssertAgentDataDirectory.mockImplementation(async () => agentDataPath)
  })

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()))
    await rm(agentsDataRoot, { recursive: true, force: true })
  })

  it('blocks stale writes and preserves the existing journal across reactivation', async () => {
    const client = await createServer()
    await callTool(client, { action: 'append', text: 'first event' })
    const journal = path.join(memoryPath, 'JOURNAL.jsonl')
    const before = await readFile(journal, 'utf8')
    mockBuiltinPlugins(['builtin.workspace'])
    try {
      const stale = await callTool(client, { action: 'append', text: 'should not persist' })
      expect(stale.isError).toBe(true)
      expect(stale.content[0].text).toContain('disabled')
    } finally {
      mockBuiltinPlugins([])
    }
    expect(await readFile(journal, 'utf8')).toBe(before)
    expect((await callTool(await createServer(), { action: 'append', text: 'next event' })).isError).toBeFalsy()
  })
  it('delivers agent-specific memory instructions during MCP initialization', async () => {
    const client = await createServer()

    expect(client.getInstructions()).toContain(path.join(memoryPath, 'FACT.md'))
    expect(client.getInstructions()).toContain(path.join(memoryPath, 'JOURNAL.jsonl'))
    expect(client.getInstructions()).toContain('update replaces')
    expect(client.getInstructions()).toContain('append records')
    expect(client.getInstructions()).toContain('search retrieves')
  })

  it('updates FACT.md atomically', async () => {
    await callTool(createServer(), { action: 'update', content: '# Facts\n\nNew knowledge' })

    expect(await readFile(path.join(memoryPath, 'FACT.md'), 'utf-8')).toBe('# Facts\n\nNew knowledge')
    expect((await readdir(memoryPath)).filter((entry) => entry.endsWith('.tmp'))).toEqual([])
  })

  it('finds the first event in a UTF-8 BOM journal', async () => {
    const event = { ts: '2026-12-22T09:00:00Z', tags: ['release'], text: 'Atlas 上线' }
    await writeFile(path.join(memoryPath, 'JOURNAL.jsonl'), '\uFEFF' + JSON.stringify(event) + '\r\n')

    const result = await callTool(createServer(), { action: 'search', query: 'Atlas' })
    expect(result.content[0].text).toContain(event.text)
  })

  it.each(['', '\n', '\r\n'])('keeps journal entries separate after a final record ending in %j', async (ending) => {
    const journal = path.join(memoryPath, 'JOURNAL.jsonl')
    const first = JSON.stringify({ ts: '2026-12-09T09:30:00Z', tags: ['release'], text: 'Atlas 已发布' })
    await writeFile(journal, first + ending)

    const added = await callTool(createServer(), { action: 'append', text: 'Atlas verified', tags: ['release'] })
    expect(added.isError).toBeFalsy()
    const result = await callTool(createServer(), { action: 'search', tag: 'release' })
    expect(result.content[0].text).toContain('Atlas verified')
    expect(result.content[0].text).toContain('Atlas 已发布')
    expect((await readFile(journal, 'utf8')).startsWith(first + (ending || '\n') + '{')).toBe(true)
  })

  it('appends and searches journal entries', async () => {
    const server = createServer()
    await callTool(server, { action: 'append', text: 'Deployed v1.0', tags: ['deploy'] })
    await callTool(server, { action: 'append', text: 'Fixed login bug', tags: ['bugfix'] })
    await callTool(server, { action: 'append', text: 'Deployed v2.0', tags: ['deploy'] })

    const result = await callTool(server, { action: 'search', tag: 'deploy' })
    const parsed = JSON.parse(result.content[0].text!)
    expect(parsed.map((entry: { text: string }) => entry.text)).toEqual(['Deployed v2.0', 'Deployed v1.0'])
  })

  it.each([
    { action: 'update' },
    { action: 'append' },
    { action: 'update', content: 42 },
    { action: 'append', text: 42 }
  ])('rejects missing or non-string memory content without writing: %j', async (args) => {
    const result = await callTool(createServer(), args)
    expect(result).toMatchObject({ isError: true })
    expect(result.content[0].text).toContain('Input validation error')
    expect(await readdir(memoryPath)).toEqual([])
  })

  it('rejects an unknown action', async () => {
    const result = await callTool(createServer(), { action: 'nope' })
    expect(result).toMatchObject({ isError: true })
    expect(result.content[0].text).toContain('Input validation error')
  })

  it('rejects an agent data path that no longer matches the agent', async () => {
    mockAssertAgentDataDirectory.mockResolvedValueOnce(path.join(agentDataPath, 'other'))
    const result = await callTool(createServer(), { action: 'update', content: 'x' })
    expect(result).toMatchObject({ isError: true })
    expect(result.content[0].text).toContain('Agent data path mismatch')
  })

  it('stops memory access after the owning agent is deleted', async () => {
    mockGetAgent.mockReturnValueOnce(null)
    const result = await callTool(createServer(), { action: 'update', content: 'test' })
    expect(result).toMatchObject({ isError: true })
    expect(result.content[0].text).toContain('Agent not found')
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture creates POSIX-compatible symbolic links.
  it.skipIf(process.platform === 'win32')('never follows a FACT.md symlink', async () => {
    const outsideFile = path.join(agentsDataRoot, 'outside-fact.md')
    await writeFile(outsideFile, 'outside')
    await symlink(outsideFile, path.join(memoryPath, 'FACT.md'))

    const result = await callTool(createServer(), { action: 'update', content: 'replacement' })

    expect(result).toMatchObject({ isError: true })
    expect(await readFile(outsideFile, 'utf-8')).toBe('outside')
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture creates POSIX-compatible symbolic links.
  it.skipIf(process.platform === 'win32')('never follows a JOURNAL.jsonl symlink', async () => {
    const outsideFile = path.join(agentsDataRoot, 'outside-journal.jsonl')
    await writeFile(outsideFile, '{"text":"outside"}\n')
    await symlink(outsideFile, path.join(memoryPath, 'JOURNAL.jsonl'))

    const appendResult = await callTool(createServer(), { action: 'append', text: 'inside' })
    const searchResult = await callTool(createServer(), { action: 'search' })

    expect(appendResult).toMatchObject({ isError: true })
    expect(searchResult).toMatchObject({ isError: true })
    expect(await readFile(outsideFile, 'utf-8')).toBe('{"text":"outside"}\n')
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture creates POSIX-compatible symbolic links.
  it.skipIf(process.platform === 'win32')('rejects a symlinked memory directory', async () => {
    const outsideDir = path.join(agentsDataRoot, 'outside-memory')
    await mkdir(outsideDir)
    await rm(memoryPath, { recursive: true })
    await symlink(outsideDir, memoryPath, 'dir')

    const result = await callTool(createServer(), { action: 'update', content: 'replacement' })

    expect(result).toMatchObject({ isError: true })
    expect(await readdir(outsideDir)).toEqual([])
  })
})
