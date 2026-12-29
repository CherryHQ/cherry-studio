import { beforeEach, describe, expect, it, vi } from 'vitest'

const { appGetMock } = vi.hoisted(() => ({
  appGetMock: vi.fn()
}))
vi.mock('@application', () => ({ application: { get: appGetMock } }))

import { mcpHandlers } from '../mcp'

const runtime = {
  abortTool: vi.fn(),
  authorizeServer: vi.fn(),
  removeServer: vi.fn(),
  getEffectivePackageLaunchConfig: vi.fn(),
  getServerSummary: vi.fn()
}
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

  it('get_resolved_config delegates to McpRuntimeService.getEffectivePackageLaunchConfig', async () => {
    const expected = { command: 'node', args: ['/pkg/win.js'], env: { MODE: 'override' } }
    runtime.getEffectivePackageLaunchConfig.mockReturnValue(expected)
    await expect(mcpHandlers['mcp.package.get_resolved_config']({ serverId: 's1' }, ctx)).resolves.toEqual(expected)
    expect(runtime.getEffectivePackageLaunchConfig).toHaveBeenCalledWith('s1')
  })

  it('server.get_summary delegates to McpRuntimeService.getServerSummary', async () => {
    const expected = { configuredCount: 4, activeCount: 3, connectedCount: 2, stdioActiveCount: 1 }
    runtime.getServerSummary.mockReturnValue(expected)
    await expect(mcpHandlers['mcp.server.get_summary'](undefined, ctx)).resolves.toEqual(expected)
    expect(runtime.getServerSummary).toHaveBeenCalledTimes(1)
  })
})
