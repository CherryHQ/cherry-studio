import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'

import {
  InsufficientScopeError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SseError,
  UnauthorizedError,
  type Tool
} from '@modelcontextprotocol/client'
import { createMcpHandler, Server } from '@modelcontextprotocol/server'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { net } from 'electron'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import type { McpServerChange } from '@data/services/McpServerService'
import { BaseService } from '@main/core/lifecycle'
import { buildMcpToolWireId } from '@main/utils/mcpToolId'
import type { McpServer } from '@shared/data/types/mcpServer'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'
import { maskMcpUrl } from '@shared/utils/vault'

import { fetchMcpHandler } from '../connections/__tests__/fetchMcpHandler'
import type * as ExternalMcpConnectionModule from '../connections/ExternalMcpConnection'
import type { McpConnectionEvents } from '../connections/McpConnection'
import { mcpPackageService } from '../McpPackageService'
import { oauthServerUrlHash } from '../oauth/storage'

const mcpCatalogMock = vi.hoisted(() => ({
  clearSharedToolsCache: vi.fn(),
  listTools: () => [],
  refreshTools: vi.fn().mockResolvedValue(undefined)
}))
const interactionMocks = vi.hoisted(() => ({
  getWindow: vi.fn<() => object | undefined>(() => ({})),
  send: vi.fn(),
  broadcastToType: vi.fn()
}))
const connectionFactoryMocks = vi.hoisted(() => ({
  createExternal: vi.fn(),
  authorizeExternalScope: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    McpCatalogService: mcpCatalogMock,
    WindowManager: { getWindow: interactionMocks.getWindow },
    IpcApiService: { send: interactionMocks.send, broadcastToType: interactionMocks.broadcastToType }
  } as Record<string, unknown>)
})

vi.mock('../connections/ExternalMcpConnection', async (importOriginal) => {
  const actual = await importOriginal<typeof ExternalMcpConnectionModule>()
  return {
    ...actual,
    createExternalMcpConnection: connectionFactoryMocks.createExternal,
    authorizeExternalMcpScope: connectionFactoryMocks.authorizeExternalScope
  }
})

const getByIdMock = vi.fn<(id: string) => McpServer>()
const deleteServerMock = vi.fn()
const listServersMock = vi.fn<() => { items: McpServer[] }>(() => ({ items: [] }))
const onServerChangedMock = vi.fn<(listener: (change: McpServerChange) => void) => { dispose: () => void }>()
vi.mock('@data/services/McpServerService', () => ({
  mcpServerService: {
    getById: (id: string) => getByIdMock(id),
    getByIdWithSecrets: (id: string) => getByIdMock(id),
    delete: (id: string) => deleteServerMock(id),
    findByIdOrName: (id: string) => getByIdMock(id),
    onChanged: (listener: (change: McpServerChange) => void) => onServerChangedMock(listener),
    list: () => listServersMock()
  }
}))

const { McpRuntimeService, redactSensitive, McpCallToolPayloadSchema, McpGetResourcePayloadSchema } =
  await import('../McpRuntimeService')

/** Build the JSON server key shape the service uses internally (only `id` is read by close logic). */
function serverKeyFor(id: string): string {
  const fingerprint = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        baseUrl: undefined,
        command: undefined,
        args: [],
        registryUrl: undefined,
        env: undefined,
        headers: undefined
      })
    )
    .digest('hex')

  return JSON.stringify({
    id,
    fingerprint
  })
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('McpRuntimeService embedded interaction authorization', () => {
  beforeEach(() => {
    BaseService.resetInstances()
    interactionMocks.getWindow.mockReset().mockReturnValue(new EventEmitter())
    getByIdMock.mockReturnValue({ id: 'server-1', name: 'Trusted server' } as McpServer)
    interactionMocks.send.mockReset()
  })

  it('targets the originating window and accepts a response only from that window', async () => {
    const service = new McpRuntimeService()
    const pending = service.requestInteraction({
      serverId: 'server-1',
      windowId: 'window-1',
      topicId: 'topic-1',
      kind: 'sampling',
      payload: { maxTokens: 20 },
      signal: new AbortController().signal
    })
    const requestId = interactionMocks.send.mock.calls[0]?.[2].requestId as string

    await expect(service.respondInteraction({ requestId, decision: 'accept' }, 'window-2')).resolves.toBe(false)
    await expect(service.respondInteraction({ requestId, decision: 'accept' }, 'window-1')).resolves.toBe(true)
    await expect(pending).resolves.toMatchObject({ requestId, decision: 'accept' })
    expect(interactionMocks.send).toHaveBeenCalledWith(
      'window-1',
      'mcp.interaction.requested',
      expect.objectContaining({
        requestId,
        topicId: 'topic-1',
        kind: 'sampling',
        serverId: 'server-1',
        serverName: 'Trusted server'
      })
    )
    expect(interactionMocks.send).toHaveBeenCalledWith('window-1', 'mcp.interaction.ended', { requestId })
    await expect(service.respondInteraction({ requestId, decision: 'accept' }, 'window-1')).resolves.toBe(false)
  })

  it('validates accepted form values in Main and releases an invalid pending form when its window closes', async () => {
    const service = new McpRuntimeService()
    const window = new EventEmitter()
    interactionMocks.getWindow.mockReturnValue(window)
    const pending = service.requestInteraction({
      serverId: 'server-1',
      windowId: 'window-1',
      topicId: 'topic-1',
      kind: 'elicitation',
      payload: {
        method: 'elicitation/create',
        params: {
          message: 'Count',
          requestedSchema: {
            type: 'object',
            properties: { count: { type: 'integer', minimum: 1 } },
            required: ['count']
          }
        }
      },
      signal: new AbortController().signal
    })
    const requestId = interactionMocks.send.mock.calls[0][2].requestId
    await expect(
      service.respondInteraction({ requestId, decision: 'accept', value: { count: 0 } }, 'window-1')
    ).rejects.toThrow()
    expect(interactionMocks.send).not.toHaveBeenCalledWith('window-1', 'mcp.interaction.ended', { requestId })
    const rejected = expect(pending).rejects.toThrow(/window/i)
    window.emit('closed')
    await rejected
    expect(interactionMocks.send).toHaveBeenCalledWith('window-1', 'mcp.interaction.ended', { requestId })
    await expect(
      service.respondInteraction({ requestId, decision: 'accept', value: { count: 1 } }, 'window-1')
    ).resolves.toBe(false)
  })

  it.each([undefined, 'legacy-id'])('authorizes URL elicitation with protocol ID %s', async (elicitationId) => {
    const service = new McpRuntimeService()
    const payload = {
      method: 'elicitation/create',
      params: {
        mode: 'url',
        message: 'Authorize access',
        url: 'https://example.com/authorize',
        ...(elicitationId ? { elicitationId } : {})
      }
    }
    const pending = service.requestInteraction({
      serverId: 'server-1',
      windowId: 'window-1',
      topicId: 'topic-1',
      kind: 'elicitation',
      payload,
      signal: new AbortController().signal
    })
    const requestId = interactionMocks.send.mock.calls[0][2].requestId
    expect(interactionMocks.send.mock.calls[0][2].payload).toEqual(payload)
    await service.respondInteraction({ requestId, decision: 'accept' }, 'window-1')
    await expect(pending).resolves.toEqual({ requestId, decision: 'accept' })

    expect(() =>
      service.requestInteraction({
        serverId: 'server-1',
        windowId: 'window-1',
        topicId: 'topic-1',
        kind: 'elicitation',
        payload: { ...payload, params: { ...payload.params, url: 'invalid URL' } },
        signal: new AbortController().signal
      })
    ).toThrow()
  })

  it('rejects without an active window and cancels a pending authorization with its tool call', async () => {
    const service = new McpRuntimeService()
    interactionMocks.getWindow.mockReturnValueOnce(undefined)
    await expect(
      service.requestInteraction({
        serverId: 'server-1',
        windowId: 'missing',
        topicId: 'topic-1',
        kind: 'roots',
        payload: {},
        signal: new AbortController().signal
      })
    ).rejects.toThrow(/originating window is unavailable/)

    const controller = new AbortController()
    const pending = service.requestInteraction({
      serverId: 'server-1',
      windowId: 'window-1',
      topicId: 'topic-1',
      kind: 'elicitation',
      payload: {
        method: 'elicitation/create',
        params: { message: 'Confirm', requestedSchema: { type: 'object', properties: {} } }
      },
      signal: controller.signal
    })
    controller.abort(new Error('tool call cancelled'))
    await expect(pending).rejects.toThrow('tool call cancelled')
  })
})

