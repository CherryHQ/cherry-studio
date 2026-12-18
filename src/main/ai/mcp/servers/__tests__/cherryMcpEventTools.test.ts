import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getById: vi.fn(),
  getInteractionState: vi.fn(),
  listCatalog: vi.fn(),
  createSubscription: vi.fn(),
  deleteSubscription: vi.fn()
}))

vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'McpEventSubscriptionService') {
        return {
          listCatalog: mocks.listCatalog,
          createSubscription: mocks.createSubscription,
          deleteSubscription: mocks.deleteSubscription
        }
      }
      if (name === 'AgentSessionRuntimeService') {
        return { getInteractionState: mocks.getInteractionState }
      }
      if (name === 'PreferenceService')
        return { get: (key: string) => (key === 'feature.plugins.disabled_ids' ? [] : false) }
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

describe('cherry-tools mcp_events_*', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getById.mockReturnValue({ id: 'sess-1', agentId: 'agent-1' })
    mocks.getInteractionState.mockReturnValue({ currentTurn: 'interactive', userResponse: 'available' })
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

  it('discovers events, blocks unattended watch creation, creates approved watches, and enforces unwatch ownership', async () => {
    mocks.listCatalog.mockResolvedValue([
      { serverId: 'cherry-events', name: 'workspace.file_changed', supported: true }
    ])
    mocks.createSubscription.mockResolvedValue({ id: 'sub-99', status: 'active' })
    mocks.deleteSubscription.mockResolvedValueOnce(true)
    mocks.deleteSubscription.mockReturnValueOnce(true).mockReturnValueOnce(false)

    const client = await connectServer()

    const listed = await client.callTool({ name: 'mcp_events_list', arguments: {} })
    expect(JSON.parse((listed.content[0] as { text: string }).text).events).toHaveLength(1)

    // Unattended / headless turn must never create dynamic watches.
    mocks.getInteractionState.mockReturnValueOnce({ currentTurn: 'headless', userResponse: 'unavailable' })
    const denied = await client.callTool({
      name: 'mcp_events_watch',
      arguments: {
        server_id: 'cherry-events',
        event_name: 'workspace.file_changed',
        instruction: 'Watch file'
      }
    })
    expect(denied.isError).toBe(true)
    expect(mocks.createSubscription).not.toHaveBeenCalled()

    const created = await client.callTool({
      name: 'mcp_events_watch',
      arguments: {
        server_id: 'cherry-events',
        event_name: 'workspace.file_changed',
        instruction: 'Watch file'
      }
    })
    expect(created.isError).not.toBe(true)
    expect(mocks.createSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'agent-1',
        sessionId: 'sess-1',
        permissionProfile: 'readonly_notify'
      })
    )

    mocks.deleteSubscription.mockReset()
    mocks.deleteSubscription.mockReturnValueOnce(true).mockReturnValueOnce(false)
    const unwatched = await client.callTool({ name: 'mcp_events_unwatch', arguments: { subscription_id: 'sub-99' } })
    expect(unwatched.isError).not.toBe(true)
    expect(mocks.deleteSubscription).toHaveBeenCalledWith('sub-99', { agentId: 'agent-1', sessionId: 'sess-1' })

    const foreign = await client.callTool({ name: 'mcp_events_unwatch', arguments: { subscription_id: 'other' } })
    expect(foreign.isError).toBe(true)

    // readonlyEventTurn blocks mutating mcp_events_unwatch while keeping mcp_events_list allowed.
    mocks.getInteractionState.mockReturnValue({
      currentTurn: 'headless',
      userResponse: 'unavailable',
      readonlyEventTurn: true
    })
    const unwatchCountBefore = mocks.deleteSubscription.mock.calls.length
    const readonlyUnwatch = await client.callTool({
      name: 'mcp_events_unwatch',
      arguments: { subscription_id: 'sub-99' }
    })
    expect(readonlyUnwatch.isError).toBe(true)
    expect(mocks.deleteSubscription).toHaveBeenCalledTimes(unwatchCountBefore)

    const readonlyListed = await client.callTool({ name: 'mcp_events_list', arguments: {} })
    expect(readonlyListed.isError).not.toBe(true)
  })
})
