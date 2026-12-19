import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, expect, it, vi } from 'vitest'

import type { McpServer } from '@shared/data/types/mcpServer'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

import { useBuiltinMcpCatalog } from '../useBuiltinMcpCatalog'

const servers = vi.hoisted(() => ({ items: [] as McpServer[] }))

vi.mock('../useMcpServer', () => ({
  useMcpServers: () => ({ mcpServers: servers.items, isLoading: false, error: undefined, refetch: vi.fn() })
}))
vi.mock('@data/hooks/useDataApi', () => ({ useMutation: () => ({ trigger: vi.fn() }) }))

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>
)

afterEach(() => {
  vi.restoreAllMocks()
  servers.items = []
})

const calendar = BuiltinMcpServerNames.appleCalendar

function answerUnsupported(names: string[]) {
  return vi.spyOn(window.api.ipcApi, 'request').mockImplementation(async (route) => {
    if (route !== 'mcp.preset.list_unsupported') throw new Error(`Unexpected route: ${route}`)
    return { ok: true, data: names }
  })
}

it('features Apple Calendar only where it can run', async () => {
  answerUnsupported([])
  const supported = renderHook(() => useBuiltinMcpCatalog(), { wrapper })
  await waitFor(() => expect(supported.result.current.featured.map((preset) => preset.name)).toContain(calendar))
  supported.unmount()

  answerUnsupported([calendar])
  const unsupported = renderHook(() => useBuiltinMcpCatalog(), { wrapper })
  await waitFor(() => expect(unsupported.result.current.presets.map((preset) => preset.name)).not.toContain(calendar))
  expect(unsupported.result.current.featured.map((preset) => preset.name)).not.toContain(calendar)
})

it('drops the presets and installed rows of builtin servers this machine cannot run', async () => {
  const installed: McpServer = { id: 'calendar', name: calendar, installSource: 'builtin', isActive: true }
  const custom: McpServer = { id: 'custom', name: 'custom', installSource: 'manual', isActive: true }
  servers.items = [installed, custom]
  vi.spyOn(window.api.ipcApi, 'request').mockImplementation(async (route) => {
    if (route !== 'mcp.preset.list_unsupported') throw new Error(`Unexpected route: ${route}`)
    return { ok: true, data: [calendar] }
  })

  const { result } = renderHook(() => useBuiltinMcpCatalog(), { wrapper })

  await waitFor(() => expect(result.current.presets.map((preset) => preset.name)).not.toContain(calendar))
  expect(result.current.presets.length).toBeGreaterThan(0)
  expect(result.current.mcpServers).toEqual([custom])
})