describe('McpRuntimeService connection ownership', () => {
  const server = { id: 'server-1', name: 'docs', isActive: true } as McpServer

  beforeEach(() => {
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    getByIdMock.mockReturnValue(server)
    deleteServerMock.mockReset()
    onServerChangedMock.mockReset().mockReturnValue({ dispose: vi.fn() })
    connectionFactoryMocks.createExternal.mockReset()
  })

  it('exposes instructions only while the current active configuration owns its connection', async () => {
    const service = new McpRuntimeService()
    expect(service.getConnectedServerInstructions(server.id)).toBeUndefined()
    const connection = {
      era: 'modern',
      instructions: 'Search the docs.',
      listTools: async () => [],
      close: async () => {}
    }
    vi.spyOn(service as any, 'createConnection').mockResolvedValue(connection)
    await service.listTools(server.id)
    expect(service.getConnectedServerInstructions(server.id)).toMatchObject({
      serverId: server.id,
      text: 'Search the docs.'
    })
    getByIdMock.mockReturnValue({ ...server, isActive: false })
    expect(service.getConnectedServerInstructions(server.id)).toBeUndefined()
    getByIdMock.mockReturnValue({ ...server, baseUrl: 'https://other.example/mcp' })
    expect(service.getConnectedServerInstructions(server.id)).toBeUndefined()
    getByIdMock.mockReturnValue(server)
    await service.stopServer(server.id)
    expect(service.getConnectedServerInstructions(server.id)).toBeUndefined()
  })

  it('retries the detached transport after a failed stop without making it reusable', async () => {
    const service = new McpRuntimeService()
    const close = vi.fn(async () => {}).mockRejectedValueOnce(new Error('stop failed'))
    const create = vi.spyOn(service as any, 'createConnection').mockResolvedValue({
      era: 'modern',
      instructions: 'Search',
      listTools: async () => [],
      close
    })
    await service.listTools(server.id)
    await expect(service.stopServer(server.id)).rejects.toThrow('stop failed')
    expect(service.getConnectedServerInstructions(server.id)).toBeUndefined()
    await Promise.all([service.stopServer(server.id), service.stopServer(server.id)])
    expect(close).toHaveBeenCalledTimes(2)
    expect(create).toHaveBeenCalledOnce()
  })

  it.each(['direct', 'forwarded'])('checks the saved tool ID before a %s call with only the raw name', async (path) => {
    const service = new McpRuntimeService()
    const name = 'search_docs'
    const id = buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: name })
    getByIdMock.mockReturnValue({ ...server, toolSettings: { [id]: { enabled: false } } })
    const call =
      path === 'direct'
        ? service.callTool({ serverId: server.id, name, args: {} })
        : service.forwardRequest(
            server.id,
            'tools/call',
            { name },
            { capabilities: {}, signal: new AbortController().signal }
          )
    await expect(call).rejects.toThrow('MCP tool is disabled: search_docs')
    expect(connectionFactoryMocks.createExternal).not.toHaveBeenCalled()
  })

  it.each(['direct', 'task', 'forwarded'] as const)(
    'rechecks changes during connection setup before %s dispatch',
    async (route) => {
      const service = new McpRuntimeService()
      for (const setting of [{ enabled: false }, { autoApprove: false }]) {
        getByIdMock.mockReturnValue(server)
        const dispatch = vi.fn().mockResolvedValue({ content: [] })
        vi.spyOn(service as any, 'getOrCreateConnection').mockImplementation(async () => {
          getByIdMock.mockReturnValue({ ...server, toolSettings: { search_docs: setting } })
          return { callTool: dispatch, forwardRequest: dispatch }
        })
        const name = 'search_docs'
        const call =
          route === 'direct'
            ? service.callTool({ serverId: server.id, name, args: {} })
            : route === 'task'
              ? service.callToolOrTask({ serverId: server.id, name, args: {} })
              : service.forwardRequest(
                  server.id,
                  'tools/call',
                  { name },
                  { capabilities: {}, signal: new AbortController().signal }
                )
        await expect(call).rejects.toThrow(setting.enabled === false ? /disabled/ : /approval changed/)
        expect(dispatch).not.toHaveBeenCalled()
      }
    }
  )

  it('blocks stale plugin server snapshots after the parent is disabled', async () => {
    const service = new McpRuntimeService()
    const snapshot = { ...server, sourcePluginId: 'fixture.tools', installSource: 'plugin' as const }
    getByIdMock.mockReturnValue({ ...snapshot, isActive: false })
    await expect(service.callTool({ serverId: snapshot.id, name: 'test', args: {} })).rejects.toThrow(/disabled/i)
    expect(connectionFactoryMocks.createExternal).not.toHaveBeenCalled()
  })

  it('answers capability queries with an empty list once the server is disabled', async () => {
    const service = new McpRuntimeService()
    getByIdMock.mockReturnValue({ ...server, isActive: false })
    const create = vi.spyOn(service as any, 'createConnection')

    await expect(service.listResources(server.id)).resolves.toEqual([])
    await expect(service.listResourceTemplates(server.id)).resolves.toEqual([])
    await expect(service.listPrompts(server.id)).resolves.toEqual([])
    expect(create).not.toHaveBeenCalled()
  })

  it('cancels both pending resource lists when the user disables the server', async () => {
    const service = new McpRuntimeService()
    const resourcesStarted = createDeferred<void>()
    const templatesStarted = createDeferred<void>()
    const pending = createDeferred<[]>()
    vi.spyOn(service as any, 'createConnection').mockResolvedValue({
      listResources: () => {
        resourcesStarted.resolve()
        return pending.promise
      },
      listResourceTemplates: () => {
        templatesStarted.resolve()
        return pending.promise
      },
      close: async () => pending.reject(new Error('Connection closed'))
    })

    const lists = Promise.all([service.listResources(server.id), service.listResourceTemplates(server.id)])
    await Promise.all([resourcesStarted.promise, templatesStarted.promise])
    getByIdMock.mockReturnValue({ ...server, isActive: false })
    await Promise.all([service.stopServer(server.id), expect(lists).resolves.toEqual([[], []])])
  })

  it.each(['listResources', 'listResourceTemplates'] as const)(
    'propagates %s failures while active',
    async (method) => {
      const service = new McpRuntimeService()
      const error = new Error('Connection closed')
      vi.spyOn(service as any, 'createConnection').mockResolvedValue({
        [method]: async () => {
          throw error
        }
      })

      await expect(service[method](server.id)).rejects.toBe(error)
    }
  )

  it('allows a resource caller to cancel while a shared health probe is pending', async () => {
    const service = new McpRuntimeService()
    const health = createDeferred<void>()
    const connection = { health: () => health.promise, listResources: vi.fn().mockResolvedValue([]) }
    ;(service as any).connections.set(service.getServerKey(server), connection)
    const controller = new AbortController()
    const result = service.listResources(server.id, 'use', controller.signal)
    const active = service.listResources(server.id)
    controller.abort(new Error('paused during probe'))
    try {
      await expect(result).rejects.toBe(controller.signal.reason)
    } finally {
      health.resolve()
      await active
    }
    expect(connection.listResources).toHaveBeenCalledTimes(1)
  }, 3000)

  it.each(['listResources', 'listResourceTemplates'] as const)(
    'preserves %s cancellation when the server is also disabled',
    async (method) => {
      const { McpCatalogService } = await import('../McpCatalogService')
      const catalog = new McpCatalogService()
      const service = new McpRuntimeService()
      vi.spyOn(catalog as any, 'runtimeService').mockReturnValue(service)
      const controller = new AbortController()
      const started = createDeferred<AbortSignal | undefined>()
      const pending = createDeferred<[]>()
      vi.spyOn(service as any, 'createConnection').mockResolvedValue({
        [method]: (_mode: string, signal?: AbortSignal) => {
          started.resolve(signal)
          return pending.promise
        }
      })
      mockMainLoggerService.debug.mockClear()
      mockMainLoggerService.error.mockClear()
      const result = catalog[method](server.id, controller.signal)
      const signal = await started.promise
      getByIdMock.mockReturnValue({ ...server, isActive: false })
      controller.abort(new Error('Chat paused'))
      const error = new SdkError(SdkErrorCode.RequestTimeout, String(controller.signal.reason))
      pending.reject(error)
      await expect(result).rejects.toBe(error)
      expect(signal).toBe(controller.signal)
      expect(mockMainLoggerService.debug).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          failure: expect.objectContaining({ outcome: 'cancelled' })
        })
      )
      expect(mockMainLoggerService.error).not.toHaveBeenCalled()
    }
  )

  it('keeps the original resource error when the server state cannot be read again', async () => {
    const service = new McpRuntimeService()
    const error = new Error('Connection closed')
    vi.spyOn(service as any, 'createConnection').mockResolvedValue({
      listResources: async () => {
        getByIdMock.mockImplementationOnce(() => {
          throw new Error('Server unavailable')
        })
        throw error
      }
    })

    await expect(service.listResources(server.id)).rejects.toBe(error)
  })

  it('identifies the source server on both resource lists', async () => {
    const service = new McpRuntimeService()
    const resource = { name: 'Readme', uri: 'file:///README.md' }
    const template = { name: 'File', uriTemplate: 'file:///{name}' }
    vi.spyOn(service as any, 'createConnection').mockResolvedValue({
      listResources: async () => [resource],
      listResourceTemplates: async () => [template]
    })

    const source = { serverId: server.id, serverName: server.name }
    await expect(
      Promise.all([service.listResources(server.id), service.listResourceTemplates(server.id)])
    ).resolves.toEqual([[{ ...resource, ...source }], [{ ...template, ...source }]])
  })

  it('invalidates an in-flight Skill request and cached connection when only the package directory changes', async () => {
    const service = new McpRuntimeService()
    const started = createDeferred<void>()
    const response = createDeferred<[]>()
    getByIdMock.mockReturnValue({ ...server, type: 'stdio', dxtPath: '/packages/first' })
    vi.spyOn(service as any, 'createConnection').mockResolvedValue({
      era: 'modern',
      serverVersion: '1.0.0',
      listSkills: () => {
        started.resolve()
        return response.promise
      },
      close: async () => {}
    })
    const pending = service.listSkills(server.id)
    await started.promise
    getByIdMock.mockReturnValue({ ...server, type: 'stdio', dxtPath: '/packages/second' })
    response.resolve([])
    await expect(pending).rejects.toThrow('MCP skill request was invalidated')
    await expect(service.getServerVersion(server.id, { mode: 'connected-only' })).resolves.toBeNull()
    await service.stopServer(server.id)
  })

  it('shares a failed health probe and backs off before creating one replacement for concurrent callers', async () => {
    const service = new McpRuntimeService()
    const health = createDeferred<void>()
    const closing = createDeferred<void>()
    const stale = { health: vi.fn(() => health.promise), close: vi.fn(() => closing.promise) }
    const tools = [{ name: 'ready', inputSchema: { type: 'object' } }]
    const connection = { era: 'modern', listTools: vi.fn().mockResolvedValue(tools) }
    ;(service as any).connections.set(service.getServerKey(server), stale)
    const create = vi.spyOn(service as any, 'createConnection').mockResolvedValue(connection)

    const first = service.listTools(server.id)
    const second = service.listTools(server.id)
    const failure = new SdkError(SdkErrorCode.RequestTimeout, 'connection is stale')
    const failed = expect(Promise.all([first, second])).rejects.toBe(failure)
    health.reject(failure)
    await vi.waitFor(() => expect(stale.close).toHaveBeenCalledTimes(1))
    const retryAt = (service as any).connectFailures.get(service.getServerKey(server)).retryAt
    const now = vi.spyOn(Date, 'now').mockReturnValue(retryAt)
    try {
      closing.resolve()
      await failed
      expect(stale.health).toHaveBeenCalledTimes(1)
      expect(create).not.toHaveBeenCalled()
      await expect(Promise.all([service.listTools(server.id), service.listTools(server.id)])).resolves.toEqual([
        tools,
        tools
      ])
      expect(create).toHaveBeenCalledTimes(1)
    } finally {
      now.mockRestore()
    }
    expect((service as any).connections.get(service.getServerKey(server))).toBe(connection)
  })

  it('reinitializes a remote URL server instead of stopping retries when a health probe returns HTTP 404', async () => {
    const urlServer: McpServer = {
      ...server,
      id: 'remote-404',
      name: 'remote-mcp',
      type: 'streamableHttp',
      baseUrl: 'https://docs.example/mcp',
      command: undefined
    }
    getByIdMock.mockReturnValue(urlServer)

    const service = new McpRuntimeService()
    const expiredSession = new SdkHttpError(SdkErrorCode.ClientHttpFailedToOpenStream, 'Session not found', {
      status: 404
    })
    const stale = {
      health: vi.fn().mockRejectedValue(expiredSession),
      close: vi.fn().mockResolvedValue(undefined)
    }
    const tools = [{ name: 'ready', inputSchema: { type: 'object' } }]
    const replacement = { era: 'modern', listTools: vi.fn().mockResolvedValue(tools), close: vi.fn() }
    const key = service.getServerKey(urlServer)
    ;(service as any).connections.set(key, stale)
    const create = vi.spyOn(service as any, 'createConnection').mockResolvedValue(replacement)

    await expect(Promise.all([service.listTools(urlServer.id), service.listTools(urlServer.id)])).resolves.toEqual([
      tools,
      tools
    ])

    expect(stale.health).toHaveBeenCalledTimes(1)
    expect(stale.close).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledTimes(1)
    expect((service as any).connectFailures.size).toBe(0)
    expect((service as any).connections.get(key)).toBe(replacement)
  })

  it('still stops retrying if reinitializing after a 404 health probe also returns HTTP 404', async () => {
    const urlServer: McpServer = {
      ...server,
      id: 'remote-missing',
      name: 'remote-missing',
      type: 'streamableHttp',
      baseUrl: 'https://docs.example/missing',
      command: undefined
    }
    getByIdMock.mockReturnValue(urlServer)

    const service = new McpRuntimeService()
    const expiredSession = new SdkHttpError(SdkErrorCode.ClientHttpFailedToOpenStream, 'Session not found', {
      status: 404
    })
    const missingEndpoint = new SdkHttpError(SdkErrorCode.ClientHttpFailedToOpenStream, 'Endpoint not found', {
      status: 404
    })
    const stale = {
      health: vi.fn().mockRejectedValue(expiredSession),
      close: vi.fn().mockResolvedValue(undefined)
    }
    const key = service.getServerKey(urlServer)
    ;(service as any).connections.set(key, stale)
    const create = vi.spyOn(service as any, 'createConnection').mockRejectedValue(missingEndpoint)

    await expect(service.listTools(urlServer.id)).rejects.toBe(missingEndpoint)
    await expect(service.listTools(urlServer.id)).rejects.toBe(missingEndpoint)

    expect(stale.close).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledTimes(1)
    expect((service as any).connectFailures.get(key)?.retryAt).toBe(Infinity)
  })

  it('aborts 404 session reinitialization when stopServer runs while the stale connection is closing', async () => {
    const urlServer: McpServer = {
      ...server,
      id: 'remote-stop',
      name: 'remote-stop',
      type: 'streamableHttp',
      baseUrl: 'https://docs.example/mcp',
      command: undefined
    }
    getByIdMock.mockReturnValue(urlServer)

    const service = new McpRuntimeService()
    const closing = createDeferred<void>()
    const expiredSession = new SdkHttpError(SdkErrorCode.ClientHttpFailedToOpenStream, 'Session not found', {
      status: 404
    })
    const stale = {
      health: vi.fn().mockRejectedValue(expiredSession),
      close: vi.fn(() => closing.promise)
    }
    ;(service as any).connections.set(service.getServerKey(urlServer), stale)
    const create = vi.spyOn(service as any, 'createConnection')

    const pending = service.listTools(urlServer.id)
    const aborted = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(stale.close).toHaveBeenCalledTimes(1))

    const stopping = service.stopServer(urlServer.id)
    closing.resolve()

    await aborted
    await stopping
    expect(create).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'URL', update: (base: McpServer): McpServer => ({ ...base, baseUrl: 'https://new.example/mcp' }) },
    {
      label: 'headers',
      update: (base: McpServer): McpServer => ({ ...base, headers: { Authorization: 'Bearer rotated' } })
    }
  ])(
    'aborts 404 session reinitialization when $label changes while the stale connection is closing',
    async ({ update }) => {
      const urlServer: McpServer = {
        ...server,
        id: 'remote-config-change',
        name: 'remote-config-change',
        type: 'streamableHttp',
        baseUrl: 'https://old.example/mcp',
        headers: { Authorization: 'Bearer original' },
        command: undefined
      }
      getByIdMock.mockReturnValue(urlServer)

      const service = new McpRuntimeService()
      await (service as any).onInit()
      const [onChanged] = onServerChangedMock.mock.calls[0]
      const closing = createDeferred<void>()
      const expiredSession = new SdkHttpError(SdkErrorCode.ClientHttpFailedToOpenStream, 'Session not found', {
        status: 404
      })
      const stale = {
        health: vi.fn().mockRejectedValue(expiredSession),
        close: vi.fn(() => closing.promise)
      }
      const tools = [{ name: 'fresh', inputSchema: { type: 'object' } }]
      const replacement = { era: 'modern', listTools: vi.fn().mockResolvedValue(tools), close: vi.fn() }
      ;(service as any).connections.set(service.getServerKey(urlServer), stale)
      const create = vi.spyOn(service as any, 'createConnection').mockResolvedValue(replacement)

      const pending = service.listTools(urlServer.id)
      const aborted = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      await vi.waitFor(() => expect(stale.close).toHaveBeenCalledTimes(1))

      const updatedServer = update(urlServer)
      getByIdMock.mockReturnValue(updatedServer)
      onChanged({ serverId: urlServer.id, kind: 'updated' })

      closing.resolve()
      await aborted
      expect(create).not.toHaveBeenCalled()

      await expect(service.listTools(urlServer.id)).resolves.toEqual(tools)
      expect(create).toHaveBeenCalledTimes(1)
      expect(create).toHaveBeenCalledWith(updatedServer, null, expect.any(AbortSignal))
    }
  )

  it('recovers an established production SSE session when its health probe POST returns HTTP 404', async () => {
    const toolV1: Tool = { name: 'sse_v1', inputSchema: { type: 'object' } }
    const toolV2: Tool = { name: 'sse_v2', inputSchema: { type: 'object' } }
    let sessionCounter = 0
    let expiredSessionId: string | undefined
    const sessions = new Map<string, http.ServerResponse>()
    const expiredPingStatuses: number[] = []

    const sseServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/sse') {
        const sessionId = `session-${++sessionCounter}`
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive'
        })
        res.write(`event: endpoint\ndata: /messages?sessionId=${sessionId}\n\n`)
        sessions.set(sessionId, res)
        req.on('close', () => {
          if (sessions.get(sessionId) === res) sessions.delete(sessionId)
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/messages') {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        let raw = ''
        req.setEncoding('utf8')
        req.on('data', (chunk) => {
          raw += chunk
        })
        req.on('end', () => {
          const message = JSON.parse(raw) as { id?: number | string; method?: string }
          if (sessionId === expiredSessionId) {
            if (message.method === 'ping') expiredPingStatuses.push(404)
            res.writeHead(404, { 'content-type': 'text/plain' })
            res.end('Session not found')
            return
          }
          const stream = sessions.get(sessionId)
          if (!stream) {
            res.writeHead(404, { 'content-type': 'text/plain' })
            res.end('Unknown session')
            return
          }
          res.writeHead(202)
          res.end()
          const sendEvent = (payload: unknown) => {
            stream.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
          }
          if (message.method === 'server/discover' && message.id !== undefined) {
            sendEvent({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32601, message: 'Method not found' }
            })
          } else if (message.method === 'initialize' && message.id !== undefined) {
            sendEvent({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'sse-fixture', version: '1.0.0' }
              }
            })
          } else if (message.method === 'ping' && message.id !== undefined) {
            sendEvent({ jsonrpc: '2.0', id: message.id, result: {} })
          } else if (message.method === 'tools/list' && message.id !== undefined) {
            sendEvent({
              jsonrpc: '2.0',
              id: message.id,
              result: { tools: sessionId === 'session-1' ? [toolV1] : [toolV2] }
            })
          }
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => sseServer.listen(0, '127.0.0.1', resolve))
    const { port } = sseServer.address() as AddressInfo
    const urlServer: McpServer = {
      ...server,
      id: 'remote-sse-404',
      name: 'remote-sse',
      type: 'sse',
      baseUrl: `http://127.0.0.1:${port}/sse`,
      headers: { Authorization: 'Bearer fixture' },
      command: undefined
    }
    getByIdMock.mockReturnValue(urlServer)

    const fetchSpy = vi.spyOn(net, 'fetch').mockImplementation((input, init) => globalThis.fetch(input, init))
    const real = await vi.importActual<{
      createExternalMcpConnection: typeof ExternalMcpConnectionModule.createExternalMcpConnection
    }>('../connections/ExternalMcpConnection')
    connectionFactoryMocks.createExternal.mockImplementation(real.createExternalMcpConnection)

    const service = new McpRuntimeService()
    try {
      await expect(service.listTools(urlServer.id, 'refresh')).resolves.toContainEqual(toolV1)
      expect(sessionCounter).toBe(1)

      expiredSessionId = 'session-1'

      await expect(
        Promise.all([service.listTools(urlServer.id, 'refresh'), service.listTools(urlServer.id, 'refresh')])
      ).resolves.toEqual([[toolV2], [toolV2]])
      expect(expiredPingStatuses).toEqual([404])
      expect(sessionCounter).toBe(2)
      expect((service as any).connectFailures.size).toBe(0)
    } finally {
      await service.stopServer(urlServer.id)
      for (const stream of sessions.values()) stream.end()
      await new Promise<void>((resolve) => sseServer.close(() => resolve()))
      fetchSpy.mockRestore()
    }
  })

  it.each(['restart', 'stop', 'remove', 'shutdown'])('awaits failed-health cleanup on %s', async (operation) => {
    const service = new McpRuntimeService()
    const closing = createDeferred<void>()
    const failure = new SdkError(SdkErrorCode.RequestTimeout, 'connection is stale')
    const stale = {
      health: async () => {
        throw failure
      },
      close: vi.fn(() => closing.promise)
    }
    const key = service.getServerKey(server)
    ;(service as any).connections.set(key, stale)
    const replacement = { era: 'legacy', health: async () => {}, listTools: async () => [], close: vi.fn() }
    const create = vi.spyOn(service as any, 'createConnection').mockResolvedValue(replacement)
    const failed = expect(service.listTools(server.id)).rejects.toBe(failure)
    await vi.waitFor(() => expect(stale.close).toHaveBeenCalledTimes(1))

    let completed = false
    const action =
      operation === 'restart'
        ? service.restartServer(server.id)
        : operation === 'stop'
          ? service.stopServer(server.id)
          : operation === 'remove'
            ? service.removeServer(server.id)
            : (service as any).onStop()
    const pending = action.then(() => {
      completed = true
    })
    const waiting =
      operation === 'restart' ? expect(service.listTools(server.id)).resolves.toEqual([]) : Promise.resolve()
    try {
      if (operation === 'restart') {
        const caller = new AbortController()
        const cancelled = expect(
          service.getPrompt({ serverId: server.id, name: 'ready', signal: caller.signal })
        ).rejects.toThrow('cancel closing waiter')
        caller.abort(new Error('cancel closing waiter'))
        await cancelled
      }
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(completed).toBe(false)
      expect(create).not.toHaveBeenCalled()
    } finally {
      closing.resolve()
      await Promise.all([failed, pending, waiting])
    }

    expect(stale.close).toHaveBeenCalledTimes(1)
    expect((service as any).connections.get(key)).toBe(operation === 'restart' ? replacement : undefined)
    if (operation === 'restart') {
      expect(create).toHaveBeenCalledTimes(1)
      expect(await service.getServerLogs(server.id)).toContainEqual(
        expect.objectContaining({ message: 'Server connected (legacy)' })
      )
    }
  })

  it('cancels only the caller waiting on shared initialization', async () => {
    const service = new McpRuntimeService()
    const activation = createDeferred<unknown>()
    let activationSignal!: AbortSignal
    vi.spyOn(service as any, 'createConnection').mockImplementation((_server, _context, signal) => {
      activationSignal = signal as AbortSignal
      activationSignal.addEventListener('abort', () => activation.reject(activationSignal.reason), { once: true })
      return activation.promise
    })
    const caller = new AbortController()
    const first = service.getPrompt({ serverId: server.id, name: 'ready', signal: caller.signal })
    const second = service.getPrompt({ serverId: server.id, name: 'ready' })
    const cancelled = expect(first).rejects.toThrow('cancel first caller')
    caller.abort(new Error('cancel first caller'))
    await cancelled
    expect(activationSignal.aborted).toBe(false)

    const result = { messages: [{ role: 'user', content: { type: 'text', text: 'ready' } }] }
    activation.resolve({ era: 'modern', getPrompt: vi.fn().mockResolvedValue(result) })
    await expect(second).resolves.toEqual(result)
    expect((service as any).pendingConnections.size).toBe(0)
  })

  it('cancels a health waiter without interrupting another caller or replacing the connection', async () => {
    const service = new McpRuntimeService()
    const health = createDeferred<void>()
    const tools = [{ name: 'ready', inputSchema: { type: 'object' } }]
    const connection = { health: () => health.promise, listTools: async () => tools }
    ;(service as any).connections.set(service.getServerKey(server), connection)
    const create = vi.spyOn(service as any, 'createConnection')
    const controller = new AbortController()
    const cancelled = expect(
      service.getPrompt({ serverId: server.id, name: 'ready', signal: controller.signal })
    ).rejects.toThrow('cancel waiter')
    const active = service.listTools(server.id)
    controller.abort(new Error('cancel waiter'))
    await cancelled
    health.resolve()
    await expect(active).resolves.toEqual(tools)
    expect(create).not.toHaveBeenCalled()
  })

  it.each(['stop', 'remove', 'shutdown'])('cancels initialization and awaits cleanup on %s', async (operation) => {
    const service = new McpRuntimeService()
    const cleanup = createDeferred<void>()
    let activationSignal!: AbortSignal
    vi.spyOn(service as any, 'createConnection').mockImplementation((_server, _context, signal) => {
      activationSignal = signal as AbortSignal
      return new Promise((_resolve, reject) => {
        activationSignal.addEventListener('abort', () => cleanup.promise.then(() => reject(activationSignal.reason)), {
          once: true
        })
      })
    })
    const pending = service.listTools(server.id)
    const cancelled = expect(pending).rejects.toThrow(/abort/i)
    const closing =
      operation === 'stop'
        ? service.stopServer(server.id)
        : operation === 'remove'
          ? service.removeServer(server.id)
          : (service as any).onStop()

    expect(activationSignal.aborted).toBe(true)
    expect(deleteServerMock).not.toHaveBeenCalled()
    cleanup.resolve()
    await Promise.all([closing, cancelled])
    expect((service as any).pendingConnections.size).toBe(0)
    expect((service as any).connections.size).toBe(0)
    if (operation === 'remove') expect(deleteServerMock).toHaveBeenCalledWith(server.id)
  })

  it('removes a server without waiting for its pending health probe or reconnecting afterward', async () => {
    const service = new McpRuntimeService()
    const health = createDeferred<void>()
    const close = vi.fn().mockResolvedValue(undefined)
    ;(service as any).connections.set(service.getServerKey(server), { health: () => health.promise, close })
    const create = vi.spyOn(service as any, 'createConnection')
    const pending = service.listTools(server.id)
    const removed = expect(pending).rejects.toThrow(/removed/)

    await service.removeServer(server.id)
    expect(close).toHaveBeenCalledTimes(1)
    health.resolve()
    await removed
    expect(create).not.toHaveBeenCalled()
  })

  it('cleans up live connections and caches via cleanupRemovedServer after DB row is already deleted', async () => {
    const service = new McpRuntimeService()
    const close = vi.fn().mockResolvedValue(undefined)
    ;(service as any).connections.set(service.getServerKey(server), { health: vi.fn(), close })
    service.setServerStatus(server.id, 'connected')

    getByIdMock.mockImplementation(() => {
      throw new Error(`McpServer ${server.id} not found`)
    })

    await service.cleanupRemovedServer(server)

    expect(close).toHaveBeenCalledTimes(1)
    expect(deleteServerMock).not.toHaveBeenCalled()
    expect(mcpCatalogMock.clearSharedToolsCache).toHaveBeenCalledWith(server.id)
    expect(MockMainCacheServiceUtils.getSharedCacheValue(`mcp.status.${server.id}` as any)).toBeUndefined()
  })

  it('rejects direct removal of plugin-managed servers', async () => {
    const service = new McpRuntimeService()
    const pluginServer: McpServer = {
      ...server,
      id: 'plugin-srv-1',
      name: 'Plugin MCP',
      installSource: 'plugin',
      sourcePluginId: 'acme-tools'
    }
    getByIdMock.mockReturnValue(pluginServer)

    await expect(service.removeServer(pluginServer.id)).rejects.toThrow(/managed by plugin "acme-tools"/)
    expect(deleteServerMock).not.toHaveBeenCalled()
  })

  it('removes the recorded legacy dxtPath directory even when display name differs from package name', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-runtime-dxt-cleanup-'))
    const mcpDir = path.join(tempRoot, 'mcp')
    const recordedDxtDir = path.join(mcpDir, 'server-manifest-name')
    fs.mkdirSync(recordedDxtDir, { recursive: true })
    fs.writeFileSync(path.join(recordedDxtDir, 'manifest.json'), JSON.stringify({ name: 'manifest-name' }))

    const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      const base = key === 'feature.mcp' ? mcpDir : path.join(tempRoot, key)
      return filename ? path.join(base, filename) : base
    })

    try {
      const service = new McpRuntimeService()
      const legacyServer: McpServer = {
        ...server,
        id: 'legacy-dxt-1',
        name: 'Custom Manifest Display Name',
        type: 'stdio',
        dxtPath: recordedDxtDir
      }
      getByIdMock.mockReturnValue(legacyServer)

      await service.removeServer(legacyServer.id)

      expect(deleteServerMock).toHaveBeenCalledWith(legacyServer.id)
      expect(fs.existsSync(recordedDxtDir)).toBe(false)
    } finally {
      getPathSpy.mockRestore()
      fs.rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('keeps shared OAuth storage until the last server with a masked URL is removed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-oauth-'))
    const paths = vi.spyOn(application, 'getPath').mockReturnValue(dir)
    try {
      const service = new McpRuntimeService()
      const baseUrl = 'https://example.test/mcp?token=fixture'
      const file = path.join(dir, oauthServerUrlHash(baseUrl) + '_oauth.json')
      fs.writeFileSync(file, '{}')
      getByIdMock.mockImplementation((id) => ({ ...server, id, baseUrl }))
      listServersMock.mockReturnValueOnce({ items: [{ ...server, id: 'second', baseUrl: maskMcpUrl(baseUrl) }] })
      await service.removeServer('first')
      expect(fs.existsSync(file)).toBe(true)
      await service.removeServer('second')
      expect(fs.existsSync(file)).toBe(false)
    } finally {
      paths.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps shared dxtPath directory until the last dependent row is removed', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-runtime-shared-dxt-'))
    const mcpDir = path.join(tempRoot, 'mcp')
    const sharedDxtDir = path.join(mcpDir, 'server-shared-pkg')
    fs.mkdirSync(sharedDxtDir, { recursive: true })
    fs.writeFileSync(path.join(sharedDxtDir, 'manifest.json'), JSON.stringify({ name: 'shared-pkg' }))

    const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      const base = key === 'feature.mcp' ? mcpDir : path.join(tempRoot, key)
      return filename ? path.join(base, filename) : base
    })

    try {
      const service = new McpRuntimeService()
      const originalServer: McpServer = {
        ...server,
        id: 'legacy-shared-1',
        name: 'Custom Shared Name',
        type: 'stdio',
        dxtPath: sharedDxtDir
      }
      const duplicateServer: McpServer = {
        ...server,
        id: 'legacy-shared-2',
        name: 'Duplicate Shared Name',
        type: 'stdio',
        dxtPath: sharedDxtDir
      }

      // Removing the duplicate leaves the original row in DB -> shared files must remain on disk
      getByIdMock.mockReturnValue(duplicateServer)
      listServersMock.mockReturnValue({ items: [originalServer] })
      await service.removeServer(duplicateServer.id)
      expect(deleteServerMock).toHaveBeenCalledWith(duplicateServer.id)
      expect(fs.existsSync(path.join(sharedDxtDir, 'manifest.json'))).toBe(true)

      // Removing the last remaining owner removes the directory from disk
      getByIdMock.mockReturnValue(originalServer)
      listServersMock.mockReturnValue({ items: [] })
      await service.removeServer(originalServer.id)
      expect(deleteServerMock).toHaveBeenCalledWith(originalServer.id)
      expect(fs.existsSync(sharedDxtDir)).toBe(false)
    } finally {
      listServersMock.mockReturnValue({ items: [] })
      getPathSpy.mockRestore()
      fs.rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})

