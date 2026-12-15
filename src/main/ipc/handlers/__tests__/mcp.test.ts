import { beforeEach, describe, expect, it, vi } from 'vitest'

const { appGetMock } = vi.hoisted(() => ({
  appGetMock: vi.fn()
}))
vi.mock('@application', () => ({ application: { get: appGetMock } }))

import { mcpHandlers } from '../mcp'

const runtime = { abortTool: vi.fn(), authorizeServer: vi.fn(), removeServer: vi.fn() }
const catalog = { refreshTools: vi.fn() }
const ctx = { senderId: 'w1' }

beforeEach(() => {
  vi.clearAllMocks()
  appGetMock.mockImplementation((name: string) => {
    if (name === 'McpRuntimeService') return runtime
    if (name === 'McpCatalogService') return catalog
    throw new Error(`Unexpected application.get(${name})`)
  })
})

describe('mcpHandlers', () => {
  it('refresh_tools triggers passive background discovery without interactive OAuth', async () => {
    await mcpHandlers['mcp.server.refresh_tools']({ serverId: 's' }, ctx)
    expect(catalog.refreshTools).toHaveBeenCalledWith('s')
  })

  it('authorize delegates explicitly to McpRuntimeService.authorizeServer with sender windowId', async () => {
    runtime.authorizeServer.mockResolvedValue(undefined)
    await mcpHandlers['mcp.server.authorize']({ serverId: 's' }, ctx)
    expect(runtime.authorizeServer).toHaveBeenCalledWith('s', 'w1')
  })

  it('abort_tool_call forwards the callId and isolation scope', async () => {
    await mcpHandlers['mcp.tool.abort_call']({ callId: 'c', scope: 'topic-1' }, ctx)
    expect(runtime.abortTool).toHaveBeenCalledWith('c', 'topic-1')
  })

  it('server.remove delegates directly to McpRuntimeService.removeServer', async () => {
    runtime.removeServer.mockResolvedValue(undefined)
    await mcpHandlers['mcp.server.remove']({ serverId: 'srv-1' }, ctx)
    expect(runtime.removeServer).toHaveBeenCalledWith('srv-1')
  })
})
