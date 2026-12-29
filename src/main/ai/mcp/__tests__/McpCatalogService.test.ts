import { beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'

const { loggerDebug, loggerWarn } = vi.hoisted(() => ({ loggerDebug: vi.fn(), loggerWarn: vi.fn() }))
const getById = vi.fn()
const listServers = vi.fn()
const listTools = vi.fn()
const listToolsWithContext = vi.fn()
const runtimeListResources = vi.fn()
const runtimeListPrompts = vi.fn()
const cacheStore = new Map<string, unknown>()
const cacheExpirations = new Map<string, number>()
const readCache = (key: string) => {
  const expiresAt = cacheExpirations.get(key)
  if (expiresAt !== undefined && expiresAt <= Date.now()) {
    cacheStore.delete(key)
    cacheExpirations.delete(key)
  }
  return cacheStore.get(key)
}
const cacheService = {
  has: vi.fn((key: string) => readCache(key) !== undefined),
  get: vi.fn((key: string) => readCache(key)),
  set: vi.fn((key: string, value: unknown, ttl?: number) => {
    cacheStore.set(key, value)
    if (ttl !== undefined) cacheExpirations.set(key, Date.now() + ttl)
  }),
  delete: vi.fn((key: string) => {
    cacheExpirations.delete(key)
    return cacheStore.delete(key)
  }),
  setShared: vi.fn((key: string, value: unknown) => cacheStore.set(key, value)),
  getShared: vi.fn((key: string) => cacheStore.get(key))
}

const runtimeService = {
  getServerKey: vi.fn((server: { id: string }) => `server:${server.id}`),
  listTools,
  listToolsWithContext,
  setServerStatus: vi.fn(),
  onToolListChanged: vi.fn(() => ({ dispose: vi.fn() })),
  listResources: runtimeListResources,
  listPrompts: runtimeListPrompts
}

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    CacheService: cacheService,
    McpRuntimeService: runtimeService
  } as Record<string, unknown>)
})

vi.mock('@data/services/McpServerService', () => ({
  mcpServerService: { getById, list: listServers }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      debug: loggerDebug,
      error: vi.fn(),
      info: vi.fn(),
      warn: loggerWarn
    })
  }
}))

const { McpCatalogService } = await import('../McpCatalogService')
const { shouldPrewarmMcpServer } = await import('../mcpStartupPolicy')

function server(overrides: Record<string, unknown> = {}) {
  return {
    id: 'server-1',
    name: 'docs',
    isActive: true,
    toolSettings: {},
    ...overrides
  }
}

function sdkTool(name: string) {
  return {
    name,
    description: `${name} desc`,
    inputSchema: { type: 'object', properties: {} }
  }
}