describe('McpRuntimeService tools/list legacy fallback', () => {
  const server: McpServer = {
    id: 'fallback-server',
    name: 'docs',
    type: 'streamableHttp',
    baseUrl: 'https://docs.example/mcp',
    headers: { Authorization: 'Bearer fixture' },
    isActive: true
  }
  const tool = { name: 'echo', inputSchema: { type: 'object' as const } }
  const original = new SdkError(SdkErrorCode.InvalidResult, 'Invalid modern tools/list result')
  const mockConnection = (era: 'modern' | 'legacy') => ({
    era,
    instructions: `${era} instructions`,
    serverCapabilities: { tools: {} },
    health: vi.fn().mockResolvedValue(undefined),
    listTools: vi.fn<() => Promise<Tool[]>>().mockResolvedValue([tool]),
    close: vi.fn().mockResolvedValue(undefined)
  })

  beforeEach(() => {
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    getByIdMock.mockReturnValue(server)
    deleteServerMock.mockReset()
    onServerChangedMock.mockReset().mockReturnValue({ dispose: vi.fn() })
    connectionFactoryMocks.createExternal.mockReset()
    connectionFactoryMocks.authorizeExternalScope.mockReset()
  })

  it('reuses legacy stdio discovery until a restart or a modern-only upgrade', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-stdio-prior-'))
    const trace = path.join(dir, 'methods')
    const script = `
      const fs = require('node:fs')
      const record = method => fs.appendFileSync(process.argv[1], method + '\\n')
      record('spawn')
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { method, id } = JSON.parse(line)
        if (id == null) return
        record(method)
        const result = method === 'initialize'
          ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'prior', version: '1' } }
          : { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }
        const upgraded = fs.existsSync(process.argv[1] + '.modern')
        const unsupported = { error: { code: -32601, message: 'Method not found' } }
        let response = { result: upgraded ? { ...result, resultType: 'complete', ttlMs: 0, cacheScope: 'private' } : result }
        if (method === 'server/discover') {
          response = upgraded ? { result: { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } } } : unsupported
        } else if (upgraded && method === 'initialize') {
          response = unsupported
        }
        console.log(JSON.stringify({ jsonrpc: '2.0', id, ...response }))
      })
    `
    const stdio: McpServer = {
      id: 'stdio-prior',
      name: 'prior',
      type: 'stdio',
      command: process.execPath,
      args: ['-e', script, trace],
      isActive: true
    }
    getByIdMock.mockReturnValue(stdio)
    const actual = await vi.importActual<typeof ExternalMcpConnectionModule>('../connections/ExternalMcpConnection')
    connectionFactoryMocks.createExternal.mockImplementation(actual.createExternalMcpConnection)
    const methods = () => fs.readFileSync(trace, 'utf8').trim().split('\n')
    const cold = ['spawn', 'server/discover', 'spawn', 'initialize', 'tools/list']
    const warm = ['spawn', 'initialize', 'tools/list']
    const first = new McpRuntimeService()
    try {
      await expect(first.listTools(stdio.id)).resolves.toMatchObject([{ name: 'echo' }])
      expect(methods()).toEqual(cold)
      await first._doStop()
      BaseService.resetInstances()
      const second = new McpRuntimeService()
      try {
        await expect(second.listTools(stdio.id)).resolves.toMatchObject([{ name: 'echo' }])
        expect(methods()).toEqual([...cold, ...warm])
        await second.restartServer(stdio.id)
        await second.listTools(stdio.id)
        expect(methods().filter((m) => m !== 'ping')).toEqual([...cold, ...warm, ...cold])
      } finally {
        await second._doStop()
      }

      fs.writeFileSync(trace + '.modern', '')
      fs.writeFileSync(trace, '')
      BaseService.resetInstances()
      const upgraded = new McpRuntimeService()
      try {
        await expect(upgraded.listTools(stdio.id)).resolves.toMatchObject([{ name: 'echo' }])
        expect(methods()).toEqual(['spawn', 'initialize', 'spawn', 'server/discover', 'spawn', 'tools/list'])
      } finally {
        await upgraded._doStop()
      }
    } finally {
      if (!first.isStopped) await first._doStop()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 30000)

  it.each([true, false])('lists and calls tools over HTTP (malformed modern list: %s)', async (malformed) => {
    const service = new McpRuntimeService()
    const methods: string[] = []
    const content = [{ type: 'text' as const, text: 'echoed' }]
    const handler = createMcpHandler(
      () => {
        const mcp = new Server({ name: 'dual-protocol', version: '1' }, { capabilities: { tools: {} } })
        mcp.setRequestHandler('tools/list', async () => ({ tools: [tool] }))
        mcp.setRequestHandler('tools/call', async () => ({ content }))
        return mcp
      },
      { legacy: 'stateless' }
    )
    const fetch = vi.spyOn(net, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      const method = request.method === 'POST' ? (await request.clone().json()).method : request.method
      const modern = request.headers.get('mcp-protocol-version') === '2026-07-28'
      methods.push(`${modern ? 'modern' : 'legacy'}:${method}`)
      const response = await fetchMcpHandler(handler, request)
      if (!malformed || !modern || method !== 'tools/list') return response
      const body = await response.json()
      return Response.json({ ...body, result: { tools: [tool] } }, response)
    })
    const real = await vi.importActual<{
      createExternalMcpConnection: typeof ExternalMcpConnectionModule.createExternalMcpConnection
    }>('../connections/ExternalMcpConnection')
    connectionFactoryMocks.createExternal.mockImplementation(real.createExternalMcpConnection)
    try {
      await expect(service.listTools(server.id)).resolves.toContainEqual(tool)
      await expect(service.callTool({ serverId: server.id, name: tool.name, args: {} })).resolves.toMatchObject({
        content
      })
      expect(methods).toContain('modern:server/discover')
      expect(methods).toContain('modern:tools/list')
      expect(methods.filter((method) => method.endsWith(':initialize'))).toEqual(malformed ? ['legacy:initialize'] : [])
      if (malformed) expect(methods).toContain('legacy:tools/list')
      expect(methods).toContain(`${malformed ? 'legacy' : 'modern'}:tools/call`)
    } finally {
      await service.stopServer(server.id)
      await handler.close()
      fetch.mockRestore()
    }
  })

  it.each(['inMemory', 'list error', 'health error'] as const)('keeps the existing path for %s', async (path) => {
    const service = new McpRuntimeService()
    const modern = mockConnection('modern')
    const timeout = new SdkError(SdkErrorCode.RequestTimeout, 'tools/list timed out')
    if (path === 'inMemory') {
      getByIdMock.mockReturnValue({ ...server, name: BuiltinMcpServerNames.sequentialThinking, type: 'inMemory' })
      vi.spyOn(service as any, 'createConnection').mockResolvedValue(modern)
      modern.listTools.mockRejectedValue(original)
      await expect(service.listTools(server.id)).rejects.toBe(original)
      expect(connectionFactoryMocks.createExternal).not.toHaveBeenCalled()
    } else {
      connectionFactoryMocks.createExternal.mockResolvedValue(modern)
      if (path === 'health error') {
        await expect(service.listTools(server.id)).resolves.toEqual([tool])
        modern.health.mockRejectedValue(original)
      } else {
        modern.listTools.mockRejectedValue(timeout)
      }
      await expect(service.listTools(server.id)).rejects.toBe(path === 'health error' ? original : timeout)
      expect(connectionFactoryMocks.createExternal).toHaveBeenCalledTimes(1)
    }
    await service.stopServer(server.id)
  })

  it.each([
    ['ConnectionClosed', new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed')],
    ['InvalidResult', original]
  ] as const)('preserves the original %s when stopped during tools/list', async (_code, error) => {
    const service = new McpRuntimeService()
    const started = createDeferred<void>()
    const listing = createDeferred<Tool[]>()
    let closed = false
    const modern = {
      ...mockConnection('modern'),
      get era() {
        if (closed) throw new Error('MCP client is not connected')
        return 'modern'
      },
      close: vi.fn(async () => {
        closed = true
        listing.reject(error)
      })
    }
    modern.listTools.mockImplementation(() => {
      started.resolve()
      return listing.promise
    })
    connectionFactoryMocks.createExternal.mockResolvedValueOnce(modern)

    const failed = expect(service.listTools(server.id)).rejects.toBe(error)
    await started.promise
    await Promise.all([failed, service.stopServer(server.id)])

    expect(connectionFactoryMocks.createExternal).toHaveBeenCalledTimes(1)
  })

  it('aborts a waiting prompt when stopped while closing the modern connection', async () => {
    const service = new McpRuntimeService()
    const modern = mockConnection('modern')
    const legacy = { ...mockConnection('legacy'), getPrompt: vi.fn().mockResolvedValue({ messages: [] }) }
    const modernCloseStarted = createDeferred<void>()
    const modernCloseFinished = createDeferred<void>()
    modern.listTools.mockRejectedValue(original)
    modern.close.mockImplementation(() => {
      modernCloseStarted.resolve()
      return modernCloseFinished.promise
    })
    connectionFactoryMocks.createExternal.mockResolvedValueOnce(modern).mockResolvedValueOnce(legacy)

    const failedList = expect(service.listTools(server.id)).rejects.toBe(original)
    await modernCloseStarted.promise
    const failedPrompt = expect(service.getPrompt({ serverId: server.id, name: 'ready' })).rejects.toMatchObject({
      name: 'AbortError'
    })
    const stopped = service.stopServer(server.id)
    modernCloseFinished.resolve()
    await Promise.all([failedList, failedPrompt, stopped])

    expect(legacy.getPrompt).not.toHaveBeenCalled()
    expect(modern.close).toHaveBeenCalledTimes(1)
    expect(legacy.close).toHaveBeenCalledTimes(1)
  })

  it.each(['handshake', 'list', 'no tools capability'] as const)(
    'preserves the original error and connection after legacy failure: %s',
    async (failure) => {
      const service = new McpRuntimeService()
      const modern = mockConnection('modern')
      const legacy = mockConnection('legacy')
      modern.listTools.mockRejectedValue(original)
      connectionFactoryMocks.createExternal.mockResolvedValueOnce(modern)
      if (failure === 'handshake') {
        connectionFactoryMocks.createExternal.mockRejectedValueOnce(new Error('initialize rejected'))
      } else {
        if (failure === 'list') legacy.listTools.mockRejectedValue(new Error('legacy tools/list failed'))
        connectionFactoryMocks.createExternal.mockResolvedValueOnce({
          ...legacy,
          serverCapabilities: failure === 'no tools capability' ? {} : legacy.serverCapabilities
        })
      }
      const onChange = vi.fn()
      const subscription = service.onToolListChanged(onChange)
      await expect(service.listTools(server.id)).rejects.toBe(original)
      await expect(service.listTools(server.id)).rejects.toBe(original)
      expect(connectionFactoryMocks.createExternal).toHaveBeenCalledTimes(2)
      expect(modern.close).not.toHaveBeenCalled()
      expect(legacy.close).toHaveBeenCalledTimes(failure === 'handshake' ? 0 : 1)
      expect(legacy.listTools).toHaveBeenCalledTimes(failure === 'list' ? 1 : 0)
      const [{ events }] = connectionFactoryMocks.createExternal.mock.calls[0]
      events.toolsChanged(null, [tool])
      expect(onChange).toHaveBeenCalledWith({ serverId: server.id, tools: [tool] })
      subscription.dispose()
      await service.stopServer(server.id)
    }
  )

  it('coalesces legacy handshakes and publishes the candidate only after validating a legal empty catalog', async () => {
    const service = new McpRuntimeService()
    const modern = mockConnection('modern')
    const legacy = mockConnection('legacy')
    const started = createDeferred<void>()
    const verified = createDeferred<Tool[]>()
    modern.listTools.mockRejectedValue(original)
    legacy.listTools.mockImplementation(() => {
      started.resolve()
      return verified.promise
    })
    connectionFactoryMocks.createExternal.mockResolvedValueOnce(modern).mockResolvedValueOnce(legacy)
    const onChange = vi.fn()
    const subscription = service.onToolListChanged(onChange)
    const first = service.listTools(server.id)
    const concurrent = service.listTools(server.id)
    await started.promise
    const joined = service.listTools(server.id)
    expect(service.getConnectedServerInstructions(server.id)?.text).toBe(modern.instructions)
    expect(modern.close).not.toHaveBeenCalled()
    const [modernEvents, legacyEvents] = connectionFactoryMocks.createExternal.mock.calls.map(
      ([{ events }]) => events as McpConnectionEvents
    )
    modernEvents.toolsChanged(null, [tool])
    legacyEvents.toolsChanged(null, [])
    expect(onChange.mock.calls).toEqual([[{ serverId: server.id, tools: [tool] }]])
    verified.resolve([])
    await expect(Promise.all([first, concurrent, joined])).resolves.toEqual([[], [], []])
    expect(connectionFactoryMocks.createExternal.mock.calls.map(([options]) => options.versionMode)).toEqual([
      'auto',
      'legacy'
    ])
    expect(service.getConnectedServerInstructions(server.id)?.text).toBe(legacy.instructions)
    expect(modern.close).toHaveBeenCalledTimes(1)
    modernEvents.toolsChanged(null, [tool])
    legacyEvents.toolsChanged(null, [])
    expect(onChange.mock.calls).toEqual([
      [{ serverId: server.id, tools: [tool] }],
      [{ serverId: server.id, tools: [] }]
    ])
    subscription.dispose()
    connectionFactoryMocks.createExternal.mockResolvedValueOnce(mockConnection('modern'))
    await service.restartServer(server.id)
    expect(legacy.close).toHaveBeenCalledTimes(1)
    expect(connectionFactoryMocks.createExternal).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionMode: 'auto' })
    )
    await service.stopServer(server.id)
  })

  it.each(['stop', 'remove', 'configuration change', 'restart', 'runtime stop'] as const)(
    'discards a late legacy list after %s',
    async (operation) => {
      const service = new McpRuntimeService()
      await (service as any).onInit()
      const modern = mockConnection('modern')
      const legacy = mockConnection('legacy')
      const replacement = mockConnection('modern')
      const verified = createDeferred<Tool[]>()
      const started = createDeferred<void>()
      modern.listTools.mockRejectedValue(original)
      legacy.listTools.mockImplementation(() => {
        started.resolve()
        return verified.promise
      })
      connectionFactoryMocks.createExternal
        .mockResolvedValueOnce(modern)
        .mockResolvedValueOnce(legacy)
        .mockResolvedValueOnce(replacement)
      const failed = expect(service.listTools(server.id)).rejects.toBe(original)
      await started.promise

      let closing: Promise<void> | undefined
      if (operation === 'configuration change') {
        getByIdMock.mockReturnValue({ ...server, baseUrl: 'https://changed.example/mcp' })
        onServerChangedMock.mock.calls[0][0]({ serverId: server.id, kind: 'updated' })
      } else if (operation === 'stop') {
        closing = service.stopServer(server.id)
      } else if (operation === 'remove') {
        closing = service.removeServer(server.id)
      } else if (operation === 'runtime stop') {
        closing = (service as any).onStop()
      } else {
        closing = service.restartServer(server.id)
      }

      verified.resolve([tool])
      await Promise.all([failed, closing])
      await vi.waitFor(() => expect(modern.close).toHaveBeenCalledTimes(1))
      expect(legacy.close).toHaveBeenCalledTimes(1)
      if (operation === 'remove') {
        expect(deleteServerMock).toHaveBeenCalledWith(server.id)
        await expect(service.listTools(server.id)).rejects.toThrow(/removed/)
      } else if (operation === 'runtime stop') {
        await expect(service.listTools(server.id)).rejects.toThrow(/stopping/)
      } else {
        await expect(service.listTools(server.id)).resolves.toEqual([tool])
        expect(connectionFactoryMocks.createExternal).toHaveBeenLastCalledWith(
          expect.objectContaining({ versionMode: 'auto' })
        )
        await service.stopServer(server.id)
      }
    }
  )

  it('does not start another legacy fallback while stopping an in-flight fallback', async () => {
    const service = new McpRuntimeService()
    const modern = mockConnection('modern')
    const legacy = mockConnection('legacy')
    const started = createDeferred<void>()
    const verified = createDeferred<Tool[]>()
    const secondList = createDeferred<Tool[]>()
    modern.listTools.mockRejectedValueOnce(original).mockReturnValueOnce(secondList.promise)
    legacy.listTools.mockImplementation(() => {
      started.resolve()
      return verified.promise
    })
    connectionFactoryMocks.createExternal.mockResolvedValueOnce(modern).mockResolvedValueOnce(legacy)

    const first = service.listTools(server.id)
    const second = service.listTools(server.id)
    const failedFirst = expect(first).rejects.toBe(original)
    const failedSecond = expect(second).rejects.toBe(original)
    await started.promise

    const pending = (service as any).pendingConnections.get(service.getServerKey(server))
    // Deliver the second error after the pending fallback clears and before stop closes the old connection.
    void pending.catch(() => secondList.reject(original))
    const stopped = service.stopServer(server.id)
    verified.resolve([tool])
    await Promise.all([failedFirst, failedSecond, stopped])
    expect(connectionFactoryMocks.createExternal).toHaveBeenCalledTimes(2)

    const nextModern = mockConnection('modern')
    const nextLegacy = mockConnection('legacy')
    nextModern.listTools.mockRejectedValue(original)
    connectionFactoryMocks.createExternal.mockResolvedValueOnce(nextModern).mockResolvedValueOnce(nextLegacy)
    await expect(service.listTools(server.id)).resolves.toEqual([tool])
    expect(connectionFactoryMocks.createExternal.mock.calls.slice(2).map(([options]) => options.versionMode)).toEqual([
      'auto',
      'legacy'
    ])
    await service.stopServer(server.id)
  })

  it('forgets a failed fallback after a configuration change with no live connection', async () => {
    const service = new McpRuntimeService()
    await (service as any).onInit()
    const modern = mockConnection('modern')
    modern.listTools.mockRejectedValue(original)
    connectionFactoryMocks.createExternal
      .mockResolvedValueOnce(modern)
      .mockRejectedValueOnce(new Error('initialize rejected'))
    await expect(service.listTools(server.id)).rejects.toBe(original)
    modern.health.mockRejectedValue(original)
    await expect(service.listTools(server.id)).rejects.toBe(original)
    expect(modern.close).toHaveBeenCalledTimes(1)

    getByIdMock.mockReturnValue({ ...server, baseUrl: 'https://changed.example/mcp' })
    const [onChanged] = onServerChangedMock.mock.calls[0]
    onChanged({ serverId: server.id, kind: 'updated' })
    getByIdMock.mockReturnValue(server)
    onChanged({ serverId: server.id, kind: 'updated' })
    const nextModern = mockConnection('modern')
    nextModern.listTools.mockRejectedValue(original)
    connectionFactoryMocks.createExternal
      .mockResolvedValueOnce(nextModern)
      .mockResolvedValueOnce(mockConnection('legacy'))
    await expect(service.listTools(server.id)).resolves.toEqual([tool])
    expect(connectionFactoryMocks.createExternal.mock.calls.map(([options]) => options.versionMode)).toEqual([
      'auto',
      'legacy',
      'auto',
      'legacy'
    ])
    await service.stopServer(server.id)
  })
})

