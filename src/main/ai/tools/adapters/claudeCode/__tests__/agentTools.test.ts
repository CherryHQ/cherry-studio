/**
 * disabledTools must take effect on a warm Claude Code connection. The driver pushes
 * `snapshot.update(agent)` on every agent change and the PreToolUse hook consults `snapshot.isDisabled`
 * per invocation — so a tool disabled mid-session is denied without rebuilding the connection.
 * isDisabled reuses the same `resolveDisallowedTools` derivation as the build-time SDK
 * `disallowedTools`, so the live gate and the fresh-connection block stay consistent.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentEntity } from '@shared/data/api/schemas/agents'

const mocks = vi.hoisted(() => ({
  getById: vi.fn(),
  findMcpServer: vi.fn(),
  applicationGet: vi.fn(),
  listMcpTools: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

vi.mock('@data/services/McpServerService', () => ({
  mcpServerService: { findByIdOrName: mocks.findMcpServer, getById: mocks.getById }
}))

vi.mock('@application', () => ({ application: { get: mocks.applicationGet } }))

const { liveExternalToolAccess, unavailableMcpTool } = await import('@main/ai/toolApproval/mcpAccess')
function accessFor(snapshot: Awaited<ReturnType<typeof createClaudeAgentToolPolicySnapshot>>, name: string) {
  const identity = snapshot.mcpIdentity(name)
  return identity ? liveExternalToolAccess(identity.serverId, { name: identity.name }) : unavailableMcpTool
}
const { createClaudeAgentToolPolicySnapshot } = await import('../agentTools')

function makeAgent(disabledTools: string[] = [], mcps: string[] = []): AgentEntity {
  return { id: 'agent-1', mcps, disabledTools, configuration: {} } as unknown as AgentEntity
}

describe('createClaudeAgentToolPolicySnapshot — live disabledTools', () => {
  it.each([
    'mcp__web-search__*',
    'mcp__web-search__web_search',
    'mcp__cherry-tools__*',
    'mcp__cherry_tools__web_search',
    'mcp__cherryTools__webSearch'
  ])('honors %s on a live connection', async (rule) => {
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent())
    await snapshot.update(makeAgent([rule]))
    expect(snapshot.isDisabled('mcp__web-search__web_search')).toBe(true)
    expect(snapshot.isDisabled('mcp__elsewhere__web_search')).toBe(false)
    await snapshot.update(makeAgent())
    expect(snapshot.isDisabled('mcp__web-search__web_search')).toBe(false)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getById.mockImplementation((id: string) => ({ id, name: 'server', isActive: true }))
    mocks.findMcpServer.mockReturnValue({ isActive: true, id: 'mcp-1', name: 'server' })
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'McpCatalogService') return { listTools: mocks.listMcpTools }
      throw new Error(`Unexpected application.get(${name})`)
    })
    mocks.listMcpTools.mockReturnValue([])
  })

  it('reflects a disabledTools change after update() without a connection rebuild', async () => {
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([]))
    expect(snapshot.isDisabled('Bash')).toBe(false)

    // Same code path the driver runs on a live agent update — no reconnect.
    await snapshot.update(makeAgent(['Bash']))
    expect(snapshot.isDisabled('Bash')).toBe(true)

    // Re-enabling propagates live too.
    await snapshot.update(makeAgent([]))
    expect(snapshot.isDisabled('Bash')).toBe(false)
  })

  it('does not flag tools the agent has not disabled', async () => {
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent(['Bash']))
    expect(snapshot.isDisabled('Read')).toBe(false)
    expect(snapshot.isDisabled('Bash')).toBe(true)
  })

  it('honors disabledTools for notify, config autonomy tools, and PowerShell', async () => {
    const snapshot = await createClaudeAgentToolPolicySnapshot(
      makeAgent(['mcp__schedules__notify', 'mcp__workspace__config', 'PowerShell'])
    )
    expect(snapshot.isDisabled('mcp__schedules__notify')).toBe(true)
    expect(snapshot.isDisabled('mcp__workspace__config')).toBe(true)
    expect(snapshot.isDisabled('PowerShell')).toBe(true)
    expect(snapshot.isDisabled('mcp__schedules__cron')).toBe(false)
  })

  it('enforces the mounted server wildcard when the tool contains a double underscore', async () => {
    mocks.listMcpTools.mockReturnValue([{ name: 'report__list' }])
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent(['mcp__mcp-1__*'], ['mcp-1']))
    expect(snapshot.isDisabled('mcp__mcp-1__report__list')).toBe(true)
    expect(snapshot.isDisabled('mcp__server__report__list')).toBe(true)
    expect(snapshot.disallowedToolNames()).toContain('mcp__server__report__list')
    expect(snapshot.isDisabled('mcp__mcp-10__report__list')).toBe(false)
  })

  it('keeps prior MCP descriptors when a later server listing fails', async () => {
    mocks.listMcpTools.mockReturnValueOnce([{ name: 'search_docs', description: 'Search docs' }])
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-1']))
    expect(accessFor(snapshot, 'mcp__server__search_docs')).toMatchObject({ enabled: true })

    // A transient catalog failure must not drop the previously-known descriptor.
    mocks.listMcpTools.mockImplementationOnce(() => {
      throw new Error('catalog unavailable')
    })
    await snapshot.update(makeAgent([], ['mcp-1']))

    expect(accessFor(snapshot, 'mcp__server__search_docs')).toMatchObject({ enabled: true })
  })

  it('resolves an MCP entry referenced by server name, not only by id', async () => {
    // `agent.mcps` may hold a server name; findByIdOrName resolves it where the old getById(id) threw.
    // The arg-sensitive mock (returns undefined for anything but the name) proves the name is passed through.
    mocks.findMcpServer.mockImplementation((idOrName: string) =>
      idOrName === 'server' ? { isActive: true, id: 'mcp-1', name: 'server' } : undefined
    )
    mocks.listMcpTools.mockReturnValueOnce([{ name: 'search_docs', description: 'Search docs' }])

    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['server']))

    expect(mocks.findMcpServer).toHaveBeenCalledWith('server')
    expect(accessFor(snapshot, 'mcp__server__search_docs')).toMatchObject({ enabled: true })
  })

  it('drops a server that becomes unknown on a later update instead of carrying it forward', async () => {
    mocks.listMcpTools.mockReturnValueOnce([{ name: 'search_docs', description: 'Search docs' }])
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-1']))
    expect(accessFor(snapshot, 'mcp__server__search_docs')).toMatchObject({ enabled: true })

    // Server deleted → resolver returns undefined. Unlike a transient listTools failure, a genuinely
    // missing server must drop its descriptor, not resurrect it via the carry-forward path.
    mocks.findMcpServer.mockReturnValue(undefined)
    await snapshot.update(makeAgent([], ['mcp-1']))

    expect(accessFor(snapshot, 'mcp__server__search_docs')).toMatchObject({ enabled: false })
    expect(snapshot.isDisabled('mcp__server__search_docs')).toBe(true)
  })

  it('does not rebind a warm handle to a new server with the same name', async () => {
    mocks.findMcpServer.mockReturnValue({ id: 'original', name: 'docs', isActive: true })
    mocks.listMcpTools.mockReturnValue([{ name: 'search' }])
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['docs']))
    mocks.findMcpServer.mockReturnValue({ id: 'replacement', name: 'docs', isActive: true })
    await snapshot.update(makeAgent([], ['docs']))
    expect(snapshot.isDisabled('mcp__docs__search')).toBe(true)
    expect(accessFor(snapshot, 'mcp__docs__search').enabled).toBe(false)
    mocks.findMcpServer.mockReturnValue({ id: 'original', name: 'docs', isActive: true })
    await snapshot.update(makeAgent([], ['docs']))
    expect(snapshot.isDisabled('mcp__docs__search')).toBe(false)
  })

  it('preserves prior descriptors of a name-referenced server on a transient failure', async () => {
    // agent.mcps holds the server NAME; failedMcpIds must be keyed by the resolved server.id so the
    // carry-forward (which matches against prior descriptors' sourceId = server.id) still fires.
    mocks.findMcpServer.mockImplementation((idOrName: string) =>
      idOrName === 'docs' ? { isActive: true, id: 'mcp-1', name: 'docs' } : undefined
    )
    mocks.listMcpTools.mockReturnValueOnce([{ name: 'search_docs', description: 'Search docs' }])
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['docs']))
    expect(accessFor(snapshot, 'mcp__docs__search_docs')).toMatchObject({ enabled: true })

    // Transient catalog failure on the same (name-referenced) server must not drop its descriptor.
    mocks.listMcpTools.mockImplementationOnce(() => {
      throw new Error('catalog unavailable')
    })
    await snapshot.update(makeAgent([], ['docs']))

    expect(accessFor(snapshot, 'mcp__docs__search_docs')).toMatchObject({ enabled: true })
  })

  describe('two attached servers sharing one display name', () => {
    const docsA = {
      isActive: true,
      id: 'mcp-a',
      name: 'docs',
      toolSettings: { mcp__docs__search: { autoApprove: false } }
    }
    const docsB = { isActive: true, id: 'mcp-b', name: 'docs' }

    beforeEach(() => {
      mocks.getById.mockImplementation((id: string) => ({ 'mcp-a': docsA, 'mcp-b': docsB })[id])
      mocks.findMcpServer.mockImplementation((id: string) => ({ 'mcp-a': docsA, 'mcp-b': docsB })[id])
      mocks.listMcpTools.mockReturnValue([{ name: 'search', description: 'Search' }])
    })

    it("applies one server's legacy name-form approval rule to that server only", async () => {
      const snapshot = await createClaudeAgentToolPolicySnapshot({
        ...makeAgent([], ['mcp-a', 'mcp-b']),
        configuration: { permission_mode: 'bypassPermissions' }
      } as unknown as AgentEntity)

      expect(accessFor(snapshot, 'mcp__docs__search')).toMatchObject({ approval: 'prompt' })
      expect(accessFor(snapshot, 'mcp__docs-706f9c9b__search')).toMatchObject({ approval: 'auto' })
    })

    it("disables one server's tool without disabling its namesake", async () => {
      // Stored exclusion uses the pre-readable-name id form; it must land on the claimed name.
      const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent(['mcp__mcp-a__search'], ['mcp-a', 'mcp-b']))

      expect(snapshot.isDisabled('mcp__docs__search')).toBe(true)
      expect(snapshot.isDisabled('mcp__docs-706f9c9b__search')).toBe(false)
      expect(snapshot.disallowedToolNames()).toContain('mcp__docs__search')
    })

    it.each(['mcp__mcp-a', 'mcp__mcp-a__*'])(
      'translates the server-scoped legacy exclusion %s onto the claimed name only',
      async (rule) => {
        const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([rule], ['mcp-a', 'mcp-b']))

        expect(snapshot.isDisabled('mcp__docs__search')).toBe(true)
        expect(snapshot.isDisabled('mcp__docs-706f9c9b__search')).toBe(false)
        expect(snapshot.disallowedToolNames()).toContain('mcp__docs__search')
        expect(snapshot.disallowedToolNames()).not.toContain('mcp__docs-706f9c9b__search')
      }
    )

    // Catches a cold catalog (discovery past the bounded warm window) leaving legacy
    // exclusions untranslated, so the SDK disallowed list misses the claimed name.
    it.each([
      ['mcp__mcp-a__*', 'mcp__docs__*'],
      ['mcp__mcp-a', 'mcp__docs'],
      ['mcp__mcp-a__search', 'mcp__docs__search']
    ])('translates %s before tool discovery lands', async (rule, translated) => {
      mocks.listMcpTools.mockReturnValue([])
      const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([rule], ['mcp-a', 'mcp-b']))

      expect(snapshot.disallowedToolNames()).toContain(translated)
      expect(snapshot.isDisabled('mcp__docs__search')).toBe(true)
      expect(snapshot.isDisabled('mcp__docs-706f9c9b__search')).toBe(false)
    })

    // Catches a mid-turn refresh renaming the surviving namesake from its hash-suffixed
    // registration to the bare name, invalidating the identity already running.
    it('keeps the surviving namesake bound when the first mount is removed', async () => {
      const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-a', 'mcp-b']))
      expect(snapshot.mcpIdentity('mcp__docs-706f9c9b__search')?.serverId).toBe('mcp-b')

      await snapshot.update(makeAgent([], ['mcp-b']))

      expect(snapshot.mcpIdentity('mcp__docs-706f9c9b__search')?.serverId).toBe('mcp-b')
      expect(snapshot.isDisabled('mcp__docs-706f9c9b__search')).toBe(false)

      await snapshot.update(makeAgent(['mcp__docs__search'], ['mcp-b']))
      expect(snapshot.isDisabled('mcp__docs-706f9c9b__search')).toBe(true)
    })

    // Catches a reused prewarm snapshot rejecting the survivor's calls after a rebuild
    // re-registers it under the bare name the removed first mount used to claim.
    it('binds the survivor under the bare name after the first mount is removed', async () => {
      const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-a', 'mcp-b']))
      expect(snapshot.mcpIdentity('mcp__docs__search')?.serverId).toBe('mcp-a')

      await snapshot.update(makeAgent([], ['mcp-b']))

      expect(snapshot.mcpIdentity('mcp__docs__search')?.serverId).toBe('mcp-b')
      expect(snapshot.isDisabled('mcp__docs__search')).toBe(false)
      expect(accessFor(snapshot, 'mcp__docs__search')).toMatchObject({ enabled: true, approval: 'auto' })

      // The removed mount's legacy exclusion must not follow the bare name onto the survivor,
      // while the survivor's own legacy exclusion still applies under its re-claimed name.
      await snapshot.update(makeAgent(['mcp__mcp-a__search'], ['mcp-b']))
      expect(snapshot.isDisabled('mcp__docs__search')).toBe(false)
      await snapshot.update(makeAgent(['mcp__mcp-b__search'], ['mcp-b']))
      expect(snapshot.isDisabled('mcp__docs__search')).toBe(true)
    })

    // Catches the survivor still being rejected when its catalog was cold at snapshot
    // time, so no discovered identity proved it was mounted before the rebuild.
    it('binds a cold-catalog survivor under the bare name after the first mount is removed', async () => {
      mocks.listMcpTools.mockImplementation((serverId: string) => (serverId === 'mcp-a' ? [{ name: 'search' }] : []))
      const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-a', 'mcp-b']))
      expect(snapshot.mcpIdentity('mcp__docs__search')?.serverId).toBe('mcp-a')

      mocks.listMcpTools.mockReturnValue([{ name: 'search' }])
      await snapshot.update(makeAgent([], ['mcp-b']))

      expect(snapshot.mcpIdentity('mcp__docs__search')?.serverId).toBe('mcp-b')
      expect(snapshot.isDisabled('mcp__docs__search')).toBe(false)
    })
  })

  // Catches the policy claimer handing `cherry-browser` to the skipped legacy browser
  // mount, pushing the server registering under that name to a hash suffix, rejecting it.
  it('does not let the legacy browser mount claim the cherry-browser name', async () => {
    const servers: Record<string, { id: string; name: string; type: string; isActive: boolean }> = {
      'legacy-browser': { id: 'legacy-browser', name: '@cherry/browser', type: 'inMemory', isActive: true },
      'mcp-b': { id: 'mcp-b', name: 'cherry-browser', type: 'stdio', isActive: true }
    }
    mocks.findMcpServer.mockImplementation((id: string) => servers[id])
    mocks.getById.mockImplementation((id: string) => servers[id])
    mocks.listMcpTools.mockImplementation((serverId: string) =>
      serverId === 'legacy-browser' ? [{ name: 'open' }] : [{ name: 'search' }]
    )
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['legacy-browser', 'mcp-b']))

    expect(snapshot.mcpIdentity('mcp__cherry-browser__search')?.serverId).toBe('mcp-b')
    expect(snapshot.isDisabled('mcp__cherry-browser__search')).toBe(false)
    expect(accessFor(snapshot, 'mcp__cherry-browser__search')).toMatchObject({ enabled: true })
    // Registration skips the legacy browser bridge entirely; policy binds nothing for it.
    expect(snapshot.mcpIdentity('mcp__cherry-browser__open')).toBeUndefined()
  })

  // Catches a prewarm snapshot (built before discovery) denying every tool after update,
  // because boundTool required a mounted identity that never existed.
  it('binds tools discovered after a prewarm snapshot', async () => {
    mocks.listMcpTools.mockReturnValue([])
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-1']))
    expect(snapshot.mcpIdentity('mcp__server__search')).toBeUndefined()

    mocks.listMcpTools.mockReturnValue([{ name: 'search' }])
    await snapshot.update(makeAgent([], ['mcp-1']))

    expect(snapshot.mcpIdentity('mcp__server__search')?.serverId).toBe('mcp-1')
    expect(snapshot.isDisabled('mcp__server__search')).toBe(false)
  })

  // Catches a replacement server inheriting a removed mount's claimed name (and approvals)
  // through the prewarm path when the snapshot had other mounts but not that key.
  it('does not bind a replacement server to a removed mount name', async () => {
    const servers: Record<string, { id: string; name: string; isActive: boolean }> = {
      'mcp-a': { id: 'mcp-a', name: 'docs', isActive: true },
      'mcp-b': { id: 'mcp-b', name: 'docs', isActive: true },
      'mcp-c': { id: 'mcp-c', name: 'wiki', isActive: true }
    }
    mocks.findMcpServer.mockImplementation((id: string) => servers[id])
    mocks.getById.mockImplementation((id: string) => servers[id])
    // docs (mcp-a) is mounted but undiscovered; wiki's tool is known, so this is no prewarm.
    mocks.listMcpTools.mockImplementation((serverId: string) => (serverId === 'mcp-c' ? [{ name: 'search' }] : []))
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-a', 'mcp-c']))
    expect(snapshot.mcpIdentity('mcp__wiki__search')?.serverId).toBe('mcp-c')

    // mcp-a is removed and mcp-b registers under the same claimed name.
    mocks.listMcpTools.mockReturnValue([{ name: 'search' }])
    await snapshot.update(makeAgent([], ['mcp-b', 'mcp-c']))

    expect(snapshot.mcpIdentity('mcp__docs__search')).toBeUndefined()
    expect(accessFor(snapshot, 'mcp__docs__search').enabled).toBe(false)
    expect(snapshot.mcpIdentity('mcp__wiki__search')?.serverId).toBe('mcp-c')
  })

  it('resolves the runtime name Claude Code derives from the SDK server key', async () => {
    mocks.listMcpTools.mockReturnValueOnce([{ name: 'docs.search', description: 'Search docs' }])
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-1']))

    const access = () => accessFor(snapshot, 'mcp__server__docs_search')
    expect(access()).toMatchObject({ enabled: true, approval: 'auto' })
    mocks.getById.mockReturnValue({
      id: 'mcp-1',
      name: 'server',
      isActive: true,
      toolSettings: { 'docs.search': { autoApprove: false } }
    })
    expect(access()).toMatchObject({ enabled: true, approval: 'prompt' })
    mocks.getById.mockImplementation(() => {
      throw new Error('server removed')
    })
    expect(access().enabled).toBe(false)
  })

  it('does not transfer approval between names that collapse to one SDK identifier', async () => {
    mocks.listMcpTools.mockReturnValue([{ name: 'docs.search' }, { name: 'docs_search' }])
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-1']))
    expect(accessFor(snapshot, 'mcp__server__docs_search').enabled).toBe(false)
  })

  // Catches server `docs__report`/tool `list` collapsing onto server `docs`/tool
  // `report__list`: the `__`-carrying server name is claimed with a hash suffix.
  it('keeps server/tool pairs distinct across the double-underscore boundary', async () => {
    const servers: Record<string, { id: string; name: string; isActive: boolean }> = {
      'mcp-a': { id: 'mcp-a', name: 'docs', isActive: true },
      'mcp-b': { id: 'mcp-b', name: 'docs__report', isActive: true }
    }
    mocks.findMcpServer.mockImplementation((id: string) => servers[id])
    mocks.getById.mockImplementation((id: string) => servers[id])
    mocks.listMcpTools.mockImplementation((serverId: string) =>
      serverId === 'mcp-a' ? [{ name: 'report__list' }] : [{ name: 'list' }]
    )
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-a', 'mcp-b']))

    expect(accessFor(snapshot, 'mcp__docs__report__list')).toMatchObject({ enabled: true })
    expect(accessFor(snapshot, 'mcp__docs-report__list')).toMatchObject({ enabled: true })
    expect(snapshot.mcpIdentity('mcp__docs__report__list')?.serverId).toBe('mcp-a')
    expect(snapshot.mcpIdentity('mcp__docs-report__list')?.serverId).toBe('mcp-b')
  })
})
