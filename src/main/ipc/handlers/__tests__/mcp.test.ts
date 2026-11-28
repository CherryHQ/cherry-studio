import { beforeEach, describe, expect, it, vi } from 'vitest'

const { appGetMock, pkg } = vi.hoisted(() => ({
  appGetMock: vi.fn(),
  pkg: { uploadDxt: vi.fn(), uploadMcpb: vi.fn() }
}))
vi.mock('@application', () => ({ application: { get: appGetMock } }))
vi.mock('@main/ai/mcp/McpPackageService', () => ({ mcpPackageService: pkg }))

import { mcpHandlers } from '../mcp'

const runtime = { abortTool: vi.fn(), getEffectivePackageLaunchConfig: vi.fn() }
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
  it('refresh_tools delegates to the separate McpCatalogService with the caller windowId', async () => {
    await mcpHandlers['mcp.server.refresh_tools']({ serverId: 's' }, ctx)
    expect(catalog.refreshTools).toHaveBeenCalledWith('s', 'w1')
  })

  it('abort_tool_call forwards the callId and isolation scope', async () => {
    await mcpHandlers['mcp.tool.abort_call']({ callId: 'c', scope: 'topic-1' }, ctx)
    expect(runtime.abortTool).toHaveBeenCalledWith('c', 'topic-1')
  })

  it('upload_dxt / upload_mcpb delegate to McpPackageService with the buffer + fileName', async () => {
    const buffer = new ArrayBuffer(4)
    pkg.uploadDxt.mockResolvedValue({ success: true })
    pkg.uploadMcpb.mockResolvedValue({ success: true })
    await mcpHandlers['mcp.package.upload_dxt']({ buffer, fileName: 'a.dxt' }, ctx)
    await mcpHandlers['mcp.package.upload_mcpb']({ buffer, fileName: 'b.mcpb' }, ctx)
    expect(pkg.uploadDxt).toHaveBeenCalledWith(buffer, 'a.dxt')
    expect(pkg.uploadMcpb).toHaveBeenCalledWith(buffer, 'b.mcpb')
  })

  it('get_resolved_config delegates to McpRuntimeService.getEffectivePackageLaunchConfig', async () => {
    const expected = { command: 'node', args: ['/pkg/win.js'], env: { MODE: 'override' } }
    runtime.getEffectivePackageLaunchConfig.mockReturnValue(expected)
    await expect(mcpHandlers['mcp.package.get_resolved_config']({ serverId: 's1' }, ctx)).resolves.toEqual(expected)
    expect(runtime.getEffectivePackageLaunchConfig).toHaveBeenCalledWith('s1')
  })
})