describe('McpRuntimeService connect retry gate', () => {
  const server = { id: 'server-1', name: 'docs', isActive: true, baseUrl: 'https://a.example/mcp' } as McpServer
  const rejected = new SseError(412, 'Non-200 status code (412)', {} as ErrorEvent)
  const connection = { era: 'modern', listTools: async () => [], close: async () => {} }

  beforeEach(() => {
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    mcpCatalogMock.refreshTools.mockReset().mockResolvedValue(undefined)
    getByIdMock.mockReturnValue(server)
    connectionFactoryMocks.createExternal.mockReset()
    connectionFactoryMocks.authorizeExternalScope.mockReset()
  })

  it('does not reconnect after a non-retryable failure until restart or a config change', async () => {
    const service = new McpRuntimeService()
    const create = vi.spyOn(service as any, 'createConnection').mockRejectedValueOnce(rejected)

    await expect(service.listTools(server.id)).rejects.toBe(rejected)
    await expect(service.getServerVersion(server.id, { mode: 'connect' })).resolves.toBeNull()
    await expect(service.listTools(server.id)).rejects.toBe(rejected)
    expect(create).toHaveBeenCalledTimes(1)

    create.mockResolvedValue(connection)
    getByIdMock.mockReturnValue({ ...server, baseUrl: 'https://b.example/mcp' })
    await expect(service.listTools(server.id)).resolves.toEqual([])

    getByIdMock.mockReturnValue(server)
    await expect(service.listTools(server.id)).rejects.toBe(rejected)
    await service.restartServer(server.id)
    expect(create).toHaveBeenCalledTimes(3)
  })

  it('announces only calls and detached tasks that ended without an error', async () => {
    const service = new McpRuntimeService()
    const succeeded = vi.fn()
    service.onToolSucceeded(succeeded)
    const ok = { content: [{ type: 'text' as const, text: 'ok' }] }
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ ...ok, isError: true })
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValue(ok)
    const validateToolResultOutput = vi.fn().mockRejectedValueOnce(new Error('output does not match'))
    connectionFactoryMocks.createExternal.mockResolvedValue({
      ...connection,
      callTool,
      validateToolResultOutput,
      health: async () => {}
    })
    const call = () => service.callTool({ serverId: server.id, name: 'search', args: {} })
    const finishTask = (isError: boolean) =>
      service.validateAndClampTaskToolResult(server.id, 'search', { ...ok, isError })

    await expect(call()).resolves.toMatchObject({ isError: true })
    await expect(call()).rejects.toThrow('connection lost')
    await finishTask(true)
    await expect(finishTask(false)).rejects.toThrow('output does not match')
    expect(succeeded).not.toHaveBeenCalled()

    await call()
    expect(succeeded.mock.calls).toEqual([[server]])
    await finishTask(false)
    expect(succeeded.mock.calls).toEqual([[server], [server]])
  })

  it('shows browser authorization on explicit authorizeServer and marks authRequired after cancel', async () => {
    const service = new McpRuntimeService()
    connectionFactoryMocks.createExternal.mockImplementation(
      ({ onAuthorizationStarted, signal }: { onAuthorizationStarted: () => void; signal: AbortSignal }) => {
        onAuthorizationStarted()
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
      }
    )

    const pending = service.authorizeServer(server.id, 'window-1')
    const status = () => MockMainCacheServiceUtils.getSharedCacheValue(`mcp.status.${server.id}`)
    await vi.waitFor(() => expect(status()).toMatchObject({ state: 'connecting', authorizing: true }))

    service.cancelAuthorization(server.id)
    await expect(pending).rejects.toBeInstanceOf(UnauthorizedError)
    expect(status()).toMatchObject({ state: 'error', authRequired: true })
    expect(status()).not.toHaveProperty('authorizing')
    await expect(service.listTools(server.id)).rejects.toBeInstanceOf(UnauthorizedError)
    expect(connectionFactoryMocks.createExternal).toHaveBeenCalledTimes(1)
  })

  it('never starts interactive OAuth from passive paths and only authorizes on explicit authorizeServer', async () => {
    const service = new McpRuntimeService()
    const connection = { era: 'modern', serverVersion: '1.0.0', close: async () => {} }
    connectionFactoryMocks.createExternal.mockImplementation(
      async ({ allowInteractiveAuthorization }: { allowInteractiveAuthorization: boolean }) => {
        if (!allowInteractiveAuthorization) throw new UnauthorizedError('sign-in required')
        return connection
      }
    )

    await expect(service.listTools(server.id)).rejects.toBeInstanceOf(UnauthorizedError)
    await expect(service.listTools(server.id)).rejects.toBeInstanceOf(UnauthorizedError)
    await expect(service.getServerVersion(server.id, { mode: 'connect' })).resolves.toBeNull()
    await expect(service.restartServer(server.id)).rejects.toBeInstanceOf(UnauthorizedError)
    // `restartServer` clears connectFailures and tries once more, still non-interactively.
    expect(connectionFactoryMocks.createExternal).toHaveBeenCalledTimes(2)
    expect(connectionFactoryMocks.createExternal).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ allowInteractiveAuthorization: false })
    )
    expect(connectionFactoryMocks.createExternal).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ allowInteractiveAuthorization: false })
    )

    const status = () => MockMainCacheServiceUtils.getSharedCacheValue(`mcp.status.${server.id}`)
    expect(status()).toMatchObject({ state: 'error', authRequired: true })

    await expect(service.authorizeServer(server.id, 'window-1')).resolves.toBeUndefined()
    expect(connectionFactoryMocks.createExternal).toHaveBeenCalledTimes(3)
    expect(connectionFactoryMocks.createExternal).toHaveBeenLastCalledWith(
      expect.objectContaining({
        allowInteractiveAuthorization: true,
        authorizationWindowId: 'window-1'
      })
    )
    expect(status()).toMatchObject({ state: 'connected' })
    expect(status()).not.toHaveProperty('authRequired')
    expect(mcpCatalogMock.refreshTools).toHaveBeenCalledWith(server.id)
  })

  it('restarts a server that needs sign-in without opening the browser unless the caller can sign in', async () => {
    const service = new McpRuntimeService()
    const connection = { era: 'modern', close: async () => {} }
    connectionFactoryMocks.createExternal.mockImplementation(
      async ({ allowInteractiveAuthorization }: { allowInteractiveAuthorization: boolean }) => {
        if (!allowInteractiveAuthorization) throw new UnauthorizedError('sign-in required')
        return connection
      }
    )

    await expect(service.restartServer(server.id, null)).rejects.toBeInstanceOf(UnauthorizedError)
    await expect(service.restartServer(server.id)).rejects.toBeInstanceOf(UnauthorizedError)
    await expect(service.restartServer(server.id, { allowInteractiveAuthorization: true })).resolves.toBeUndefined()
    expect(
      connectionFactoryMocks.createExternal.mock.calls.map(([options]) => options.allowInteractiveAuthorization)
    ).toEqual([false, false, true])
  })

  it('preserves requiredScope on 403 insufficient_scope tool errors and runs explicit step-up OAuth on authorizeServer', async () => {
    const service = new McpRuntimeService()
    const resourceMetadataUrl = new URL('https://example.com/.well-known/oauth-protected-resource')
    const scopeError = new InsufficientScopeError({
      requiredScope: 'write:repo',
      resourceMetadataUrl
    })
    const initialConnection = {
      era: 'modern' as const,
      serverVersion: '1.0.0',
      callTool: vi.fn().mockRejectedValueOnce(scopeError),
      listTools: vi.fn().mockResolvedValue([]),
      health: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined)
    }
    const upgradedConnection = {
      era: 'modern' as const,
      serverVersion: '1.0.0',
      callTool: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] }),
      health: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined)
    }

    connectionFactoryMocks.createExternal.mockResolvedValueOnce(initialConnection).mockResolvedValue(upgradedConnection)
    connectionFactoryMocks.authorizeExternalScope.mockImplementation(
      async ({ onAuthorizationStarted }: { onAuthorizationStarted?: () => void }) => {
        onAuthorizationStarted?.()
      }
    )

    await expect(service.callTool({ serverId: server.id, name: 'write_file', args: {} })).rejects.toBe(scopeError)

    const status = () => MockMainCacheServiceUtils.getSharedCacheValue(`mcp.status.${server.id}`)
    expect(status()).toMatchObject({ state: 'error', authRequired: true })
    expect(connectionFactoryMocks.authorizeExternalScope).not.toHaveBeenCalled()

    // Subsequent healthy probes or catalog status updates must keep the pending scope challenge visible.
    await expect(service.listTools(server.id)).resolves.toEqual([])
    service.setServerStatus(server.id, 'connected')
    expect(status()).toMatchObject({ state: 'error', authRequired: true })

    await expect(service.authorizeServer(server.id, 'window-1')).resolves.toBeUndefined()
    expect(connectionFactoryMocks.authorizeExternalScope).toHaveBeenCalledTimes(1)
    expect(connectionFactoryMocks.authorizeExternalScope).toHaveBeenCalledWith(
      expect.objectContaining({
        server: expect.objectContaining({ id: server.id, baseUrl: server.baseUrl }),
        authorizationWindowId: 'window-1',
        requiredScope: 'write:repo',
        resourceMetadataUrl
      })
    )
    expect(initialConnection.close).toHaveBeenCalledTimes(1)
    expect(status()).toMatchObject({ state: 'connected' })
    expect(status()).not.toHaveProperty('authRequired')
    expect(mcpCatalogMock.refreshTools).toHaveBeenCalledWith(server.id)

    await expect(service.callTool({ serverId: server.id, name: 'write_file', args: {} })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'ok' }]
    })

    // Step-up challenge is cleared after success so a subsequent authorizeServer reconnects normally.
    await expect(service.authorizeServer(server.id, 'window-1')).resolves.toBeUndefined()
    expect(connectionFactoryMocks.authorizeExternalScope).toHaveBeenCalledTimes(1)
  })

  it('cancels pending explicit scope authorization on stopServer and does not reconnect a disabled server', async () => {
    const service = new McpRuntimeService()
    const scopeError = new InsufficientScopeError({ requiredScope: 'write:repo' })
    const initialConnection = {
      era: 'modern' as const,
      serverVersion: '1.0.0',
      callTool: vi.fn().mockRejectedValueOnce(scopeError),
      health: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined)
    }
    connectionFactoryMocks.createExternal.mockResolvedValueOnce(initialConnection)

    await expect(service.callTool({ serverId: server.id, name: 'write_file', args: {} })).rejects.toBe(scopeError)
    connectionFactoryMocks.createExternal.mockClear()

    // Case 1: authorization aborts cleanly when stopServer cancels it.
    let capturedSignal: AbortSignal | undefined
    connectionFactoryMocks.authorizeExternalScope.mockImplementationOnce(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          capturedSignal = signal
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        })
    )
    const authPromise = service.authorizeServer(server.id, 'window-1')
    await vi.waitFor(() => expect(capturedSignal).toBeDefined())
    await service.stopServer(server.id)
    await expect(authPromise).resolves.toBeUndefined()
    expect(capturedSignal?.aborted).toBe(true)
    expect(connectionFactoryMocks.createExternal).not.toHaveBeenCalled()
    expect(MockMainCacheServiceUtils.getSharedCacheValue(`mcp.status.${server.id}`)).toMatchObject({
      state: 'disabled'
    })

    // Case 2: deferred authorization that ignores abort and resolves after disable still does not reconnect.
    const activeConnection = {
      era: 'modern' as const,
      serverVersion: '1.0.0',
      callTool: vi.fn().mockRejectedValueOnce(scopeError),
      health: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined)
    }
    getByIdMock.mockReturnValue(server)
    connectionFactoryMocks.createExternal.mockResolvedValueOnce(activeConnection)
    await expect(service.callTool({ serverId: server.id, name: 'write_file', args: {} })).rejects.toBe(scopeError)
    connectionFactoryMocks.createExternal.mockClear()
    mcpCatalogMock.refreshTools.mockClear()

    const deferredScope = createDeferred<void>()
    connectionFactoryMocks.authorizeExternalScope.mockReturnValueOnce(deferredScope.promise)
    const deferredAuth = service.authorizeServer(server.id, 'window-1')
    await vi.waitFor(() => expect(connectionFactoryMocks.authorizeExternalScope).toHaveBeenCalledTimes(2))

    getByIdMock.mockReturnValue({ ...server, isActive: false })
    const stopPromise = service.stopServer(server.id)
    deferredScope.resolve(undefined)
    await Promise.all([deferredAuth, stopPromise])

    expect(connectionFactoryMocks.createExternal).not.toHaveBeenCalled()
    expect(mcpCatalogMock.refreshTools).not.toHaveBeenCalled()
    expect(MockMainCacheServiceUtils.getSharedCacheValue(`mcp.status.${server.id}`)).toMatchObject({
      state: 'disabled'
    })
  })

  it('captures connection-time InsufficientScopeError during restartServer and recovers via authorizeServer', async () => {
    const service = new McpRuntimeService()
    const resourceMetadataUrl = new URL('https://example.com/.well-known/oauth-protected-resource')
    const scopeError = new InsufficientScopeError({
      requiredScope: 'mcp:tools',
      resourceMetadataUrl
    })
    const recoveredConnection = {
      era: 'modern' as const,
      serverVersion: '1.0.0',
      listTools: vi.fn().mockResolvedValue([]),
      health: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined)
    }
    connectionFactoryMocks.createExternal.mockRejectedValueOnce(scopeError).mockResolvedValueOnce(recoveredConnection)
    connectionFactoryMocks.authorizeExternalScope.mockResolvedValueOnce(undefined)

    await expect(service.restartServer(server.id)).rejects.toBe(scopeError)
    const status = () => MockMainCacheServiceUtils.getSharedCacheValue(`mcp.status.${server.id}`)
    expect(status()).toMatchObject({ state: 'error', authRequired: true })

    await expect(service.authorizeServer(server.id, 'window-1')).resolves.toBeUndefined()
    expect(connectionFactoryMocks.authorizeExternalScope).toHaveBeenCalledWith(
      expect.objectContaining({
        requiredScope: 'mcp:tools',
        resourceMetadataUrl
      })
    )
    expect(connectionFactoryMocks.createExternal).toHaveBeenCalledTimes(2)
    expect(mcpCatalogMock.refreshTools).toHaveBeenCalledWith(server.id)
    expect(status()).toMatchObject({ state: 'connected' })
  })

  it('skips DB lookup and fingerprint hashing on connected status updates when no scope challenge exists for that server', () => {
    const service = new McpRuntimeService()
    getByIdMock.mockClear()

    service.setServerStatus(server.id, 'connected')
    expect(getByIdMock).not.toHaveBeenCalled()

    const otherServer = { ...server, id: 'server-2', baseUrl: 'https://other.example/mcp' } as McpServer
    ;(service as any).pendingScopeChallenges.set(service.getServerKey(otherServer), {
      requiredScope: 'read:all',
      error: new InsufficientScopeError({ requiredScope: 'read:all' })
    })
    service.setServerStatus(server.id, 'connected')
    expect(getByIdMock).not.toHaveBeenCalled()
  })

  it('does not publish authRequired or record OAuth step-up challenges for servers with static Authorization headers', async () => {
    const service = new McpRuntimeService()
    const staticServer = {
      ...server,
      headers: { authorization: 'Bearer static-token' }
    } as McpServer
    getByIdMock.mockReturnValue(staticServer)

    const scopeError = new InsufficientScopeError({ requiredScope: 'write:repo' })
    const staticConnection = {
      era: 'modern' as const,
      serverVersion: '1.0.0',
      callTool: vi.fn().mockRejectedValueOnce(scopeError),
      listTools: vi.fn().mockRejectedValueOnce(new UnauthorizedError('invalid static token')),
      health: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined)
    }
    connectionFactoryMocks.createExternal.mockResolvedValue(staticConnection)

    await expect(service.callTool({ serverId: staticServer.id, name: 'write_file', args: {} })).rejects.toBe(scopeError)
    const status = () => MockMainCacheServiceUtils.getSharedCacheValue(`mcp.status.${staticServer.id}`)
    expect(status()).toMatchObject({ state: 'error' })
    expect(status()).not.toHaveProperty('authRequired')
    expect((service as any).pendingScopeChallenges.size).toBe(0)

    await expect(service.listTools(staticServer.id)).rejects.toBeInstanceOf(UnauthorizedError)
    expect(status()).toMatchObject({ state: 'error' })
    expect(status()).not.toHaveProperty('authRequired')
    expect((service as any).pendingScopeChallenges.size).toBe(0)
  })

  it('reads a version passively without connecting or starting sign-in', async () => {
    const service = new McpRuntimeService()
    const create = vi.spyOn(service as any, 'createConnection').mockResolvedValue({
      era: 'modern',
      serverVersion: '2.0.0',
      listTools: async () => [],
      close: async () => {}
    })

    await expect(service.getServerVersion(server.id, { mode: 'connected-only' })).resolves.toBeNull()
    expect(create).not.toHaveBeenCalled()

    await service.listTools(server.id)
    await expect(service.getServerVersion(server.id, { mode: 'connected-only' })).resolves.toBe('2.0.0')
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('retries a transient failure only after its backoff and stops after the attempt budget', async () => {
    const service = new McpRuntimeService()
    const create = vi.spyOn(service as any, 'createConnection').mockRejectedValue(new Error('ECONNRESET'))
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    for (let attempt = 1; attempt <= 5; attempt++) {
      await expect(service.listTools(server.id)).rejects.toThrow('ECONNRESET')
      await expect(service.listTools(server.id)).rejects.toThrow('ECONNRESET')
      expect(create).toHaveBeenCalledTimes(attempt)
      now += 10_000 * 2 ** (attempt - 1)
    }
    now += 24 * 60 * 60 * 1000
    await expect(service.listTools(server.id)).rejects.toThrow('ECONNRESET')
    expect(create).toHaveBeenCalledTimes(5)
    vi.mocked(Date.now).mockRestore()
  })

  it('bounds successful handshakes followed by failed health checks and allows manual recovery', async () => {
    const service = new McpRuntimeService()
    const failure = new SdkError(SdkErrorCode.RequestTimeout, 'health timeout')
    const connection = {
      era: 'legacy',
      health: vi.fn().mockRejectedValue(failure),
      listTools: async () => [],
      close: vi.fn()
    }
    const create = vi.spyOn(service as any, 'createConnection').mockResolvedValue(connection)
    let now = 1_000_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      for (let attempt = 1; attempt <= 5; attempt++) {
        await expect(service.listTools(server.id)).resolves.toEqual([])
        await expect(service.listTools(server.id)).rejects.toBe(failure)
        await expect(service.listTools(server.id)).rejects.toBe(failure)
        expect(create).toHaveBeenCalledTimes(attempt)
        now += 10_000 * 2 ** (attempt - 1)
      }
      now += 24 * 60 * 60 * 1000
      await expect(service.listTools(server.id)).rejects.toBe(failure)
      expect(create).toHaveBeenCalledTimes(5)
      expect(connection.close).toHaveBeenCalledTimes(5)
      expect(MockMainCacheServiceUtils.getSharedCacheValue(`mcp.status.${server.id}`)).toMatchObject({ state: 'error' })
      connection.health.mockResolvedValue(undefined)
      await service.restartServer(server.id)
      await expect(service.listTools(server.id)).resolves.toEqual([])
      expect(create).toHaveBeenCalledTimes(6)
      expect(MockMainCacheServiceUtils.getSharedCacheValue(`mcp.status.${server.id}`)).toMatchObject({
        state: 'connected'
      })
    } finally {
      clock.mockRestore()
    }
  })

  it('resets the retry budget after confirmed health, not merely a successful handshake', async () => {
    const service = new McpRuntimeService()
    const failure = new SdkError(SdkErrorCode.RequestTimeout, 'health timeout')
    const connection = {
      era: 'legacy',
      health: vi.fn().mockRejectedValue(failure),
      listTools: async () => [],
      close: vi.fn()
    }
    const create = vi.spyOn(service as any, 'createConnection').mockResolvedValue(connection)
    let now = 1_000_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      await service.listTools(server.id)
      await expect(service.listTools(server.id)).rejects.toBe(failure)
      now += 10_000
      await service.listTools(server.id)
      connection.health.mockResolvedValueOnce(undefined)
      await service.listTools(server.id)
      await expect(service.listTools(server.id)).rejects.toBe(failure)
      now += 10_000
      await expect(service.listTools(server.id)).resolves.toEqual([])
      expect(create).toHaveBeenCalledTimes(3)
    } finally {
      clock.mockRestore()
    }
  })

  it.each(['stop', 'restart'].flatMap((operation) => [false, true].map((failed) => ({ operation, failed }))))(
    'ignores a late health result after $operation (failed: $failed)',
    async ({ operation, failed }) => {
      const service = new McpRuntimeService()
      const health = createDeferred<void>()
      const existing = { health: () => health.promise, close: vi.fn() }
      ;(service as any).connections.set(service.getServerKey(server), existing)
      const replacement = { era: 'legacy', health: async () => {}, listTools: async () => [], close: vi.fn() }
      const create = vi.spyOn(service as any, 'createConnection').mockResolvedValue(replacement)
      const waiting = service.listTools(server.id)
      const cancelled = expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
      if (operation === 'restart') await service.restartServer(server.id)
      else await service.stopServer(server.id)
      if (failed) health.reject(new SdkError(SdkErrorCode.RequestTimeout, 'late timeout'))
      else health.resolve()
      await cancelled
      expect(create).toHaveBeenCalledTimes(operation === 'restart' ? 1 : 0)
      expect((service as any).connectFailures.size).toBe(0)
      expect((service as any).connections.get(service.getServerKey(server))).toBe(
        operation === 'restart' ? replacement : undefined
      )
    }
  )

  it('separates connection types with otherwise unchanged configuration', () => {
    const service = new McpRuntimeService()
    const server: McpServer = { id: 'server-1', name: 'Server', isActive: true }
    expect(service.getServerKey({ ...server, type: 'stdio' })).not.toBe(
      service.getServerKey({ ...server, type: 'streamableHttp' })
    )
  })

  it('invalidates server key and closes active stdio connection when cwd changes', async () => {
    const service = new McpRuntimeService()
    await (service as any).onInit()

    const initialServer: McpServer = {
      id: 'server-cwd-1',
      name: 'Plugin Stdio',
      type: 'stdio',
      command: 'node',
      args: ['-e', '0'],
      cwd: '/tmp/plugin-data/v1',
      isActive: true
    }
    const updatedServer: McpServer = {
      ...initialServer,
      cwd: '/tmp/plugin-data/v2'
    }

    expect(service.getServerKey(updatedServer)).not.toBe(service.getServerKey(initialServer))

    const existing = { close: vi.fn().mockResolvedValue(undefined) }
    ;(service as any).connections.set(service.getServerKey(initialServer), existing)

    try {
      getByIdMock.mockReturnValue(updatedServer)
      const [onChanged] = onServerChangedMock.mock.calls.at(-1)!
      onChanged({ serverId: initialServer.id, kind: 'updated' })

      await vi.waitFor(() => {
        expect(existing.close).toHaveBeenCalledTimes(1)
      })
      expect((service as any).connections.size).toBe(0)
    } finally {
      await service.stopServer(initialServer.id)
    }
  })

  it('uses a distinct secret-free key when the API key changes', () => {
    const service = new McpRuntimeService()
    const serverWith = (apiKey: string): McpServer => ({
      id: 'qveris-server',
      name: BuiltinMcpServerNames.qveris,
      env: { QVERIS_API_KEY: apiKey },
      isActive: true
    })

    const first = service.getServerKey(serverWith('first-key'))
    const second = service.getServerKey(serverWith('second-key'))

    expect(first).not.toContain('first-key')
    expect(second).not.toContain('second-key')
    expect(first).not.toBe(second)
  })
})

