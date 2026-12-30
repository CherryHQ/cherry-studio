import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import type { McpServer } from '@shared/data/types/mcpServer'

import { useMcpServer, useMcpServers } from '../useMcpServer'

vi.unmock('@data/hooks/useDataApi')

beforeEach(() => MockDataApiUtils.resetMocks())

it('keeps a revisited detail in sync with the list when its parent changes while it is unmounted', async () => {
  const managed: McpServer = {
    id: 'managed',
    name: 'Managed MCP',
    type: 'stdio',
    command: 'node',
    installSource: 'plugin',
    sourcePluginId: 'demo',
    sourcePluginEnabled: true,
    isActive: false
  }
  const setServer = (server: McpServer) =>
    vi.mocked(dataApiService.get).mockImplementation(async (_path, options) => {
      const rows = [{ ...managed, id: 'other' }, server]
      const id = (options?.query as { id?: string } | undefined)?.id
      const items = id ? rows.filter((row) => row.id === id) : rows
      return { items, total: items.length, page: 1 } as never
    })
  setServer(managed)
  const cache = new Map()
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(SWRConfig, { value: { provider: () => cache } }, children)

  const list = renderHook(() => useMcpServers(), { wrapper })
  await waitFor(() => expect(list.result.current.mcpServers[1]?.sourcePluginEnabled).toBe(true))
  const visited = renderHook(() => useMcpServer(managed.id), { wrapper })
  await waitFor(() => expect(visited.result.current.server?.id).toBe(managed.id))
  visited.unmount()

  const changeParent = async (enabled: boolean) => {
    setServer({ ...managed, sourcePluginEnabled: enabled })
    act(() => {
      MockDataApiUtils.emitDataChange([
        { endpoint: '/mcp-servers', kind: 'membership', entityIds: [managed.id] },
        { endpoint: '/mcp-servers', kind: 'projection', entityIds: [managed.id] },
        { endpoint: '/mcp-servers/:id', entityIds: [managed.id] }
      ])
    })
    await waitFor(() => expect(list.result.current.mcpServers[1]?.sourcePluginEnabled).toBe(enabled))
  }
  await changeParent(false)
  const detail = renderHook(() => useMcpServer(managed.id), { wrapper })
  expect(detail.result.current.server).toMatchObject({ sourcePluginEnabled: false, isActive: false })
  detail.unmount()

  await changeParent(true)
  const reopened = renderHook(() => useMcpServer(managed.id), { wrapper })
  expect(reopened.result.current.server).toMatchObject({ sourcePluginEnabled: true, isActive: false })

  setServer({ ...managed, isActive: true })
  act(() => {
    MockDataApiUtils.emitDataChange([{ endpoint: '/mcp-servers/:id', entityIds: [managed.id] }])
  })
  await waitFor(() => expect(reopened.result.current.server?.isActive).toBe(true))
})
