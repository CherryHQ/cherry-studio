import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type { McpServer } from '@shared/data/types/mcpServer'

const mcpServers = vi.hoisted(() => ({ list: vi.fn(), getById: vi.fn() }))
const runtime = vi.hoisted(() => ({ isReady: true, restartServer: vi.fn() }))
const catalog = vi.hoisted(() => ({ getStartupMode: vi.fn((): 'eager' | 'lazy' => 'eager') }))
const cache = vi.hoisted(() => ({ getShared: vi.fn() }))
const launch = vi.hoisted(() => ({ resolveStdioLaunch: vi.fn() }))

vi.mock('@data/services/McpServerService', () => ({ mcpServerService: mcpServers }))
vi.mock('@main/ai/mcp/mcpStdioLaunch', () => launch)
vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }
}))

const { mcpLaunchCommands, mcpServersConnected } = await import('../mcp')
const signal = new AbortController().signal
const ctx = {
  signal,
  share: <T>(_key: string, factory: (signal: AbortSignal) => Promise<T>) => factory(signal),
  subject: null
}

function server(id: string, overrides: Partial<McpServer> = {}): McpServer {
  return { id, name: id, type: 'stdio', command: 'npx', isActive: true, ...overrides }
}

beforeEach(() => {
  vi.clearAllMocks()
  catalog.getStartupMode.mockReturnValue('eager')
  vi.mocked(application.get).mockImplementation(((name: string) => {
    if (name === 'CacheService') return cache
    if (name === 'McpRuntimeService') return runtime
    if (name === 'McpCatalogService') return catalog
    throw new Error(`Unexpected application.get(${name})`)
  }) as typeof application.get)
  mcpServers.list.mockReturnValue({ items: [], total: 0, page: 1 })
  launch.resolveStdioLaunch.mockResolvedValue({
    launch: { command: '/bin/npx', args: [], env: {}, resolution: 'system' }
  })
})

describe('mcp-servers-connected', () => {
  it("narrows to the subject's servers in a contextual run", async () => {
    mcpServers.list.mockReturnValue({ items: [server('mine'), server('theirs')] })
    cache.getShared.mockReturnValue({ state: 'error', lastError: 'boom' })

    await expect(mcpServersConnected.run({ ...ctx, subject: { mcpServerIds: ['mine'] } })).resolves.toMatchObject({
      status: 'warn',
      detail: { variant: 'server_errors', params: { count: 1 } },
      actions: [{ kind: 'fix', fixId: 'restart', target: 'mine' }]
    })
  })

  it('does not pass when an enabled server has no runtime status', async () => {
    mcpServers.list.mockReturnValue({ items: [server('starting')] })
    cache.getShared.mockReturnValue(undefined)
    await expect(mcpServersConnected.run(ctx)).rejects.toThrow('settled')
  })
  it('warns for each enabled server in the error state and offers a targeted restart', async () => {
    const working = server('working')
    const brokenA = server('broken-a')
    const brokenB = server('broken-b')
    mcpServers.list.mockReturnValue({ items: [working, brokenA, brokenB], total: 3, page: 1 })
    cache.getShared.mockImplementation(
      (key: string) =>
        ({
          'mcp.status.working': { state: 'connected', lastCheckedAt: 1 },
          'mcp.status.broken-a': { state: 'error', lastCheckedAt: 1, lastError: 'secret A' },
          'mcp.status.broken-b': { state: 'error', lastCheckedAt: 1, lastError: 'secret B' }
        })[key]
    )

    const result = await mcpServersConnected.run(ctx)

    expect(result).toMatchObject({
      status: 'warn',
      detail: { variant: 'server_errors', params: { count: 2 } },
      actions: [
        { kind: 'fix', fixId: 'restart', target: 'broken-a' },
        { kind: 'fix', fixId: 'restart', target: 'broken-b' }
      ]
    })
    expect(
      result.evidence
        ?.filter((item) => item.dataClass !== 'consent_required')
        .map((item) => item.value)
        .join()
    ).not.toContain('secret A')
    expect(result.evidence).toContainEqual({
      key: 'lastErrors',
      value: 'secret A\nsecret B',
      dataClass: 'consent_required'
    })
  })

  it('restarts only the targeted active server', async () => {
    mcpServers.getById.mockReturnValue(server('broken'))
    cache.getShared.mockReturnValue({ state: 'connected', lastCheckedAt: 1 })

    await expect(mcpServersConnected.fixes.restart({ ...ctx, target: 'broken' })).resolves.toEqual({ status: 'fixed' })
    expect(runtime.restartServer).toHaveBeenCalledWith('broken')
  })

  it('reports restart fix as failed when restart resolves without leaving the server connected', async () => {
    mcpServers.getById.mockReturnValue(server('broken'))
    cache.getShared.mockReturnValue({ state: 'connecting', lastCheckedAt: 1 })

    await expect(mcpServersConnected.fixes.restart({ ...ctx, target: 'broken' })).resolves.toEqual({
      status: 'failed',
      message: 'MCP server restart did not complete'
    })
  })

  it('treats unstarted servers as standby in lazy mode while still checking connecting and error states', async () => {
    catalog.getStartupMode.mockReturnValue('lazy')
    mcpServers.list.mockReturnValue({ items: [server('standby')] })
    cache.getShared.mockReturnValue(undefined)
    await expect(mcpServersConnected.run(ctx)).resolves.toEqual({ status: 'pass' })

    mcpServers.list.mockReturnValue({ items: [server('standby'), server('starting')] })
    cache.getShared.mockImplementation((key: string) =>
      key === 'mcp.status.starting' ? { state: 'connecting', lastCheckedAt: 1 } : undefined
    )
    await expect(mcpServersConnected.run(ctx)).rejects.toThrow('settled')

    mcpServers.list.mockReturnValue({ items: [server('standby'), server('broken')] })
    cache.getShared.mockImplementation((key: string) =>
      key === 'mcp.status.broken' ? { state: 'error', lastCheckedAt: 1, lastError: 'boom' } : undefined
    )
    await expect(mcpServersConnected.run(ctx)).resolves.toMatchObject({
      status: 'warn',
      detail: { variant: 'server_errors', params: { count: 1 } },
      actions: [{ kind: 'fix', fixId: 'restart', target: 'broken' }],
      evidence: expect.arrayContaining([{ key: 'unsettledCount', value: 0, dataClass: 'public' }])
    })
  })
})