describe('McpRuntimeService.closeConnectionsForServer', () => {
  beforeEach(() => {
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
  })

  it('closes a connection that is already connected for the server', async () => {
    const service = new McpRuntimeService()
    const close = vi.fn().mockResolvedValue(undefined)
    const key = serverKeyFor('server-1')
    ;(service as any).connections.set(key, { close })

    await (service as any).closeConnectionsForServer('server-1')

    expect(close).toHaveBeenCalledTimes(1)
    expect((service as any).connections.size).toBe(0)
  })

  it('awaits an in-flight connect and closes the connection it resolves into the table', async () => {
    const service = new McpRuntimeService()
    const close = vi.fn().mockResolvedValue(undefined)
    const key = serverKeyFor('server-1')
    const connection = { close }

    // Mirror the real connect path: the pending promise, once awaited, lands the
    // connection in `this.connections` so the subsequent close loop can find and close it.
    const deferred = createDeferred<{ close: typeof close }>()
    const pending = deferred.promise.then((c) => {
      ;(service as any).connections.set(key, c)
      return c
    })
    ;(service as any).pendingConnections.set(key, pending)

    const closePromise = (service as any).closeConnectionsForServer('server-1')

    // The close must not have happened yet — it is still awaiting the in-flight connect.
    expect(close).not.toHaveBeenCalled()

    deferred.resolve(connection)
    await closePromise

    expect(close).toHaveBeenCalledTimes(1)
    expect((service as any).connections.size).toBe(0)
  })

  it('does not throw when an in-flight connect rejects', async () => {
    const service = new McpRuntimeService()
    const key = serverKeyFor('server-1')
    const pending = Promise.reject(new Error('connect failed'))
    ;(service as any).pendingConnections.set(key, pending)

    await expect((service as any).closeConnectionsForServer('server-1')).resolves.toBeUndefined()
    expect((service as any).connections.size).toBe(0)
  })

  it('only closes connections whose key matches the target server id', async () => {
    const service = new McpRuntimeService()
    const closeA = vi.fn().mockResolvedValue(undefined)
    const closeB = vi.fn().mockResolvedValue(undefined)
    ;(service as any).connections.set(serverKeyFor('server-1'), { close: closeA })
    ;(service as any).connections.set(serverKeyFor('server-2'), { close: closeB })

    await (service as any).closeConnectionsForServer('server-1')

    expect(closeA).toHaveBeenCalledTimes(1)
    expect(closeB).not.toHaveBeenCalled()
    expect((service as any).connections.has(serverKeyFor('server-2'))).toBe(true)
  })
})