describe('McpCatalogService', () => {
  beforeEach(() => {
    BaseService.resetInstances()
    getById.mockReset()
    listServers.mockReset()
    listTools.mockReset()
    listToolsWithContext.mockReset()
    loggerDebug.mockReset()
    loggerWarn.mockReset()
    runtimeListResources.mockReset()
    runtimeListPrompts.mockReset()
    cacheStore.clear()
    cacheExpirations.clear()
    Object.values(cacheService).forEach((mock) => mock.mockClear())
    runtimeService.getServerKey.mockClear()
    runtimeService.listTools.mockClear()
    runtimeService.setServerStatus.mockClear()
    runtimeService.onToolListChanged.mockClear()
  })

  it('refreshTools fetches live and writes the raw catalog to the shared cache', async () => {
    getById.mockReturnValue(server({ toolSettings: { blocked: { enabled: false } } }))
    listTools.mockResolvedValue([sdkTool('search'), sdkTool('blocked')])

    const service = new McpCatalogService()
    await service.refreshTools('server-1')

    expect(runtimeService.listTools).toHaveBeenCalledWith('server-1', 'refresh')
    expect(cacheService.setShared).toHaveBeenCalledWith(
      'mcp.tools.server-1',
      expect.arrayContaining([
        expect.objectContaining({ name: 'search' }),
        expect.objectContaining({ name: 'blocked' })
      ])
    )
    expect(runtimeService.setServerStatus).toHaveBeenCalledWith('server-1', 'connected')
  })

  it('refreshTools always runs non-interactively without invoking listToolsWithContext', async () => {
    getById.mockReturnValue(server())
    listTools.mockResolvedValue([sdkTool('search')])

    const service = new McpCatalogService()
    await service.refreshTools('server-1')

    expect(runtimeService.listTools).toHaveBeenCalledWith('server-1', 'refresh')
    expect(runtimeService.listToolsWithContext).not.toHaveBeenCalled()
    expect(service.listTools('server-1', { audience: 'all', includeDisabled: false }).map((tool) => tool.name)).toEqual(
      ['search']
    )
  })

  it('preserves a false output schema that rejects every result', async () => {
    getById.mockReturnValue(server())
    listTools.mockResolvedValue([{ ...sdkTool('reject-all'), outputSchema: false }])

    const service = new McpCatalogService()
    await service.refreshTools('server-1')

    expect(service.listTools('server-1', { audience: 'all', includeDisabled: true })[0].outputSchema).toBe(false)
  })

  it('preserves the source catalog while separating model and App visibility', async () => {
    getById.mockReturnValue(server({ toolSettings: { disabled: { enabled: false } } }))
    listTools.mockResolvedValue([
      sdkTool('ordinary'),
      { ...sdkTool('launch'), _meta: { ui: { resourceUri: 'ui://tools/app' } } },
      { ...sdkTool('app-only'), _meta: { ui: { visibility: ['app'] } } },
      { ...sdkTool('model-only'), _meta: { ui: { visibility: ['model'] } } },
      { ...sdkTool('disabled'), _meta: { ui: { visibility: ['app'] } } },
      { ...sdkTool('invalid'), _meta: { ui: { visibility: ['unknown'] } } }
    ])
    const service = new McpCatalogService()
    await service.refreshTools('server-1')

    expect(
      service.listTools('server-1', { audience: 'model', includeDisabled: false }).map((tool) => tool.name)
    ).toEqual(['ordinary', 'launch', 'model-only'])
    expect(service.listTools('server-1', { audience: 'app', includeDisabled: false }).map((tool) => tool.name)).toEqual(
      ['ordinary', 'launch', 'app-only']
    )
    expect(
      service.listTools('server-1', { audience: 'all', includeDisabled: true }).map((tool) => tool.name)
    ).toContain('app-only')
  })

  it('mints distinct ids for non-ASCII server names with the same readable slug', async () => {
    getById.mockImplementation((id: string) =>
      id === 'server-a' ? server({ id, name: 'mysql_报销' }) : server({ id, name: 'mysql_电梯' })
    )
    listTools.mockResolvedValue([sdkTool('executeSql')])

    const service = new McpCatalogService()
    await service.refreshTools('server-a')
    await service.refreshTools('server-b')

    const first = service.listTools('server-a', { audience: 'all', includeDisabled: true })[0]
    const second = service.listTools('server-b', { audience: 'all', includeDisabled: true })[0]
    expect(first.id).not.toBe(second.id)
    expect(first.serverId).toBe('server-a')
    expect(second.serverId).toBe('server-b')
  })

  it('mints distinct ids for non-ASCII tool names from one server', async () => {
    getById.mockReturnValue(server({ id: 'ocr-server', name: 'ocr' }))
    listTools.mockResolvedValue([sdkTool('识别身份证'), sdkTool('识别发票')])

    const service = new McpCatalogService()
    await service.refreshTools('ocr-server')

    const tools = service.listTools('ocr-server', { audience: 'all', includeDisabled: true })
    expect(tools[0].id).not.toBe(tools[1].id)
  })

  it('accepts a prompts/resources-only server returning an empty tool list', async () => {
    getById.mockReturnValue(server())
    listTools.mockResolvedValue([])

    const service = new McpCatalogService()
    await expect(service.refreshTools('server-1')).resolves.toBeUndefined()

    expect(listTools).toHaveBeenCalledWith('server-1', 'refresh')
    expect(cacheService.setShared).toHaveBeenCalledWith('mcp.tools.server-1', [])
  })

  it('refreshTools clears the shared tools cache for inactive servers', async () => {
    getById.mockReturnValue(server({ isActive: false }))

    const service = new McpCatalogService()
    await service.refreshTools('server-1')

    expect(runtimeService.listTools).not.toHaveBeenCalled()
    expect(cacheService.setShared).toHaveBeenCalledWith('mcp.tools.server-1', [])
    expect(runtimeService.setServerStatus).toHaveBeenCalledWith('server-1', 'disabled')
  })

  it('refreshTools clears the shared tools cache and marks status on list failure', async () => {
    getById.mockReturnValue(server())
    const error = new Error('connection failed')
    listTools.mockRejectedValue(error)

    const service = new McpCatalogService()

    await expect(service.refreshTools('server-1')).rejects.toThrow('connection failed')
    expect(cacheService.setShared).toHaveBeenCalledWith('mcp.tools.server-1', [])
    expect(runtimeService.setServerStatus).toHaveBeenCalledWith('server-1', 'error', error)
  })

  it('treats a server disabled during the listing as a cancellation, not a startup failure', async () => {
    // Disabling aborts the connection work behind the listing and the runtime rethrows the
    // original tools/list error. Surfacing that as a startup failure asks the user to dismiss
    // an error for the state they just chose.
    getById.mockReturnValueOnce(server()).mockReturnValue(server({ isActive: false }))
    listTools.mockRejectedValue(new Error('Invalid result from tools/list'))

    const service = new McpCatalogService()

    await expect(service.refreshTools('server-1')).resolves.toBeUndefined()
    expect(cacheService.setShared).toHaveBeenCalledWith('mcp.tools.server-1', [])
    expect(runtimeService.setServerStatus).toHaveBeenCalledWith('server-1', 'disabled')
    expect(runtimeService.setServerStatus).not.toHaveBeenCalledWith('server-1', 'error', expect.anything())
  })

  it('starts the next prewarm as soon as a slot frees up, even after a failed server', async () => {
    const items = ['slow', 'failed', 'other', 'next'].map((id) => server({ id }))
    listServers.mockReturnValue({ items, total: items.length, page: 1 })
    const slow = Promise.withResolvers<never[]>()
    listTools.mockImplementation((id: string) => {
      if (id === 'failed') return Promise.reject(new Error('offline'))
      if (id === 'next') return Promise.resolve([sdkTool('ready')])
      return slow.promise
    })

    const service = new McpCatalogService()
    const done = (service as unknown as { prewarmActiveServerTools(): Promise<void> }).prewarmActiveServerTools()
    try {
      await vi.waitFor(() => expect(cacheStore.get('mcp.tools.next')).toMatchObject([{ name: 'ready' }]))
      expect(cacheStore.has('mcp.tools.slow')).toBe(false)
    } finally {
      slow.resolve([])
      await done
    }
    expect(listTools).toHaveBeenCalledTimes(4)
  })

  it.each([
    ['1', 1],
    ['4', 4],
    ['0', 3],
    ['2.5', 3],
    ['bogus', 3],
    ['999', 16]
  ] as const)('bounds prewarm concurrency for %s and stops scheduling on shutdown', async (setting, expected) => {
    vi.stubEnv('CHERRY_MCP_PREWARM_CONCURRENCY', setting)
    const items = Array.from({ length: 18 }, (_, i) => server({ id: String(i) }))
    listServers.mockReturnValue({ items, total: items.length, page: 1 })
    const gate = Promise.withResolvers<never[]>()
    listTools.mockReturnValue(gate.promise)
    const service = new McpCatalogService()
    const done = (service as unknown as { prewarmActiveServerTools(): Promise<void> }).prewarmActiveServerTools()
    try {
      await vi.waitFor(() => expect(listTools).toHaveBeenCalledTimes(expected))
    } finally {
      await service._doStop()
      gate.resolve([])
      await done
      vi.unstubAllEnvs()
    }
    expect(listTools).toHaveBeenCalledTimes(expected)
  })

  it('prewarms active server tools into shared cache', async () => {
    listServers.mockReturnValue({ items: [server()], total: 1, page: 1 })
    listTools.mockResolvedValue([sdkTool('search')])

    const service = new McpCatalogService()
    await (service as unknown as { prewarmActiveServerTools(): Promise<void> }).prewarmActiveServerTools()

    expect(listServers).toHaveBeenCalledWith({ isActive: true })
    expect(runtimeService.listTools).toHaveBeenCalledWith('server-1', 'use')
    expect(cacheService.setShared).toHaveBeenCalledWith(
      'mcp.tools.server-1',
      expect.arrayContaining([expect.objectContaining({ name: 'search' })])
    )
  })

  it('listTools reads enabled tools from the shared cache without connecting', async () => {
    cacheStore.set('mcp.tools.server-1', [{ name: 'search' }, { name: 'blocked' }])
    getById.mockReturnValue(server({ toolSettings: { blocked: { enabled: false } } }))

    const service = new McpCatalogService()
    const tools = service.listTools('server-1', { audience: 'all', includeDisabled: false })

    expect(tools.map((tool) => tool.name)).toEqual(['search'])
    expect(runtimeService.listTools).not.toHaveBeenCalled()
  })

  it('listTools returns disabled tools from cache when includeDisabled is true', async () => {
    cacheStore.set('mcp.tools.server-1', [{ name: 'search' }, { name: 'blocked' }])

    const service = new McpCatalogService()
    const tools = service.listTools('server-1', { audience: 'all', includeDisabled: true })

    expect(tools.map((tool) => tool.name)).toEqual(['search', 'blocked'])
    expect(getById).not.toHaveBeenCalled()
    expect(runtimeService.listTools).not.toHaveBeenCalled()
  })

  it('returns immediately on a cold read and publishes the warmed tools', async () => {
    getById.mockReturnValue(server())
    listTools.mockResolvedValue([sdkTool('search')])
    const service = new McpCatalogService()
    expect(service.listTools('server-1', { audience: 'all', includeDisabled: false })).toEqual([])
    await service.warmToolsCache('server-1')
    expect(service.listTools('server-1', { audience: 'all', includeDisabled: false }).map((tool) => tool.name)).toEqual(
      ['search']
    )
  })

  it('listTools cold kick shares the warm single-flight instead of opening a second connection', async () => {
    getById.mockReturnValue(server())
    listTools.mockResolvedValue([sdkTool('search')])

    const service = new McpCatalogService()
    // A session warm and a cache-only read racing on the same cold server.
    const warm = service.warmToolsCache('server-1')
    expect(service.listTools('server-1', { audience: 'all', includeDisabled: false })).toEqual([])
    await warm

    expect(runtimeService.listTools).toHaveBeenCalledTimes(1)
  })

  it('listTools does not refresh a warmed-but-empty (dead) server cache', async () => {
    cacheStore.set('mcp.tools.server-1', [])
    const service = new McpCatalogService()
    const refreshSpy = vi.spyOn(service, 'refreshTools').mockResolvedValue(undefined)

    expect(service.listTools('server-1', { audience: 'all', includeDisabled: false })).toEqual([])
    expect(refreshSpy).not.toHaveBeenCalled()
    expect(runtimeService.listTools).not.toHaveBeenCalled()
  })

  it('warmToolsCache awaits a refresh and fills the cache when it is cold (undefined)', async () => {
    getById.mockReturnValue(server())
    listTools.mockResolvedValue([sdkTool('search')])

    const service = new McpCatalogService()
    await service.warmToolsCache('server-1')

    expect(runtimeService.listTools).toHaveBeenCalledTimes(1)
    expect((cacheStore.get('mcp.tools.server-1') as { name: string }[]).map((tool) => tool.name)).toEqual(['search'])
  })

  it('warmToolsCache re-probes a warmed-but-empty cache (dead-server recovery path)', async () => {
    cacheStore.set('mcp.tools.server-1', [])
    getById.mockReturnValue(server())
    listTools.mockResolvedValue([sdkTool('search')])

    const service = new McpCatalogService()
    await service.warmToolsCache('server-1')

    expect(runtimeService.listTools).toHaveBeenCalledTimes(1)
    expect((cacheStore.get('mcp.tools.server-1') as { name: string }[]).map((tool) => tool.name)).toEqual(['search'])
  })

  it('lets the SDK revalidate a successful empty list instead of imposing an application TTL', async () => {
    getById.mockReturnValue(server())
    listTools.mockResolvedValueOnce([]).mockResolvedValueOnce([sdkTool('added')])
    const service = new McpCatalogService()

    await service.warmToolsCache('server-1')
    await service.warmToolsCache('server-1')

    expect(service.listTools('server-1', { audience: 'all', includeDisabled: false }).map((tool) => tool.name)).toEqual(
      ['added']
    )
    expect(runtimeService.listTools).toHaveBeenLastCalledWith('server-1', 'use')
  })

  it('clears the retry deadline when the shared tools cache is explicitly cleared', async () => {
    getById.mockReturnValue(server())
    listTools.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([sdkTool('search')])
    const service = new McpCatalogService()

    await service.warmToolsCache('server-1')
    service.clearSharedToolsCache('server-1')
    await service.warmToolsCache('server-1')

    expect(service.listTools('server-1', { audience: 'all', includeDisabled: false }).map((tool) => tool.name)).toEqual(
      ['search']
    )
  })

  // Legacy servers send no ttlMs, so an SDK 'use' read still hits the wire; a warm cache must not.
  it('leaves a populated projection alone instead of re-listing the server', async () => {
    cacheStore.set('mcp.tools.server-1', [{ name: 'search' }])
    getById.mockReturnValue(server())
    listTools.mockResolvedValue([sdkTool('replacement')])
    const service = new McpCatalogService()
    await service.warmToolsCache('server-1')
    expect(service.listTools('server-1', { audience: 'all', includeDisabled: false }).map((tool) => tool.name)).toEqual(
      ['search']
    )
    expect(runtimeService.listTools).not.toHaveBeenCalled()
  })

  it('warmToolsCache resolves and leaves a warmed-but-empty cache when the refresh fails', async () => {
    getById.mockReturnValue(server())
    listTools.mockRejectedValue(new Error('connection failed'))

    const service = new McpCatalogService()
    await expect(service.warmToolsCache('server-1')).resolves.toBeUndefined()
    expect(cacheStore.get('mcp.tools.server-1')).toEqual([])
  })

  it('backs off a failed warm before retrying', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
      getById.mockReturnValue(server())
      listTools.mockRejectedValue(new Error('connection failed'))
      const service = new McpCatalogService()

      await service.warmToolsCache('server-1')
      await service.warmToolsCache('server-1')
      expect(runtimeService.listTools).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(30 * 1000)
      await service.warmToolsCache('server-1')
      expect(runtimeService.listTools).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('projects the SDK listChanged result without a redundant network refresh', async () => {
    getById.mockReturnValue(server())
    const service = new McpCatalogService()
    await (service as unknown as { onInit(): Promise<void> }).onInit()
    const [onToolListChanged] = runtimeService.onToolListChanged.mock.calls[0] as unknown as [
      (event: { serverId: string; tools: ReturnType<typeof sdkTool>[] }) => void
    ]
    onToolListChanged({ serverId: 'server-1', tools: [sdkTool('new-tool')] })
    expect(service.listTools('server-1', { audience: 'all', includeDisabled: false }).map((tool) => tool.name)).toEqual(
      ['new-tool']
    )
    expect(runtimeService.listTools).not.toHaveBeenCalled()
  })

  it('backs off after a failed prewarm', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
      listServers.mockReturnValue({ items: [server()], total: 1, page: 1 })
      getById.mockReturnValue(server())
      listTools.mockRejectedValue(new Error('connection failed'))
      const service = new McpCatalogService()

      await (service as unknown as { prewarmActiveServerTools(): Promise<void> }).prewarmActiveServerTools()
      await service.warmToolsCache('server-1')
      expect(runtimeService.listTools).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(30 * 1000)
      await service.warmToolsCache('server-1')
      expect(runtimeService.listTools).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('warmToolsCache single-flights concurrent refreshes for the same server', async () => {
    getById.mockReturnValue(server())
    listTools.mockResolvedValue([sdkTool('search')])

    const service = new McpCatalogService()
    await Promise.all([service.warmToolsCache('server-1'), service.warmToolsCache('server-1')])

    expect(runtimeService.listTools).toHaveBeenCalledTimes(1)
  })

  it('onToolsCacheUpdated fires when a refresh changes the cached tool list', async () => {
    getById.mockReturnValue(server())
    listTools.mockResolvedValue([sdkTool('search')])

    const service = new McpCatalogService()
    const listener = vi.fn()
    service.onToolsCacheUpdated(listener)
    await service.refreshTools('server-1')

    expect(listener).toHaveBeenCalledExactlyOnceWith({ serverId: 'server-1' })
  })

  it('publishes the replacement catalog after a restart clears the shared cache', async () => {
    getById.mockReturnValue(server())
    listTools.mockResolvedValueOnce([sdkTool('search')]).mockResolvedValueOnce([sdkTool('fetch')])

    const service = new McpCatalogService()
    const listener = vi.fn()
    service.onToolsCacheUpdated(listener)

    await service.refreshTools('server-1')
    service.clearSharedToolsCache('server-1')
    await service.refreshTools('server-1')

    expect(service.listTools('server-1', { audience: 'all', includeDisabled: true }).map((tool) => tool.name)).toEqual([
      'fetch'
    ])
    expect(listener).toHaveBeenCalledTimes(3)
  })

  it('onToolsCacheUpdated does not fire when a refresh rewrites identical content', async () => {
    getById.mockReturnValue(server())
    listTools.mockResolvedValue([sdkTool('search')])

    const service = new McpCatalogService()
    const listener = vi.fn()
    service.onToolsCacheUpdated(listener)
    await service.refreshTools('server-1')
    await service.refreshTools('server-1')

    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('onToolsCacheUpdated does not fire when a cold cache is first written empty', async () => {
    // undefined and [] read identically through cache-only `listTools`, so a failed first
    // refresh must not notify the bridge — there is nothing new for the SDK to re-list.
    getById.mockReturnValue(server())
    listTools.mockRejectedValue(new Error('connection failed'))

    const service = new McpCatalogService()
    const listener = vi.fn()
    service.onToolsCacheUpdated(listener)
    await expect(service.refreshTools('server-1')).rejects.toThrow('connection failed')

    expect(listener).not.toHaveBeenCalled()
  })

  it('onToolsCacheUpdated fires when a populated cache degrades to empty', async () => {
    cacheStore.set('mcp.tools.server-1', [{ name: 'search' }])
    getById.mockReturnValue(server())
    listTools.mockRejectedValue(new Error('connection failed'))

    const service = new McpCatalogService()
    const listener = vi.fn()
    service.onToolsCacheUpdated(listener)
    await expect(service.refreshTools('server-1')).rejects.toThrow('connection failed')

    expect(listener).toHaveBeenCalledExactlyOnceWith({ serverId: 'server-1' })
  })

  it('defaults to eager mode and prewarms active servers on ready', async () => {
    const activeServer = server()
    listServers.mockReturnValue({ items: [activeServer], total: 1, page: 1 })
    getById.mockReturnValue(activeServer)
    listTools.mockResolvedValue([sdkTool('search')])

    const eagerService = new McpCatalogService()
    expect(eagerService.getStartupMode()).toBe('eager')
    await (eagerService as unknown as { onReady(): Promise<void> }).onReady()
    await vi.waitFor(() => expect(runtimeService.listTools).toHaveBeenCalledTimes(1))
  })

  it('skips startup prewarm in lazy mode until warmed on demand', async () => {
    const activeServer = server()
    listServers.mockReturnValue({ items: [activeServer], total: 1, page: 1 })
    getById.mockReturnValue(activeServer)
    listTools.mockResolvedValue([sdkTool('search')])

    const lazyService = new McpCatalogService()
    lazyService.setStartupModeResolver(() => 'lazy')
    expect(lazyService.getStartupMode()).toBe('lazy')
    await (lazyService as unknown as { onReady(): Promise<void> }).onReady()
    await Promise.resolve()
    expect(runtimeService.listTools).not.toHaveBeenCalled()

    await lazyService.warmToolsCache('server-1')
    expect(runtimeService.listTools).toHaveBeenCalledWith('server-1', 'use')
    expect(
      lazyService.listTools('server-1', { audience: 'all', includeDisabled: false }).map((tool) => tool.name)
    ).toEqual(['search'])
  })

  it('shouldPrewarmMcpServer respects active flag and startup mode', () => {
    expect(shouldPrewarmMcpServer(server({ isActive: true }) as never, 'eager')).toBe(true)
    expect(shouldPrewarmMcpServer(server({ isActive: false }) as never, 'eager')).toBe(false)
    expect(shouldPrewarmMcpServer(server({ isActive: true }) as never, 'lazy')).toBe(false)
    expect(shouldPrewarmMcpServer(server({ isActive: false }) as never, 'lazy')).toBe(false)
  })
})
