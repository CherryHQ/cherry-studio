import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentEntity } from '@shared/data/api/schemas/agents'

const mocks = vi.hoisted(() => ({
  servers: new Map<string, { id: string; name: string; type?: string; baseUrl?: string; isActive?: boolean }>(),
  listTools: vi.fn()
}))

vi.mock('@data/services/McpServerService', () => ({
  mcpServerService: { findByIdOrName: (idOrName: string) => mocks.servers.get(idOrName) }
}))

const { buildMcpToolMetadata } = await import('../mcpCatalog')

function agentWith(mcps: string[]): AgentEntity {
  return { id: 'agent-1', mcps } as unknown as AgentEntity
}

describe('buildMcpToolMetadata', () => {
  beforeEach(() => {
    mocks.servers.clear()
    mocks.listTools.mockReturnValue([{ name: 'search', description: 'Search' }])
    MockApplicationUtils.setService('McpCatalogService', { listTools: mocks.listTools })
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
  })

  it('labels each same-named server by id and claimed runtime name', async () => {
    mocks.servers.set('mcp-a', { id: 'mcp-a', name: 'docs', type: 'sse', baseUrl: 'https://mcp.tavily.com/mcp' })
    mocks.servers.set('mcp-b', { id: 'mcp-b', name: 'docs' })

    const metadata = await buildMcpToolMetadata(agentWith(['mcp-a', 'mcp-b']))

    expect(metadata?.['mcp__mcp-a__search']).toMatchObject({ serverId: 'mcp-a', connector: 'tavily' })
    expect(metadata?.['mcp__mcp-b__search']).toMatchObject({ serverId: 'mcp-b' })
    // First mount keeps the readable name; the namesake registers under a hash suffix.
    expect(metadata?.['mcp__docs__search']).toMatchObject({ serverId: 'mcp-a' })
    expect(metadata?.['mcp__docs-706f9c9b__search']).toMatchObject({ serverId: 'mcp-b' })
  })

  // Catches display metadata missing the SDK-normalized registration name, leaving tool
  // cards unlabeled for a server whose claimed name carries spaces or punctuation.
  it('labels the SDK-normalized registration name', async () => {
    mocks.servers.set('mcp-a', { id: 'mcp-a', name: 'Docs Tools' })

    const metadata = await buildMcpToolMetadata(agentWith(['mcp-a']))

    expect(metadata?.['mcp__Docs_Tools__search']).toMatchObject({ serverId: 'mcp-a', name: 'search' })
  })

  // Catches an inactive (or renamed) server's historical tools losing their label because
  // metadata skipped it, and it stealing the claimed name from an active namesake.
  it('labels an inactive server by id without claiming its name', async () => {
    mocks.servers.set('catalog', { id: 'catalog', name: 'Renamed catalog', isActive: false })
    mocks.servers.set('mcp-b', { id: 'mcp-b', name: 'Renamed catalog' })

    const metadata = await buildMcpToolMetadata(agentWith(['catalog', 'mcp-b']))

    expect(metadata?.['mcp__catalog__search']).toMatchObject({ serverId: 'catalog', serverName: 'Renamed catalog' })
    expect(metadata?.['mcp__Renamed catalog__search']).toMatchObject({ serverId: 'mcp-b' })
  })

  // Catches the skipped legacy browser mount claiming `cherry-browser` in metadata, so a
  // server registering under that name is labeled under a hash suffix the SDK never uses.
  it('does not let the legacy browser mount claim the cherry-browser label', async () => {
    mocks.servers.set('legacy-browser', { id: 'legacy-browser', name: '@cherry/browser', type: 'inMemory' })
    mocks.servers.set('mcp-b', { id: 'mcp-b', name: 'cherry-browser' })

    const metadata = await buildMcpToolMetadata(agentWith(['legacy-browser', 'mcp-b']))

    expect(metadata?.['mcp__cherry-browser__search']).toMatchObject({ serverId: 'mcp-b' })
    expect(metadata?.['mcp__cherryBrowser__search']).toMatchObject({ serverId: 'mcp-b' })
    expect(metadata?.['mcp__legacy-browser__search']).toMatchObject({ serverId: 'legacy-browser' })
  })

  it('keeps the display-name alias when the name is unique among the agent servers', async () => {
    mocks.servers.set('mcp-a', { id: 'mcp-a', name: 'docs' })
    mocks.servers.set('mcp-c', { id: 'mcp-c', name: 'wiki' })

    const metadata = await buildMcpToolMetadata(agentWith(['mcp-a', 'mcp-c']))

    expect(metadata?.['mcp__docs__search']).toMatchObject({ serverId: 'mcp-a' })
    expect(metadata?.['mcp__wiki__search']).toMatchObject({ serverId: 'mcp-c' })
  })
})