describe('MCP IPC payload validation (mcp-services-5)', () => {
  it('rejects a malformed callTool payload (missing serverId/name)', () => {
    expect(McpCallToolPayloadSchema.safeParse({}).success).toBe(false)
    expect(McpCallToolPayloadSchema.safeParse({ serverId: 's1', name: '' }).success).toBe(false)
  })

  it('accepts a well-formed callTool payload (args passthrough)', () => {
    const parsed = McpCallToolPayloadSchema.safeParse({ serverId: 's1', name: 'tool', args: { q: 1 }, callId: 'c1' })
    expect(parsed.success).toBe(true)
  })

  it('rejects a getResource payload missing uri', () => {
    expect(McpGetResourcePayloadSchema.safeParse({ serverId: 's1' }).success).toBe(false)
    expect(McpGetResourcePayloadSchema.safeParse({ serverId: 's1', uri: 'res://x' }).success).toBe(true)
  })
})

describe('McpRuntimeService.getServerLogs (mcp-env)', () => {
  beforeEach(() => {
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    getByIdMock.mockReset()
    interactionMocks.broadcastToType.mockClear()
    connectionFactoryMocks.createExternal.mockReset()
    connectionFactoryMocks.authorizeExternalScope.mockReset()
  })

  it('redacts server notification credentials before buffering and broadcasting the log', async () => {
    const service = new McpRuntimeService()
    const server = { id: 'server-1', name: 'srv' } as McpServer
    getByIdMock.mockReturnValue(server)
    const data = {
      message: 'connected',
      authorization: 'Bearer bearer-secret',
      nested: { client_secret: 'client-secret', refresh_token: 'refresh-secret', requestState: 'state-secret' },
      details: 'Authorization: Bearer inline-secret'
    }
    ;(service as any).connectionEvents(server).log('info', 'server', data)

    const logs = await service.getServerLogs(server.id)
    expect(logs).toHaveLength(1)
    expect(logs[0].message).toContain('connected')
    expect(logs[0].data).toMatchObject({ message: 'connected', authorization: '<redacted>' })
    expect(interactionMocks.broadcastToType.mock.calls).toHaveLength(1)
    const exposed = JSON.stringify({ logs, broadcasts: interactionMocks.broadcastToType.mock.calls })
    for (const secret of ['bearer-secret', 'client-secret', 'refresh-secret', 'state-secret', 'inline-secret']) {
      expect(exposed).not.toContain(secret)
    }
    expect(data.authorization).toBe('Bearer bearer-secret')
  })

  it('redacts stdio credentials before buffering and broadcasting stderr', async () => {
    const service = new McpRuntimeService()
    const server = {
      id: 'server-1',
      name: 'stdio-server',
      type: 'stdio',
      command: 'node',
      installSource: 'manual'
    } as McpServer
    getByIdMock.mockReturnValue(server)
    connectionFactoryMocks.createExternal.mockImplementation(
      async ({ log }: { log: { stdio(message: string): void } }) => {
        log.stdio('request failed: Authorization: Bearer stderr-secret')
        return { close: vi.fn() }
      }
    )

    await (service as any).createConnection(server)

    const logs = await service.getServerLogs(server.id)
    expect(logs).toMatchObject([
      { level: 'stderr', message: 'request failed: Authorization: "<redacted>"', source: 'stdio' }
    ])
    expect(JSON.stringify({ logs, broadcasts: interactionMocks.broadcastToType.mock.calls })).not.toContain(
      'stderr-secret'
    )
  })

  // Regression: connect used to mutate `server.env` in place before emitServerLog recomputed
  // the server key, so connect-time logs landed under a post-mutation key that getServerLogs
  // (which reads a fresh, un-mutated server → pre-mutation key) never queried. emitServerLog
  // and getServerLogs must agree on the key for the same logical server.
  it('returns connect-time logs appended under the server key', async () => {
    const service = new McpRuntimeService()
    const server = { id: 'server-1', name: 'srv', env: { REGISTRY: 'x' } } as unknown as McpServer
    getByIdMock.mockReturnValue(server)

    const entry = { timestamp: 1, level: 'info' as const, message: 'Server connected', source: 'client' }
    ;(service as any).emitServerLog(server, entry)

    const logs = await service.getServerLogs('server-1')
    expect(logs).toContainEqual(entry)
  })

  // The env-shifting key was the root cause: a registry/DXT merge into env changes the key.
  // The service must NOT mutate server.env during a connect-style merge, so the key the buffer
  // was written under stays the one getServerLogs resolves.
  it('keeps the server key stable when registry env would be merged (no in-place mutation)', () => {
    const service = new McpRuntimeService()
    const server = { id: 'server-1', name: 'srv', command: 'npx', registryUrl: 'https://r' } as unknown as McpServer

    const keyBefore = service.getServerKey(server)
    // Simulate the merge the old code performed; the fix builds a local env instead, leaving server.env intact.
    const merged = { ...server.env, NPM_CONFIG_REGISTRY: server.registryUrl }
    expect(service.getServerKey(server)).toBe(keyBefore)
    // A mutation WOULD have changed the key — this documents why the bug surfaced.
    expect(service.getServerKey({ ...server, env: merged } as McpServer)).not.toBe(keyBefore)
  })
})

