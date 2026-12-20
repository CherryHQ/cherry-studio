import { beforeEach, describe, expect, it, vi } from 'vitest'

const { appGetMock } = vi.hoisted(() => ({
  appGetMock: vi.fn()
}))
vi.mock('@application', () => ({ application: { get: appGetMock } }))

import { mcpHandlers } from '../mcp'

const runtime = {
  runDesktopRequest: (_windowId: string, _requestId: string, run: (signal: AbortSignal) => unknown) =>
    run(new AbortController().signal),
  getResource: vi.fn().mockResolvedValue({ contents: [] }),
  getPrompt: vi.fn(),
  abortTool: vi.fn(),
  authorizeServer: vi.fn(),
  removeServer: vi.fn(),
  getEffectivePackageLaunchConfig: vi.fn()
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
  it.each([undefined, 'topic-1'])('preserves desktop interaction ownership for topic %s', async (topicId) => {
    const requestId = crypto.randomUUID()
    const input = { serverId: 's', requestId, topicId }
    await mcpHandlers['mcp.server.read_resource_preview']({ ...input, uri: 'qa://form', maxChars: 16384 }, ctx)
    await mcpHandlers['mcp.server.get_prompt']({ ...input, name: 'form' }, ctx)

    for (const method of [runtime.getResource, runtime.getPrompt]) {
      expect
        .soft(method.mock.calls[0][0].interactionContext)
        .toStrictEqual(topicId ? { windowId: 'w1', requestId, topicId } : { windowId: 'w1', requestId })
    }
  })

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
})
