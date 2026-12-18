import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, expect, it, vi } from 'vitest'

import { BUILTIN_MCP_CATALOG_SIZE } from '@renderer/hooks/useBuiltinMcpCatalog'
import * as fileUtils from '@renderer/utils/file'

import { useMarketplaceCounts } from '../useMarketplaceCounts'

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>
)

afterEach(() => {
  vi.restoreAllMocks()
  MockUseCacheUtils.resetMocks()
})

it('counts agents only after both catalogs load and reads skills from the cached catalog', async () => {
  MockUseCacheUtils.setCacheValue('app.path.resources', '/resources')
  MockUseCacheUtils.setPersistCacheValue('feature.marketplace.skill_catalog', [{ id: 'a' }, { id: 'b' }] as never)
  const assistants = Promise.withResolvers<string>()
  const agent = {
    id: 'planner',
    name: { en: 'Task Planner', zh: '任务规划师' },
    description: { en: 'Plan tasks', zh: '规划任务' },
    avatar: '📋',
    category: 'Tools',
    instructions: 'Plan'
  }
  const readTextFile = vi
    .spyOn(fileUtils, 'readTextFile')
    .mockImplementation(async (path) =>
      path.endsWith('/marketplace-agents.json')
        ? JSON.stringify({ schemaVersion: 1, items: [agent] })
        : assistants.promise
    )

  const { result } = renderHook(() => useMarketplaceCounts(), { wrapper })
  expect(result.current).toEqual({ skill: 2, agent: null, mcp: BUILTIN_MCP_CATALOG_SIZE })
  // The agent catalog settles first; a partial total would undercount the sidebar badge.
  await waitFor(() => expect(readTextFile).toHaveBeenCalledTimes(2))
  await act(async () => {})
  expect(result.current.agent).toBeNull()

  await act(async () => {
    assistants.resolve(JSON.stringify([{ id: 'writer', name: 'Writer' }]))
  })
  await waitFor(() => expect(result.current.agent).toBe(2))
})