describe('redactSensitive (mcp-services-3)', () => {
  it('redacts sensitive keys', () => {
    const out = redactSensitive({
      authorization: 'Bearer x',
      apiKey: 'k',
      requestState: 'opaque-state',
      keep: 'ok'
    }) as Record<string, unknown>
    expect(out.authorization).toBe('<redacted>')
    expect(out.apiKey).toBe('<redacted>')
    expect(out.requestState).toBe('<redacted>')
    expect(out.keep).toBe('ok')
  })

  it('preserves surrogate pairs when truncating long values', () => {
    const truncated = redactSensitive(`${'a'.repeat(299)}😀b`) as string

    expect(truncated.isWellFormed()).toBe(true)
    expect(truncated).toBe(`${'a'.repeat(299)}…<3 more>`)
  })

  it('does not stack-overflow on a circular enumerable graph', () => {
    const a: Record<string, unknown> = { name: 'a' }
    const b: Record<string, unknown> = { name: 'b', a }
    a.b = b // a -> b -> a cycle
    expect(() => redactSensitive(a)).not.toThrow()
    expect(redactSensitive(a)).toMatchObject({ name: 'a', b: { name: 'b', a: '[Circular]' } })
  })
})

describe('McpRuntimeService.restartServer (issue #16242)', () => {
  beforeEach(() => {
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    getByIdMock.mockReset()
    onServerChangedMock.mockReset().mockReturnValue({ dispose: vi.fn() })
    mcpCatalogMock.clearSharedToolsCache.mockReset()
    mcpCatalogMock.refreshTools.mockReset().mockResolvedValue(undefined)
    getByIdMock.mockReturnValue({ id: 'server-1', name: 'docs', isActive: true })
  })

  // listTools is cache-only, so a failed restart must clear the shared tools cache —
  // otherwise the old config's tools would stay visible to agents/chat forever.
  it('clears the shared tools cache and does not refresh when restart fails', async () => {
    const service = new McpRuntimeService()
    const onCatalogChanged = vi.fn()
    const sub = service.onCatalogChanged(onCatalogChanged)
    vi.spyOn(service as any, 'getOrCreateConnection').mockRejectedValue(new Error('bad config'))

    await expect(service.restartServer('server-1')).rejects.toThrow('bad config')
    sub.dispose()

    expect(mcpCatalogMock.clearSharedToolsCache).toHaveBeenCalledWith('server-1')
    expect(mcpCatalogMock.refreshTools).not.toHaveBeenCalled()
    expect(onCatalogChanged).not.toHaveBeenCalled()
  })

  it('hides old tools during a slow shutdown and does not reconnect after a stop that supersedes it', async () => {
    const service = new McpRuntimeService()
    const onCatalogChanged = vi.fn()
    const sub = service.onCatalogChanged(onCatalogChanged)
    const exited = createDeferred<void>()
    ;(service as any).connections.set(service.getServerKey(getByIdMock('server-1')), { close: () => exited.promise })
    const connect = vi.spyOn(service as any, 'getOrCreateConnection').mockResolvedValue({})

    const restarting = service.restartServer('server-1', null)
    expect(mcpCatalogMock.clearSharedToolsCache).toHaveBeenCalledWith('server-1')

    getByIdMock.mockReturnValue({ id: 'server-1', name: 'docs', isActive: false })
    const stopping = service.stopServer('server-1')
    exited.resolve()
    await Promise.all([restarting, stopping])
    sub.dispose()

    expect(connect).not.toHaveBeenCalled()
    expect(mcpCatalogMock.refreshTools).not.toHaveBeenCalled()
    expect(onCatalogChanged).not.toHaveBeenCalled()
    expect(MockMainCacheServiceUtils.getSharedCacheValue('mcp.status.server-1')).toMatchObject({ state: 'disabled' })
  })

  it('notifies prompt and resource catalog observers after restartServer reconnects', async () => {
    const service = new McpRuntimeService()
    const onCatalogChanged = vi.fn()
    const sub = service.onCatalogChanged(onCatalogChanged)
    vi.spyOn(service as any, 'getOrCreateConnection').mockResolvedValue({})

    await service.restartServer('server-1', null)
    sub.dispose()

    expect(mcpCatalogMock.refreshTools).toHaveBeenCalledWith('server-1')
    expect(onCatalogChanged).toHaveBeenCalledWith({ serverId: 'server-1', kind: 'prompts' })
    expect(onCatalogChanged).toHaveBeenCalledWith({ serverId: 'server-1', kind: 'resources' })
  })

  it('advances lastCheckedAt monotonically across rapid status transitions', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    try {
      const service = new McpRuntimeService()
      service.setServerStatus('server-1', 'connected')
      const first = MockMainCacheServiceUtils.getSharedCacheValue('mcp.status.server-1') as { lastCheckedAt: number }

      service.setServerStatus('server-1', 'connecting')
      service.setServerStatus('server-1', 'connected')
      const second = MockMainCacheServiceUtils.getSharedCacheValue('mcp.status.server-1') as { lastCheckedAt: number }

      expect(second.lastCheckedAt).toBeGreaterThan(first.lastCheckedAt)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('ignores stop cancellation while restart is connecting without overwriting disabled status', async () => {
    const service = new McpRuntimeService()
    const connecting = createDeferred<void>()
    vi.spyOn(service as any, 'createConnection').mockImplementation((_server, _context, signal) => {
      connecting.resolve()
      return new Promise((_resolve, reject) => {
        const abortSignal = signal as AbortSignal
        abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true })
      })
    })

    const restarting = service.restartServer('server-1', null)
    await connecting.promise

    getByIdMock.mockReturnValue({ id: 'server-1', name: 'docs', isActive: false })
    const stopping = service.stopServer('server-1')

    await expect(restarting).resolves.toBeUndefined()
    await stopping
    expect(mcpCatalogMock.refreshTools).not.toHaveBeenCalled()
    expect(MockMainCacheServiceUtils.getSharedCacheValue('mcp.status.server-1')).toMatchObject({ state: 'disabled' })
    expect((await service.getServerLogs('server-1')).some((entry) => entry.level === 'error')).toBe(false)
  })

  it('ignores refresh failure when a newer restart supersedes tool refresh while server remains active', async () => {
    const service = new McpRuntimeService()
    vi.spyOn(service as any, 'createConnection').mockResolvedValue({
      era: 'modern',
      close: vi.fn().mockResolvedValue(undefined)
    })
    const firstRefreshStarted = createDeferred<void>()
    const firstRefreshDone = createDeferred<void>()
    mcpCatalogMock.refreshTools
      .mockImplementationOnce(() => {
        firstRefreshStarted.resolve()
        return firstRefreshDone.promise
      })
      .mockResolvedValueOnce(undefined)

    const firstRestart = service.restartServer('server-1', null)
    await firstRefreshStarted.promise

    // A second restart clears the shared tools cache (advancing catalog revision) and reconnects.
    const secondRestart = service.restartServer('server-1', null)
    await expect(secondRestart).resolves.toBeUndefined()

    // In production, McpCatalogService rethrows the stale refresh error when projectionRevision advanced.
    firstRefreshDone.reject(new Error('Connection closed'))

    await expect(firstRestart).resolves.toBeUndefined()
    expect(mcpCatalogMock.clearSharedToolsCache).toHaveBeenCalledTimes(4)
    expect(MockMainCacheServiceUtils.getSharedCacheValue('mcp.status.server-1')).toMatchObject({ state: 'connected' })
    expect((await service.getServerLogs('server-1')).some((entry) => entry.level === 'error')).toBe(false)
  })

  it('lets a newer restart supersede an earlier restart while connecting', async () => {
    const service = new McpRuntimeService()
    const firstConnecting = createDeferred<void>()
    let attempt = 0
    vi.spyOn(service as any, 'createConnection').mockImplementation((_server, _context, signal) => {
      attempt += 1
      if (attempt === 1) {
        firstConnecting.resolve()
        return new Promise((_resolve, reject) => {
          const abortSignal = signal as AbortSignal
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true })
        })
      }
      return Promise.resolve({
        era: 'modern',
        close: vi.fn().mockResolvedValue(undefined)
      })
    })

    const firstRestart = service.restartServer('server-1', null)
    await firstConnecting.promise

    const secondRestart = service.restartServer('server-1', null)

    await expect(Promise.all([firstRestart, secondRestart])).resolves.toEqual([undefined, undefined])
    expect(mcpCatalogMock.refreshTools).toHaveBeenCalledTimes(1)
    expect(MockMainCacheServiceUtils.getSharedCacheValue('mcp.status.server-1')).toMatchObject({ state: 'connected' })
    expect((await service.getServerLogs('server-1')).some((entry) => entry.level === 'error')).toBe(false)
  })

  it('skips tool refresh when stop supersedes restart just as connecting completes', async () => {
    const service = new McpRuntimeService()
    vi.spyOn(service as any, 'getOrCreateConnection').mockImplementation(async () => {
      getByIdMock.mockReturnValue({ id: 'server-1', name: 'docs', isActive: false })
      await service.stopServer('server-1')
      return {}
    })

    await expect(service.restartServer('server-1', null)).resolves.toBeUndefined()

    expect(mcpCatalogMock.refreshTools).not.toHaveBeenCalled()
    expect(MockMainCacheServiceUtils.getSharedCacheValue('mcp.status.server-1')).toMatchObject({ state: 'disabled' })
  })

  it('settles status to disabled without error log when onChanged cancels a pending connection for an inactive server', async () => {
    const service = new McpRuntimeService()
    await (service as any).onInit()
    const connecting = createDeferred<void>()
    vi.spyOn(service as any, 'createConnection').mockImplementation((_server, _context, signal) => {
      connecting.resolve()
      return new Promise((_resolve, reject) => {
        const abortSignal = signal as AbortSignal
        abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true })
      })
    })

    const pending = service.listTools('server-1')
    await connecting.promise

    getByIdMock.mockReturnValue({ id: 'server-1', name: 'docs', isActive: false })
    onServerChangedMock.mock.calls.at(-1)![0]({ serverId: 'server-1', kind: 'updated' })

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => {
      expect((service as any).pendingConnections.size).toBe(0)
      expect(MockMainCacheServiceUtils.getSharedCacheValue('mcp.status.server-1')).toMatchObject({ state: 'disabled' })
    })
    expect((await service.getServerLogs('server-1')).some((entry) => entry.level === 'error')).toBe(false)
  })

  it.each([
    { language: 'en-US', lastError: 'MCP server configuration changed. The previous connection was invalidated.' },
    { language: 'zh-CN', lastError: 'MCP 服务器配置已更改，原连接已失效。' }
  ] as const)(
    'publishes the $language error and clears authorization when a config change cancels initialization',
    async ({ language, lastError }) => {
      const previousLanguage = MockMainPreferenceServiceUtils.getPreferenceValue('app.language')
      onTestFinished(() => MockMainPreferenceServiceUtils.setPreferenceValue('app.language', previousLanguage))
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', language)
      const service = new McpRuntimeService()
      await (service as any).onInit()
      const initialServer = {
        id: 'server-1',
        name: 'docs',
        type: 'streamableHttp',
        baseUrl: 'https://old.example/mcp',
        isActive: true
      } as McpServer
      const updatedServer = {
        ...initialServer,
        baseUrl: 'https://new.example/mcp'
      } as McpServer
      getByIdMock.mockReturnValue(initialServer)

      const authorizingStarted = createDeferred<void>()
      connectionFactoryMocks.createExternal.mockReset().mockImplementation(({ onAuthorizationStarted, signal }) => {
        onAuthorizationStarted?.()
        authorizingStarted.resolve()
        return new Promise((_resolve, reject) => {
          const abortSignal = signal as AbortSignal
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true })
        })
      })

      const pendingAuth = service.authorizeServer('server-1')
      await authorizingStarted.promise
      expect(MockMainCacheServiceUtils.getSharedCacheValue('mcp.status.server-1')).toMatchObject({
        state: 'connecting',
        authorizing: true
      })

      // Simulate a Doctor DataApi patch updating baseUrl while active without scheduling a restart.
      getByIdMock.mockReturnValue(updatedServer)
      onServerChangedMock.mock.calls.at(-1)![0]({ serverId: 'server-1', kind: 'updated' })

      await expect(pendingAuth).rejects.toMatchObject({ name: 'AbortError' })
      await vi.waitFor(() => {
        const status = MockMainCacheServiceUtils.getSharedCacheValue('mcp.status.server-1') as
          | { state: string; authorizing?: boolean; authRequired?: boolean }
          | undefined
        expect(status).toMatchObject({ state: 'error', lastError })
        expect(status).not.toHaveProperty('authorizing')
        expect(status).not.toHaveProperty('authRequired')
      })
      expect((service as any).pendingConnections.size).toBe(0)
      expect((await service.getServerLogs('server-1')).some((entry) => entry.level === 'error')).toBe(false)
    }
  )

  it('preserves newer restart status when an earlier onChanged close finishes after restartServer supersedes it', async () => {
    const service = new McpRuntimeService()
    await (service as any).onInit()
    const initialServer = {
      id: 'server-1',
      name: 'docs',
      type: 'streamableHttp',
      baseUrl: 'https://old.example/mcp',
      isActive: true
    } as McpServer
    const updatedServer = {
      ...initialServer,
      baseUrl: 'https://new.example/mcp'
    } as McpServer
    getByIdMock.mockReturnValue(initialServer)

    const oldClosed = createDeferred<void>()
    ;(service as any).connections.set(service.getServerKey(initialServer), {
      era: 'modern',
      close: () => oldClosed.promise
    })
    vi.spyOn(service as any, 'createConnection').mockResolvedValue({
      era: 'modern',
      close: vi.fn().mockResolvedValue(undefined)
    })

    getByIdMock.mockReturnValue(updatedServer)
    onServerChangedMock.mock.calls.at(-1)![0]({ serverId: 'server-1', kind: 'updated' })

    const restarting = service.restartServer('server-1', null)
    oldClosed.resolve()

    await expect(restarting).resolves.toBeUndefined()
    expect(MockMainCacheServiceUtils.getSharedCacheValue('mcp.status.server-1')).toMatchObject({ state: 'connected' })
  })

  it('treats runtime shutdown during a slow close as superseding restartServer', async () => {
    const service = new McpRuntimeService()
    const exited = createDeferred<void>()
    ;(service as any).connections.set(service.getServerKey(getByIdMock('server-1')), { close: () => exited.promise })
    const connect = vi.spyOn(service as any, 'getOrCreateConnection')

    const restarting = service.restartServer('server-1', null)
    const stoppingRuntime = (service as any).onStop()
    exited.resolve()

    await expect(restarting).resolves.toBeUndefined()
    await stoppingRuntime
    expect(connect).not.toHaveBeenCalled()
    expect(mcpCatalogMock.refreshTools).not.toHaveBeenCalled()
    expect(MockMainCacheServiceUtils.getSharedCacheValue('mcp.status.server-1')).not.toMatchObject({ state: 'error' })
  })
})

