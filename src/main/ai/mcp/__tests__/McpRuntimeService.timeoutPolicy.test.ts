import { InMemoryTransport, type CallToolResult, type Progress } from '@modelcontextprotocol/client'
import { Server } from '@modelcontextprotocol/server'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import type { McpServer as McpServerEntity } from '@shared/data/types/mcpServer'
import { getSentryLogContext } from '@shared/utils/sentry'

import { ClientMcpConnection } from '../connections/ClientMcpConnection'

const mcpCatalogMock = vi.hoisted(() => ({
  clearSharedToolsCache: vi.fn(),
  refreshTools: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({ McpCatalogService: mcpCatalogMock } as Record<string, unknown>)
})

const getByIdMock = vi.fn<(id: string) => McpServerEntity>()
vi.mock('@data/services/McpServerService', () => ({
  mcpServerService: { getById: (id: string) => getByIdMock(id), getByIdWithSecrets: (id: string) => getByIdMock(id) }
}))

const { McpRuntimeService } = await import('../McpRuntimeService')

type CallHandler = (
  request: { params: { _meta?: { progressToken?: string | number } } },
  extra: {
    signal: AbortSignal
    sendNotification: (notification: {
      method: 'notifications/progress'
      params: Progress & { progressToken: string | number }
    }) => Promise<void>
  }
) => Promise<CallToolResult>

/**
 * Real-SDK behavior tests for the timeout policy McpRuntimeService owns: a real Client over
 * InMemoryTransport so the SDK's request timer and progress-reset machinery actually run,
 * driven by fake timers. These are the regression guards for #20266 — asserting call outcomes,
 * never the RequestOptions shape (#20297 review).
 */
describe('McpRuntimeService.callTool timeout policy', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    getByIdMock.mockReset()
    mockMainLoggerService.error.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** Real SDK client wired to an in-memory server whose tool handler is `handler`. */
  async function connectRealClient(handler: CallHandler, visibility?: 'app' | 'model'): Promise<ClientMcpConnection> {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const server = new Server({ name: 'slow', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler('tools/list', async () => ({
      tools: [
        {
          name: 'slow-tool',
          description: 'slow',
          inputSchema: { type: 'object' },
          ...(visibility ? { _meta: { ui: { visibility: [visibility] } } } : {})
        }
      ]
    }))
    server.setRequestHandler('tools/call', async (request, context) =>
      handler(request as Parameters<CallHandler>[0], {
        signal: context.mcpReq.signal,
        sendNotification: (notification) => server.notification(notification)
      })
    )
    await server.connect(serverTransport)
    const client = new ClientMcpConnection(
      { name: 'cherry-test', version: '1.0.0' },
      { capabilities: { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} } },
      { toolsChanged() {}, promptsChanged() {}, resourcesChanged() {}, resourceUpdated() {}, log() {} }
    )
    await client.connect(clientTransport)
    return client
  }

  function serverWith(policy: { timeout?: number; longRunning?: boolean }): McpServerEntity {
    return { id: 'srv', name: 'srv', isActive: true, ...policy }
  }

  it('blocks a direct model call to an App-only tool before it reaches the server', async () => {
    getByIdMock.mockReturnValue(serverWith({ timeout: 30 }))
    let callCount = 0
    const client = await connectRealClient(async () => {
      callCount++
      return { content: [{ type: 'text', text: 'app result' }] }
    }, 'app')
    const service = new McpRuntimeService()
    vi.spyOn(service as any, 'getOrCreateConnection').mockResolvedValue(client)
    const args = { serverId: 'srv', name: 'slow-tool', args: {} }

    try {
      await expect(service.callTool({ ...args, audience: 'model' })).rejects.toThrow(/unavailable to the model/)
      expect(callCount).toBe(0)
      await expect(service.callTool({ ...args, audience: 'app' })).resolves.toMatchObject({
        content: [{ type: 'text', text: 'app result' }]
      })
      expect(callCount).toBe(1)
    } finally {
      await client.close()
    }
  })

  it('terminates a call at the per-server timeout', async () => {
    getByIdMock.mockReturnValue(serverWith({ timeout: 1 }))
    const client = await connectRealClient(async () => new Promise<CallToolResult>(() => {}))
    const service = new McpRuntimeService()
    vi.spyOn(service as any, 'getOrCreateConnection').mockResolvedValue(client)

    const call = service.callTool({ serverId: 'srv', name: 'slow-tool', args: {} })
    const rejection = expect(call).rejects.toThrow(/timed out/i)
    await vi.advanceTimersByTimeAsync(1_000)
    await rejection
    const entries = mockMainLoggerService.error.mock.calls.map(([, entry]) => entry)
    expect(entries).toContainEqual(
      expect.objectContaining({ operation: 'mcp.tools.call', failure: expect.objectContaining({ kind: 'expected' }) })
    )
    expect(entries.map((entry) => getSentryLogContext({ ...entry, level: 'error' })).filter(Boolean)).toEqual([])
    await client.close()
  })

  it('preserves cancellation ownership when the SDK wraps the abort reason as a timeout', async () => {
    getByIdMock.mockReturnValue(serverWith({ timeout: 30 }))
    const client = await connectRealClient(async () => new Promise<CallToolResult>(() => {}))
    const service = new McpRuntimeService()
    vi.spyOn(service as any, 'getOrCreateConnection').mockResolvedValue(client)
    const controller = new AbortController()
    const result = service
      .callTool({ serverId: 'srv', name: 'slow-tool', args: {}, signal: controller.signal })
      .catch((error) => error)
    await vi.advanceTimersByTimeAsync(0)
    controller.abort(new Error('User stopped the tool'))
    const error = await result
    expect(error).toHaveProperty('reportingHandled', true)
    expect(mockMainLoggerService.error).not.toHaveBeenCalled()
    await client.close()
  })

  it('keeps a long-running call alive through progress notifications', async () => {
    getByIdMock.mockReturnValue(serverWith({ timeout: 1, longRunning: true }))
    const client = await connectRealClient(async (request, extra) => {
      const token = request.params._meta?.progressToken
      await new Promise<void>((resolve) => {
        let elapsed = 0
        const tick = (): void => {
          elapsed += 500
          extra
            .sendNotification({
              method: 'notifications/progress',
              params: { progressToken: token!, progress: elapsed }
            })
            .catch(() => undefined)
          if (elapsed >= 2_500) resolve()
          else setTimeout(tick, 500)
        }
        setTimeout(tick, 500)
      })
      return { content: [{ type: 'text', text: 'done after renewal' }] }
    })
    const service = new McpRuntimeService()
    vi.spyOn(service as any, 'getOrCreateConnection').mockResolvedValue(client)

    // Outlives the 1s per-progress window thanks to renewal; dead at 1s if reset is dropped.
    const call = service.callTool({ serverId: 'srv', name: 'slow-tool', args: {} })
    const completion = expect(call).resolves.toMatchObject({
      content: [{ type: 'text', text: 'done after renewal' }]
    })
    await vi.advanceTimersByTimeAsync(3_000)
    await completion
    await client.close()
  })

  it('caps a long-running call at the 10-minute total budget', async () => {
    getByIdMock.mockReturnValue(serverWith({ timeout: 60, longRunning: true }))
    const client = await connectRealClient(async (request, extra) => {
      const token = request.params._meta?.progressToken
      const tick = (): void => {
        extra
          .sendNotification({ method: 'notifications/progress', params: { progressToken: token!, progress: 1 } })
          .catch(() => undefined)
        setTimeout(tick, 30_000)
      }
      setTimeout(tick, 30_000)
      return new Promise<CallToolResult>(() => {})
    })
    const service = new McpRuntimeService()
    vi.spyOn(service as any, 'getOrCreateConnection').mockResolvedValue(client)

    const call = service.callTool({ serverId: 'srv', name: 'slow-tool', args: {} })
    const rejection = expect(call).rejects.toThrow(/maximum total timeout exceeded/i)
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 60_000)
    await rejection
    await client.close()
  })

  it('honors explicit timeoutOverride instead of the per-server timeout policy', async () => {
    getByIdMock.mockReturnValue(serverWith({ timeout: 1, longRunning: false }))
    const client = await connectRealClient(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2_000))
      return { content: [{ type: 'text', text: 'completed with override' }] }
    })
    const service = new McpRuntimeService()
    vi.spyOn(service as any, 'getOrCreateConnection').mockResolvedValue(client)

    const call = service.callTool({
      serverId: 'srv',
      name: 'slow-tool',
      args: {},
      timeoutOverride: { timeoutMs: 5_000, resetTimeoutOnProgress: true, maxTotalTimeoutMs: 5_000 }
    })
    const completion = expect(call).resolves.toMatchObject({
      content: [{ type: 'text', text: 'completed with override' }]
    })
    await vi.advanceTimersByTimeAsync(2_000)
    await completion
    await client.close()
  })

  it('does not extend the per-server timeout on progress notifications when longRunning is false (#31471)', async () => {
    getByIdMock.mockReturnValue(serverWith({ timeout: 1, longRunning: false }))
    const client = await connectRealClient(async (request, extra) => {
      const token = request.params._meta?.progressToken
      await new Promise<void>((resolve) => {
        for (let step = 1; step <= 4; step++) {
          setTimeout(() => {
            if (token !== undefined) {
              extra
                .sendNotification({
                  method: 'notifications/progress',
                  params: { progressToken: token, progress: step, total: 4 }
                })
                .catch(() => undefined)
            }
          }, step * 330)
        }
        setTimeout(resolve, 1_400)
      })
      return { content: [{ type: 'text', text: 'Report complete' }] }
    })
    const service = new McpRuntimeService()
    vi.spyOn(service as any, 'getOrCreateConnection').mockResolvedValue(client)

    const call = service.callTool({ serverId: 'srv', name: 'slow-tool', args: {} })
    const rejection = expect(call).rejects.toThrow(/timed out/i)
    await vi.advanceTimersByTimeAsync(1_400)
    await rejection
    await client.close()
  })
})
