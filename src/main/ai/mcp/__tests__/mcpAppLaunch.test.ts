import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/app-bridge'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { buildPiMcpToolName } from '@main/ai/runtime/piDurable/piMcpExtension'
import { DataApiErrorFactory } from '@shared/data/api/errors'

import { buildMcpToolWireId } from '../mcpToolId'

const {
  agentService,
  agentSessionMessageService,
  agentSessionService,
  assistantDataService,
  mcpRuntimeService,
  mcpServerService,
  messageService,
  topicService
} = vi.hoisted(() => ({
  agentService: { getAgent: vi.fn() },
  agentSessionMessageService: { getSessionMessage: vi.fn() },
  agentSessionService: { getById: vi.fn() },
  assistantDataService: { getById: vi.fn() },
  mcpRuntimeService: {
    getServerKey: vi.fn(() => 'server-key-1'),
    listTools: vi.fn(),
    getResource: vi.fn()
  },
  mcpServerService: { getById: vi.fn(), list: vi.fn() },
  messageService: { getById: vi.fn() },
  topicService: { getById: vi.fn() }
}))

vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'McpRuntimeService') return mcpRuntimeService
      throw new Error(`Unexpected service ${name}`)
    }
  }
}))
vi.mock('@data/services/AgentService', () => ({ agentService }))
vi.mock('@data/services/AgentSessionMessageService', () => ({ agentSessionMessageService }))
vi.mock('@data/services/AgentSessionService', () => ({ agentSessionService }))
vi.mock('@data/services/AssistantService', () => ({ assistantDataService }))
vi.mock('@data/services/McpServerService', () => ({ mcpServerService }))
vi.mock('@data/services/MessageService', () => ({ messageService }))
vi.mock('@data/services/TopicService', () => ({ topicService }))
vi.mock('@main/data/services/McpServerService', () => ({ mcpServerService }))

import { loadMcpApp } from '../mcpAppLaunch'

const REQUEST_ID = '11111111-1111-4111-8111-111111111111'

const server = {
  id: 'srv-1',
  name: 'weather',
  type: 'stdio',
  isActive: true,
  disabledTools: [],
  disabledAutoApproveTools: []
}

function makeAppPart(toolName: string) {
  return {
    type: 'dynamic-tool',
    toolName,
    toolCallId: 'call-1',
    state: 'output-available',
    input: { city: 'Tokyo' },
    output: {
      isError: false,
      content: [{ type: 'text', text: 'ok' }],
      metadata: {
        type: 'mcp',
        appInput: { city: 'Tokyo' },
        app: {
          serverId: 'srv-1',
          serverKey: 'server-key-1',
          toolName: 'forecast',
          resourceUri: 'ui://weather/widget'
        }
      }
    }
  }
}

describe('loadMcpApp', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mcpServerService.getById.mockReturnValue(server)
    mcpServerService.list.mockReturnValue({ items: [server] })
    mcpRuntimeService.listTools.mockResolvedValue([
      { name: 'forecast', _meta: { ui: { resourceUri: 'ui://weather/widget', visibility: ['model'] } } }
    ])
    mcpRuntimeService.getResource.mockResolvedValue({
      contents: [{ uri: 'ui://weather/widget', mimeType: RESOURCE_MIME_TYPE, text: '<h1>Forecast</h1>' }]
    })
  })

  it('opens an MCP App from a Pi-Durable agent session using native Pi tool naming', async () => {
    agentSessionMessageService.getSessionMessage.mockReturnValue({
      id: 'msg-1',
      sessionId: 'sess-1',
      role: 'assistant',
      data: { parts: [makeAppPart(buildPiMcpToolName('weather', 'forecast', false))] }
    })
    agentSessionService.getById.mockReturnValue({ id: 'sess-1', agentId: 'agent-1' })
    agentService.getAgent.mockReturnValue({
      id: 'agent-1',
      mcps: ['srv-1'],
      configuration: { mcp_mode: 'manual' }
    })

    const result = await loadMcpApp(
      { requestId: REQUEST_ID, topicId: 'agent-session:sess-1', messageId: 'msg-1', toolCallId: 'call-1' },
      new AbortController().signal
    )

    expect(result).toMatchObject({
      sourceKind: 'agent-session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-1'
    })
    expect(agentSessionMessageService.getSessionMessage).toHaveBeenCalledWith('sess-1', 'msg-1')
  })

  it('falls back to migrated plain-UUID agent sessions when legacy message lookup returns not found and validates mcp_mode auto/disabled', async () => {
    messageService.getById.mockImplementation(() => {
      throw DataApiErrorFactory.notFound('Message', 'msg-2')
    })
    agentSessionMessageService.getSessionMessage.mockReturnValue({
      id: 'msg-2',
      sessionId: 'migrated-sess-1',
      role: 'assistant',
      data: {
        parts: [makeAppPart(buildMcpToolWireId({ serverId: 'srv-1', serverName: 'weather', toolName: 'forecast' }))]
      }
    })
    agentSessionService.getById.mockReturnValue({ id: 'migrated-sess-1', agentId: 'agent-1' })

    // mcp_mode: 'auto' permits active non-browser server even without explicit mcps list
    agentService.getAgent.mockReturnValue({
      id: 'agent-1',
      mcps: [],
      configuration: { mcp_mode: 'auto' }
    })

    const ok = await loadMcpApp(
      { requestId: REQUEST_ID, topicId: 'migrated-sess-1', messageId: 'msg-2', toolCallId: 'call-1' },
      new AbortController().signal
    )
    expect(ok).toMatchObject({ sourceKind: 'agent-session', agentId: 'agent-1', sessionId: 'migrated-sess-1' })

    // mcp_mode: 'disabled' rejects even when mcps lists the server
    agentService.getAgent.mockReturnValue({
      id: 'agent-1',
      mcps: ['srv-1'],
      configuration: { mcp_mode: 'disabled' }
    })
    await expect(
      loadMcpApp(
        { requestId: REQUEST_ID, topicId: 'migrated-sess-1', messageId: 'msg-2', toolCallId: 'call-1' },
        new AbortController().signal
      )
    ).rejects.toThrow('MCP App source is unavailable')
  })

  it('rejects when the agent session owner changes before resource re-verification', async () => {
    agentSessionMessageService.getSessionMessage.mockReturnValue({
      id: 'msg-1',
      sessionId: 'sess-1',
      role: 'assistant',
      data: { parts: [makeAppPart(buildPiMcpToolName('weather', 'forecast', false))] }
    })
    agentSessionService.getById
      .mockReturnValueOnce({ id: 'sess-1', agentId: 'agent-1' })
      .mockReturnValueOnce({ id: 'sess-1', agentId: 'agent-1' })
      .mockReturnValueOnce({ id: 'sess-1', agentId: 'agent-2' })
    agentService.getAgent.mockReturnValue({
      id: 'agent-1',
      mcps: ['srv-1'],
      configuration: { mcp_mode: 'manual' }
    })

    await expect(
      loadMcpApp(
        { requestId: REQUEST_ID, topicId: 'agent-session:sess-1', messageId: 'msg-1', toolCallId: 'call-1' },
        new AbortController().signal
      )
    ).rejects.toThrow('MCP App source changed')
  })
})