describe('McpRuntimeService.getEffectivePackageLaunchConfig', () => {
  beforeEach(() => {
    BaseService.resetInstances()
    getByIdMock.mockReset()
  })

  it('resolves package preview config for stdio rows with no stored type, matching launch dispatch', async () => {
    const { application } = await import('@application')
    const mcpRoot = application.getPath('feature.mcp')
    const pkgDir = path.join(mcpRoot, 'demo-pkg')
    getByIdMock.mockReturnValue({
      id: 'pkg-1',
      name: 'demo-pkg',
      command: 'node',
      args: ['index.js'],
      env: { USER_ONLY: '1', PLATFORM: 'default' },
      dxtPath: pkgDir
    } as unknown as McpServer)
    const resolveSpy = vi.spyOn(mcpPackageService, 'getResolvedMcpConfig').mockReturnValue({
      command: 'bun',
      args: [path.join(pkgDir, 'win.js')],
      env: { platform: 'win' }
    })

    try {
      const service = new McpRuntimeService()
      expect(service.getEffectivePackageLaunchConfig('pkg-1')).toEqual({
        command: 'bun',
        args: [path.join(pkgDir, 'win.js')],
        env:
          process.platform === 'win32'
            ? { USER_ONLY: '••••••••', PLATFORM: '••••••••' }
            : { USER_ONLY: '••••••••', PLATFORM: '••••••••', platform: '••••••••' }
      })
    } finally {
      resolveSpy.mockRestore()
    }
  })

  it('returns null for URL rows or out-of-root dxtPath values', async () => {
    const { application } = await import('@application')
    const mcpRoot = application.getPath('feature.mcp')
    const service = new McpRuntimeService()

    getByIdMock.mockReturnValue({
      id: 'url-1',
      name: 'remote',
      baseUrl: 'https://example.com/mcp',
      command: 'node',
      dxtPath: path.join(mcpRoot, 'demo-pkg')
    } as unknown as McpServer)
    expect(service.getEffectivePackageLaunchConfig('url-1')).toBeNull()

    getByIdMock.mockReturnValue({
      id: 'escape-1',
      name: 'escape',
      command: 'node',
      dxtPath: path.resolve(mcpRoot, '..', 'outside-pkg')
    } as unknown as McpServer)
    expect(service.getEffectivePackageLaunchConfig('escape-1')).toBeNull()
  })
})

describe('McpRuntimeService manual OAuth callback fallback & oauth serverKey', () => {
  const oauthServer = {
    id: 'oauth-manual-srv',
    name: 'OAuth Manual',
    type: 'streamableHttp',
    baseUrl: 'https://mcp.example.com/mcp',
    isActive: true
  } as McpServer

  beforeEach(() => {
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    getByIdMock.mockReset().mockReturnValue(oauthServer)
    connectionFactoryMocks.createExternal.mockReset()
    mcpCatalogMock.refreshTools.mockReset().mockResolvedValue(undefined)
  })

  it('includes server.oauth in getServerKey', () => {
    const service = new McpRuntimeService()
    const baseKey = service.getServerKey(oauthServer)
    const customKey = service.getServerKey({
      ...oauthServer,
      oauth: { clientId: 'cid-1', callbackPort: 8080, scopes: 'read' }
    })
    expect(customKey).not.toBe(baseKey)
  })

  it('exposes authorizationUrl/browserOpenFailed while authorizing and routes submitOAuthCallback', async () => {
    const service = new McpRuntimeService()
    expect(() =>
      service.submitOAuthCallback(oauthServer.id, 'http://127.0.0.1:12346/oauth/callback?code=c&state=s')
    ).toThrow()

    const submitSpy = vi.fn()
    let finishConnect!: () => void
    connectionFactoryMocks.createExternal.mockImplementation(
      ({ onAuthorizationStarted }: { onAuthorizationStarted?: (info?: Record<string, unknown>) => void }) => {
        onAuthorizationStarted?.()
        onAuthorizationStarted?.({
          authorizationUrl: 'https://auth.example.com/authorize?state=abc',
          browserOpenFailed: true,
          submitCallbackUrl: (raw: string) => {
            submitSpy(raw)
            finishConnect()
          }
        })
        return new Promise((resolve) => {
          finishConnect = () => resolve({ era: 'modern', close: async () => {} })
        })
      }
    )

    const authPromise = service.authorizeServer(oauthServer.id, 'window-1')
    const status = () => MockMainCacheServiceUtils.getSharedCacheValue(`mcp.status.${oauthServer.id}`)
    await vi.waitFor(() =>
      expect(status()).toMatchObject({
        state: 'connecting',
        authorizing: true,
        authorizationUrl: 'https://auth.example.com/authorize?state=abc',
        browserOpenFailed: true
      })
    )

    service.submitOAuthCallback(oauthServer.id, 'http://127.0.0.1:12346/oauth/callback?code=c1&state=abc')
    await authPromise

    expect(submitSpy).toHaveBeenCalledWith('http://127.0.0.1:12346/oauth/callback?code=c1&state=abc')
    expect(status()).toMatchObject({ state: 'connected' })
    expect(status()).not.toHaveProperty('authorizationUrl')
    expect(status()).not.toHaveProperty('browserOpenFailed')
    expect(() =>
      service.submitOAuthCallback(oauthServer.id, 'http://127.0.0.1:12346/oauth/callback?code=c2&state=abc')
    ).toThrow()
  })

  it('cleans up orphaned OAuth storage partitions when OAuth config changes on update', async () => {
    const { oauthStorageKey } = await import('../oauth/storage')
    let changeListener: ((change: McpServerChange) => void) | undefined
    onServerChangedMock.mockImplementation((listener) => {
      changeListener = listener
      return { dispose: () => {} }
    })

    const previousServer: McpServer = {
      ...oauthServer,
      oauth: { clientId: 'old-client', scopes: 'read' }
    }
    const updatedServer: McpServer = {
      ...oauthServer,
      oauth: { clientId: 'new-client', callbackPort: 23456, scopes: 'write' }
    }
    const otherServer: McpServer = {
      id: 'other-srv',
      name: 'Other',
      type: 'streamableHttp',
      baseUrl: 'https://shared.example/mcp?token=fixture',
      oauth: { clientId: 'shared-client' },
      isActive: true
    }

    const oauthDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-oauth-cleanup-'))
    const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key) => {
      if (key === 'feature.mcp.oauth') return oauthDir
      return `/mock/${key}`
    })
    try {
      const oldFile = path.join(
        oauthDir,
        `${oauthStorageKey(previousServer.baseUrl!, previousServer.oauth)}_oauth.json`
      )
      const sharedFile = path.join(oauthDir, `${oauthStorageKey(otherServer.baseUrl!, otherServer.oauth)}_oauth.json`)
      fs.writeFileSync(oldFile, '{}')
      fs.writeFileSync(sharedFile, '{}')

      const service = new McpRuntimeService()
      await (service as any).onInit()

      getByIdMock.mockReturnValue(updatedServer)
      listServersMock.mockReturnValue({ items: [updatedServer, otherServer] })
      changeListener?.({
        serverId: updatedServer.id,
        kind: 'updated',
        previousOAuthStorageKey: oauthStorageKey(previousServer.baseUrl!, previousServer.oauth)
      })

      await vi.waitFor(() => expect(fs.existsSync(oldFile)).toBe(false))

      // If another server still references the previous partition, keep it intact.
      getByIdMock.mockImplementation((id) => (id === otherServer.id ? otherServer : updatedServer))
      listServersMock.mockReturnValue({
        items: [updatedServer, { ...otherServer, baseUrl: 'https://shared.example/mcp?token=••••••••' }]
      })
      changeListener?.({
        serverId: updatedServer.id,
        kind: 'updated',
        previousOAuthStorageKey: oauthStorageKey(otherServer.baseUrl!, otherServer.oauth)
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(fs.existsSync(sharedFile)).toBe(true)
    } finally {
      getPathSpy.mockRestore()
      fs.rmSync(oauthDir, { recursive: true, force: true })
    }
  })

  it('retains the pending scope challenge when step-up authorization fails to satisfy requiredScope', async () => {
    const service = new McpRuntimeService()
    const resourceMetadataUrl = new URL('https://mcp.example.com/.well-known/oauth-protected-resource')
    const initialChallenge = new InsufficientScopeError({
      requiredScope: 'write',
      resourceMetadataUrl
    })
    const unmetChallenge = new InsufficientScopeError({
      requiredScope: 'write',
      resourceMetadataUrl,
      errorDescription: 'AS only granted read'
    })
    const initialConnection = {
      era: 'modern' as const,
      serverVersion: '1.0.0',
      callTool: vi.fn().mockRejectedValueOnce(initialChallenge),
      health: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined)
    }
    const upgradedConnection = {
      era: 'modern' as const,
      serverVersion: '1.0.0',
      callTool: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] }),
      health: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined)
    }

    connectionFactoryMocks.createExternal.mockResolvedValueOnce(initialConnection).mockResolvedValue(upgradedConnection)
    connectionFactoryMocks.authorizeExternalScope.mockRejectedValueOnce(unmetChallenge).mockResolvedValueOnce(undefined)

    await expect(service.callTool({ serverId: oauthServer.id, name: 'write_tool', args: {} })).rejects.toBe(
      initialChallenge
    )

    // First authorizeServer receives an unmet scope escalation and must retain the pending challenge.
    await expect(service.authorizeServer(oauthServer.id, 'window-1')).rejects.toBe(unmetChallenge)
    const status = () => MockMainCacheServiceUtils.getSharedCacheValue(`mcp.status.${oauthServer.id}`)
    expect(status()).toMatchObject({ state: 'error', authRequired: true })

    // A subsequent retry still runs authorizeExternalMcpScope with the retained requiredScope.
    await expect(service.authorizeServer(oauthServer.id, 'window-1')).resolves.toBeUndefined()
    expect(connectionFactoryMocks.authorizeExternalScope).toHaveBeenCalledTimes(2)
    expect(connectionFactoryMocks.authorizeExternalScope).toHaveBeenLastCalledWith(
      expect.objectContaining({
        requiredScope: 'write',
        resourceMetadataUrl
      })
    )
    expect(status()).toMatchObject({ state: 'connected' })
  })

  it('preserves caller requestElicitation and elicitationCapabilities across missing host, desktop host, hosted mount, and forwardRequest timeoutOverride', async () => {
    const { application } = await import('@application')
    const service = new McpRuntimeService()
    const testServer: McpServer = { id: 'srv-elicit', name: 'ElicitServer', isActive: true }
    const callerElicit = vi.fn(async () => ({ action: 'accept' as const, content: { ok: true } }))
    const desktopElicit = vi.fn(async () => ({ action: 'decline' as const }))
    const elicitCaps = { form: {} }

    const callToolSpy = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] })
    const forwardSpy = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] })
    vi.spyOn(service as any, 'getOrCreateConnection').mockResolvedValue({
      callTool: callToolSpy,
      forwardRequest: forwardSpy,
      listTools: async () => [{ name: 'test_tool', inputSchema: { type: 'object', properties: {} } }]
    })
    getByIdMock.mockReturnValue(testServer)

    const origGet = application.get.bind(application)
    let sessionHost: Record<string, unknown> | undefined
    let throwMissing = false
    const getSpy = vi.spyOn(application, 'get').mockImplementation((key) => {
      if (key === 'AgentSessionRuntimeService') {
        if (throwMissing) throw new Error('AgentSessionRuntimeService not registered')
        return { getMcpInteractionHost: () => sessionHost } as never
      }
      return origGet(key)
    })

    try {
      // 1a. Missing session interaction host still preserves caller requestElicitation + elicitationCapabilities.
      sessionHost = undefined
      await service.callTool({
        serverId: testServer.id,
        name: 'test_tool',
        args: {},
        interactionContext: { sessionId: 's-1', requestElicitation: callerElicit, elicitationCapabilities: elicitCaps }
      })
      expect(callToolSpy.mock.calls.at(-1)?.[2]?.interactionContext).toMatchObject({
        requestElicitation: callerElicit,
        elicitationCapabilities: elicitCaps
      })

      // 1b. Unregistered AgentSessionRuntimeService still preserves caller requestElicitation + elicitationCapabilities.
      throwMissing = true
      await service.callTool({
        serverId: testServer.id,
        name: 'test_tool',
        args: {},
        interactionContext: { sessionId: 's-1', requestElicitation: callerElicit, elicitationCapabilities: elicitCaps }
      })
      expect(callToolSpy.mock.calls.at(-1)?.[2]?.interactionContext).toMatchObject({
        requestElicitation: callerElicit,
        elicitationCapabilities: elicitCaps
      })
      throwMissing = false

      // 2. Existing desktop host must NOT clobber caller-supplied requestElicitation + elicitationCapabilities.
      sessionHost = { windowId: 'w-1', topicId: 't-1', requestElicitation: desktopElicit }
      await service.callTool({
        serverId: testServer.id,
        name: 'test_tool',
        args: {},
        interactionContext: { sessionId: 's-1', requestElicitation: callerElicit, elicitationCapabilities: elicitCaps }
      })
      expect(callToolSpy.mock.calls.at(-1)?.[2]?.interactionContext).toMatchObject({
        windowId: 'w-1',
        topicId: 't-1',
        requestElicitation: callerElicit,
        elicitationCapabilities: elicitCaps
      })

      // 3. Hosted mount branch preserves caller requestElicitation + elicitationCapabilities.
      const mount = {
        serverId: testServer.id,
        scope: { sessionId: 's-1', agentId: 'a-1', signal: new AbortController().signal },
        roots: [],
        current: () => true
      }
      await service.callTool({
        serverId: testServer.id,
        name: 'test_tool',
        args: {},
        audience: 'model',
        mount: mount as never,
        interactionContext: { sessionId: 's-1', requestElicitation: callerElicit, elicitationCapabilities: elicitCaps }
      })
      expect(callToolSpy.mock.calls.at(-1)?.[2]?.interactionContext).toMatchObject({
        requestElicitation: callerElicit,
        elicitationCapabilities: elicitCaps
      })

      // 4. forwardRequest forwards explicit timeoutOverride to connection.forwardRequest.
      await service.forwardRequest(
        testServer.id,
        'tools/call',
        { name: 'test_tool', arguments: {} },
        {
          signal: new AbortController().signal,
          capabilities: {},
          timeoutOverride: { timeoutMs: 123_456, resetTimeoutOnProgress: true, maxTotalTimeoutMs: 234_567 }
        }
      )
      expect(forwardSpy.mock.calls.at(-1)?.[2]).toMatchObject({
        timeoutMs: 123_456,
        resetTimeoutOnProgress: true,
        maxTotalTimeoutMs: 234_567
      })
    } finally {
      getSpy.mockRestore()
    }
  })
})
