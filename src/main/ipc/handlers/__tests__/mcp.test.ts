import { beforeEach, describe, expect, it, vi } from 'vitest'

import { McpStdioSpawnEnoentError } from '@main/ai/mcp/failureFacts'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { markReportingHandled } from '@shared/utils/errorReporting'

const { appGetMock, pkg } = vi.hoisted(() => ({
  appGetMock: vi.fn(),
  pkg: { uploadDxt: vi.fn(), uploadMcpb: vi.fn() }
}))
vi.mock('@application', () => ({ application: { get: appGetMock } }))
vi.mock('@main/ai/mcp/McpPackageService', () => ({ mcpPackageService: pkg }))

import { mcpHandlers } from '../mcp'

const runtime = { abortTool: vi.fn() }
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
  const spawnMessage = 'spawn /nonexistent/cherry-bogus-bin ENOENT'
  const nativeSpawnError = () =>
    Object.assign(new Error(spawnMessage), { code: 'ENOENT', syscall: 'spawn /nonexistent/cherry-bogus-bin' })

  it('refresh_tools delegates to the separate McpCatalogService with the caller windowId', async () => {
    await mcpHandlers['mcp.server.refresh_tools']({ serverId: 's' }, ctx)
    expect(catalog.refreshTools).toHaveBeenCalledWith('s', 'w1')
  })

  it.each([true, false])('serializes the stdio spawn failure with reporting marked: %s', async (handled) => {
    const error = new McpStdioSpawnEnoentError(nativeSpawnError())
    if (handled) markReportingHandled(error)
    catalog.refreshTools.mockRejectedValueOnce(error)

    const exposed = await mcpHandlers['mcp.server.refresh_tools']({ serverId: 's' }, ctx).catch(
      (error: unknown) => error
    )

    expect(IpcError.from(exposed).toJSON()).toEqual({
      code: 'MCP_STDIO_SPAWN_ENOENT',
      message: spawnMessage,
      ...(handled ? { reportingHandled: true } : {})
    })
  })

  it('rethrows a native spawn-shaped error without stdio connection provenance', async () => {
    const error = nativeSpawnError()
    catalog.refreshTools.mockRejectedValueOnce(error)

    await expect(mcpHandlers['mcp.server.refresh_tools']({ serverId: 's' }, ctx)).rejects.toBe(error)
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
})