describe('mcp-launch-commands', () => {
  it('keeps failed lookup evidence separate from command-not-found findings', async () => {
    mcpServers.list.mockReturnValue({ items: [server('broken')] })
    launch.resolveStdioLaunch.mockRejectedValue(new Error('/private/tool: query failed'))
    const result = await mcpLaunchCommands.run(ctx)
    expect(result).toMatchObject({ status: 'warn', detail: { variant: 'query_failed' } })
    expect(result.evidence).toContainEqual({
      key: 'queryError',
      value: JSON.stringify({ serverId: 'broken', message: '/private/tool: query failed' }),
      dataClass: 'consent_required'
    })
  })

  it.each([
    ['error', new Error('Access denied'), 'Access denied'],
    ['undefined', undefined, 'undefined'],
    ['null', null, 'null'],
    ['empty string', '', '']
  ])('reports a recovered lookup failure (%s) as a query error', async (_name, error, message) => {
    mcpServers.list.mockReturnValue({ items: [server('denied', { command: 'my-server' })] })
    launch.resolveStdioLaunch.mockResolvedValue({
      launch: { command: 'my-server', args: [], env: {}, resolution: 'unresolved', lookupError: error }
    })

    const result = await mcpLaunchCommands.run(ctx)

    expect(result).toEqual({
      status: 'warn',
      attribution: 'transient',
      detail: { variant: 'query_failed', params: { count: 1 } },
      actions: [{ kind: 'navigate', target: '/app/marketplace/mcp' }],
      devMessage: '0 enabled stdio MCP command(s) could not be resolved',
      evidence: [
        {
          key: 'queryError',
          value: JSON.stringify({ serverId: 'denied', message }),
          dataClass: 'consent_required'
        },
        { key: 'unresolvedCommands', value: '[]', dataClass: 'local_only' },
        { key: 'serverCount', value: 0, dataClass: 'public' },
        { key: 'serverIds', value: '', dataClass: 'local_only' },
        { key: 'serverNames', value: '', dataClass: 'local_only' }
      ]
    })
  })

  it('keeps a genuinely missing non-runner command user-fixable without query errors', async () => {
    mcpServers.list.mockReturnValue({ items: [server('missing', { command: 'missing-tool' })] })
    launch.resolveStdioLaunch.mockResolvedValue({
      launch: { command: 'missing-tool', args: [], env: {}, resolution: 'unresolved' }
    })

    const result = await mcpLaunchCommands.run(ctx)

    expect(result).toEqual({
      status: 'fail',
      attribution: 'user-fixable',
      detail: { variant: 'unresolved', params: { count: 1 } },
      actions: [{ kind: 'navigate', target: '/app/marketplace/mcp' }],
      devMessage: '1 enabled stdio MCP command(s) could not be resolved',
      evidence: [
        {
          key: 'unresolvedCommands',
          value: '[{"serverId":"missing","command":"missing-tool"}]',
          dataClass: 'local_only'
        },
        { key: 'serverCount', value: 1, dataClass: 'public' },
        { key: 'serverIds', value: 'missing', dataClass: 'local_only' },
        { key: 'serverNames', value: 'missing', dataClass: 'local_only' }
      ]
    })
    expect(result.evidence?.some(({ key }) => key === 'queryError')).toBe(false)
  })

  it.each(['denied-first', 'missing-first'])(
    'keeps lookup errors ahead of genuine missing-command evidence (%s)',
    async (order) => {
      const denied = server('denied', { command: 'my-server' })
      const missing = server('missing', { command: 'missing-tool' })
      const error = new Error('Access denied')
      mcpServers.list.mockReturnValue({ items: order === 'denied-first' ? [denied, missing] : [missing, denied] })
      launch.resolveStdioLaunch.mockImplementation(async ({ server: candidate }: { server: McpServer }) => ({
        launch: {
          command: candidate.command,
          args: [],
          env: {},
          resolution: 'unresolved',
          ...(candidate.id === 'denied' ? { lookupError: error } : {})
        }
      }))

      const result = await mcpLaunchCommands.run(ctx)

      expect(result).toEqual({
        status: 'warn',
        attribution: 'transient',
        detail: { variant: 'query_failed', params: { count: 1 } },
        actions: [{ kind: 'navigate', target: '/app/marketplace/mcp' }],
        devMessage: '1 enabled stdio MCP command(s) could not be resolved',
        evidence: [
          {
            key: 'queryError',
            value: '{"serverId":"denied","message":"Access denied"}',
            dataClass: 'consent_required'
          },
          {
            key: 'unresolvedCommands',
            value: '[{"serverId":"missing","command":"missing-tool"}]',
            dataClass: 'local_only'
          },
          { key: 'serverCount', value: 1, dataClass: 'public' },
          { key: 'serverIds', value: 'missing', dataClass: 'local_only' },
          { key: 'serverNames', value: 'missing', dataClass: 'local_only' }
        ]
      })
    }
  )

  it('produces byte-identical results for thrown and recovered lookup errors', async () => {
    const error = new Error('Access denied')
    mcpServers.list.mockReturnValue({ items: [server('denied', { command: 'my-server' })] })
    launch.resolveStdioLaunch.mockRejectedValue(error)
    const thrownResult = await mcpLaunchCommands.run(ctx)
    launch.resolveStdioLaunch.mockResolvedValue({
      launch: { command: 'my-server', args: [], env: {}, resolution: 'unresolved', lookupError: error }
    })
    const recoveredResult = await mcpLaunchCommands.run(ctx)

    expect(JSON.stringify(recoveredResult)).toBe(JSON.stringify(thrownResult))
  })

  it('propagates cancellation rather than recording a missing command', async () => {
    const controller = new AbortController()
    mcpServers.list.mockReturnValue({ items: [server('first'), server('second')] })
    launch.resolveStdioLaunch.mockImplementation(async () => {
      controller.abort()
      throw controller.signal.reason
    })
    await expect(mcpLaunchCommands.run({ ...ctx, signal: controller.signal })).rejects.toThrow()
    expect(launch.resolveStdioLaunch).toHaveBeenCalledTimes(1)
  })
  it('fails when an enabled stdio command cannot be resolved and ignores remote servers', async () => {
    const good = server('good')
    const broken = server('broken', { command: 'missing' })
    const remote = server('remote', { type: 'streamableHttp', command: undefined, baseUrl: 'https://mcp.example' })
    mcpServers.list.mockReturnValue({ items: [good, broken, remote], total: 3, page: 1 })
    launch.resolveStdioLaunch.mockImplementation(({ server: candidate }: { server: McpServer }) =>
      Promise.resolve({
        launch: { command: candidate.command, resolution: candidate.id === 'broken' ? 'unresolved' : 'system' }
      })
    )

    const result = await mcpLaunchCommands.run(ctx)

    expect(result).toMatchObject({
      status: 'fail',
      detail: { variant: 'unresolved', params: { count: 1 } },
      actions: [{ kind: 'navigate', target: '/app/marketplace/mcp' }]
    })
    expect(JSON.stringify(result)).not.toContain('/private/path')
    expect(launch.resolveStdioLaunch).toHaveBeenCalledTimes(2)
    expect(launch.resolveStdioLaunch).toHaveBeenCalledWith(expect.objectContaining({ signal }))
  })

  it('passes when every enabled stdio command resolves', async () => {
    mcpServers.list.mockReturnValue({ items: [server('good')], total: 1, page: 1 })

    await expect(mcpLaunchCommands.run(ctx)).resolves.toEqual({ status: 'pass' })
  })
})
