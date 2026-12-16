import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getById: vi.fn(),
  listTasks: vi.fn(),
  getTask: vi.fn(),
  cancelTask: vi.fn()
}))

vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'McpTaskService') {
        return {
          listTasks: mocks.listTasks,
          getTask: mocks.getTask,
          cancelTask: mocks.cancelTask
        }
      }
      if (name === 'PreferenceService') return { get: () => false }
      throw new Error(`Unexpected application.get(${name})`)
    }
  }
}))

vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: { getById: mocks.getById }
}))

vi.mock('@data/services/AgentService', () => ({
  agentService: { listAgents: () => ({ agents: [] }), getAgent: () => undefined }
}))

vi.mock('@main/ai/tools/painting', () => ({
  GENERATE_IMAGE_DESCRIPTION: 'Generate image',
  generateImageFromPrompt: vi.fn(),
  isPaintingError: () => true,
  paintingModelOutput: () => ({ value: '' }),
  resolveConfiguredPaintingModel: () => undefined
}))

const { createCherryToolsServer } = await import('../cherryBuiltinTools')

describe('cherry-tools mcp_task_* session scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getById.mockReturnValue({ id: 'sess-1', agentId: 'agent-1' })
  })

  async function connectServer() {
    const server = createCherryToolsServer({
      agentId: 'agent-1',
      agentDataPath: '/tmp/agent-data',
      sessionId: 'sess-1',
      workspaceSource: { type: 'system' },
      workspacePath: '/tmp/workspace',
      trustedNotifyChannels: [],
      allowAnyOwnedNotifyChannel: false,
      getKnowledgeAccess: () => ({ allKnowledgeBases: false, baseIds: [] })
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    onTestFinished(async () => {
      await client.close().catch(() => undefined)
      await server.close().catch(() => undefined)
    })
    return client
  }

  it('scopes mcp_task_list, mcp_task_status, and mcp_task_cancel strictly to ctx.sessionId', async () => {
    mocks.listTasks.mockReturnValue([{ id: 't-1', status: 'working' }])
    mocks.getTask.mockResolvedValueOnce({ id: 't-1', status: 'completed' }).mockResolvedValueOnce(null)
    mocks.cancelTask.mockResolvedValueOnce(true).mockResolvedValueOnce(false)

    const client = await connectServer()

    const listed = await client.callTool({ name: 'mcp_task_list', arguments: { status: 'active' } })
    expect(mocks.listTasks).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      status: undefined,
      includeTerminal: false
    })
    expect(JSON.parse((listed.content[0] as { text: string }).text)).toEqual({
      tasks: [{ id: 't-1', status: 'working' }]
    })

    const fetched = await client.callTool({ name: 'mcp_task_status', arguments: { task_id: 't-1', refresh: true } })
    expect(mocks.getTask).toHaveBeenCalledWith('t-1', { sessionId: 'sess-1', refresh: true })
    expect(fetched.isError).not.toBe(true)

    const missing = await client.callTool({ name: 'mcp_task_status', arguments: { task_id: 'foreign-task' } })
    expect(mocks.getTask).toHaveBeenLastCalledWith('foreign-task', { sessionId: 'sess-1', refresh: undefined })
    expect(missing.isError).toBe(true)

    const cancelled = await client.callTool({ name: 'mcp_task_cancel', arguments: { task_id: 't-1' } })
    expect(mocks.cancelTask).toHaveBeenCalledWith('t-1', { sessionId: 'sess-1' })
    expect(cancelled.isError).not.toBe(true)

    const cancelDenied = await client.callTool({ name: 'mcp_task_cancel', arguments: { task_id: 'foreign-task' } })
    expect(cancelDenied.isError).toBe(true)
  })
})
