import { MockApplicationUtils } from '@test-mocks/main/application'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { LEGACY_DSH_TOOL_PREFIX } from '@shared/ai/retiredAgentRuntime'

import { legacyDisabledToolId, resolvePiDisabledTools } from './legacyToolPolicy'
import { buildPiMcpToolName, isPiToolDisabled } from './piMcpExtension'

describe('legacyToolPolicy (retired DSH disabled MCP tools)', () => {
  const listTools = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    MockApplicationUtils.setService('McpCatalogService', { listTools })
  })

  it('maps legacy-dsh MCP restrictions onto Pi Durable tool names and blocks execution', () => {
    listTools.mockImplementation((serverId: string) =>
      serverId === 'srv-1' ? [{ name: 'run_query' }, { name: 'list_tables' }] : []
    )
    const legacyId = legacyDisabledToolId('analytics', 'run_query')
    const disabled = resolvePiDisabledTools([legacyId], {
      mcpServerSnapshots: new Map([['analytics', { id: 'srv-1', name: 'Analytics' } as any]])
    })

    const piName = buildPiMcpToolName('srv-1', 'run_query')
    expect(disabled.has(piName)).toBe(true)
    expect(isPiToolDisabled(disabled, piName, { serverId: 'srv-1', serverName: 'Analytics', name: 'run_query' })).toBe(
      true
    )
    expect(
      isPiToolDisabled(disabled, buildPiMcpToolName('srv-1', 'list_tables'), {
        serverId: 'srv-1',
        serverName: 'Analytics',
        name: 'list_tables'
      })
    ).toBe(false)
  })

  it('fails closed when a legacy-dsh tool restriction cannot be unambiguously resolved', () => {
    listTools.mockReturnValue([{ name: 'run_query' }])

    // Completely unknown server/tool
    expect(() =>
      resolvePiDisabledTools([`${LEGACY_DSH_TOOL_PREFIX}mcp__missing__secret_tool`], {
        mcpServerSnapshots: new Map()
      })
    ).toThrow()

    // Ambiguous display-name alias across two servers
    const ambiguousAlias = legacyDisabledToolId('SharedName', 'run_query')
    expect(() =>
      resolvePiDisabledTools([ambiguousAlias], {
        mcpServerSnapshots: new Map([
          ['ns-1', { id: 'srv-1', name: 'SharedName' } as any],
          ['ns-2', { id: 'srv-2', name: 'SharedName' } as any]
        ])
      })
    ).toThrow()
  })
})
