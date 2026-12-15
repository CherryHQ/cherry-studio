import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import type { MarketplaceSkill, MarketplaceSkillPage } from '@shared/types/skillMarketplace'
import { marketplaceSkillSource } from '@shared/utils/cherrySkillMarketplace'

import { useMarketplace } from '../useMarketplace'

const extensionsContextState = vi.hoisted(() => ({
  pluginsCatalog: [] as readonly PluginCatalogItem[],
  refreshPluginsCatalog: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@renderer/components/extensions/ExtensionsContext', () => ({
  useOptionalExtensionsContext: () => extensionsContextState
}))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))

const cacheKey = 'feature.marketplace.skill_catalog'
const skill: MarketplaceSkill = {
  id: 'writing',
  name: { en: 'Writing', zh: null },
  description: { en: 'Write documents', zh: null },
  domain: 'Other',
  author: '',
  version: '',
  tags: [],
  githubRepoUrl: null,
  sourceUrl: null,
  icon: null,
  packageName: null,
  packageSize: null,
  hasPackage: true,
  downloadUrl: null,
  downloads: 0,
  releaseDate: '',
  members: [],
  membersKnown: false,
  isCollection: false
}

function wrapper({ children }: { children: ReactNode }) {
  return <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
}

beforeEach(() => {
  MockUseCacheUtils.resetMocks()
  MockUseDataApiUtils.resetMocks()
  extensionsContextState.pluginsCatalog = []
  extensionsContextState.refreshPluginsCatalog.mockReset().mockResolvedValue(undefined)
  vi.mocked(ipcApi.request).mockReset()
})
afterEach(cleanup)

it('shows persisted skills immediately, refreshes them, and reuses the result with a fresh memory cache', async () => {
  MockUseCacheUtils.setPersistCacheValue(cacheKey, [skill])
  const response = Promise.withResolvers<MarketplaceSkillPage>()
  vi.mocked(ipcApi.request).mockImplementation(async (route) =>
    route === 'skill.marketplace.list' ? await response.promise : undefined
  )
  const first = renderHook(() => useMarketplace(), { wrapper })
  expect(first.result.current.catalog.data).toEqual([skill])
  expect(first.result.current.catalog.isLoading).toBe(false)
  expect(first.result.current.curatedCount).toBe(1)

  const updated = { ...skill, downloads: 25 }
  await act(async () => {
    response.resolve({ items: [updated], pagination: { offset: 0, limit: 100, total: 1, hasMore: false } })
  })
  await waitFor(() => expect(first.result.current.catalog.data).toEqual([updated]))
  expect(MockUseCacheUtils.getPersistCacheValue(cacheKey)).toEqual([updated])
  first.unmount()

  vi.mocked(ipcApi.request).mockImplementation(async (route) => {
    if (route === 'skill.marketplace.list') return new Promise<never>(() => {})
    return undefined
  })
  const reopened = renderHook(() => useMarketplace(), { wrapper })
  expect(reopened.result.current.catalog.data).toEqual([updated])
  expect(reopened.result.current.catalog.isLoading).toBe(false)
})

it('keeps the last complete catalog when refreshing fails after the first page', async () => {
  MockUseCacheUtils.setPersistCacheValue(cacheKey, [skill])
  vi.mocked(ipcApi.request).mockImplementation(async (route, input) => {
    if (route !== 'skill.marketplace.list') return undefined
    if ((input as { offset: number }).offset) throw new Error('Network unavailable')
    return {
      items: [{ ...skill, id: 'partial' }],
      pagination: { offset: 0, limit: 100, total: 101, hasMore: true }
    }
  })
  const { result } = renderHook(() => useMarketplace(), { wrapper })
  await waitFor(() => expect(result.current.catalog.error).toBeDefined())
  expect(result.current.catalog.data).toEqual([skill])
  expect(result.current.catalog.isLoading).toBe(false)
  expect(MockUseCacheUtils.getPersistCacheValue(cacheKey)).toEqual([skill])
})

it('shows initial loading without a cache and persists a successful empty catalog', async () => {
  const response = Promise.withResolvers<MarketplaceSkillPage>()
  vi.mocked(ipcApi.request).mockImplementation(async (route) =>
    route === 'skill.marketplace.list' ? await response.promise : undefined
  )
  const { result } = renderHook(() => useMarketplace(), { wrapper })
  expect(result.current.catalog.isLoading).toBe(true)
  await act(async () => {
    response.resolve({ items: [], pagination: { offset: 0, limit: 100, total: 0, hasMore: false } })
  })
  await waitFor(() => expect(result.current.catalog.data).toEqual([]))
  expect(result.current.catalog.isLoading).toBe(false)
  expect(MockUseCacheUtils.getPersistCacheValue(cacheKey)).toEqual([])
})

it('keeps a subscription catalog separate from the persisted curated catalog', async () => {
  MockUseCacheUtils.setPersistCacheValue(cacheKey, [skill])
  const subscribed = { ...skill, id: 'subscribed' }
  vi.mocked(ipcApi.request).mockImplementation(async (route) => {
    if (route === 'skill.subscription.list' || route === 'skill.subscription.refresh') {
      return { items: [subscribed], skipped: 0 }
    }
    return undefined
  })
  const { result } = renderHook(() => useMarketplace('feed'), { wrapper })
  expect(result.current.catalog.data).not.toEqual([skill])
  await waitFor(() => expect(result.current.catalog.data).toEqual([subscribed]))
  expect(MockUseCacheUtils.getPersistCacheValue(cacheKey)).toEqual([skill])
})

it('matches plugin-installed skills by sourcePluginId and uninstalls distinct owning plugins via plugin.uninstall while preserving legacy skill.uninstall', async () => {
  const bundleSkill: MarketplaceSkill = {
    ...skill,
    id: 'bundle',
    name: { en: 'Bundle', zh: null },
    isCollection: true,
    membersKnown: true,
    members: [
      { path: 'alpha', name: 'Alpha' },
      { path: 'beta', name: 'Beta' }
    ]
  }
  const legacySkill: MarketplaceSkill = {
    ...skill,
    id: 'legacy-pack',
    name: { en: 'Legacy', zh: null }
  }
  MockUseCacheUtils.setPersistCacheValue(cacheKey, [bundleSkill, legacySkill])

  const installedRows: InstalledSkill[] = [
    {
      id: 'skill-alpha',
      name: 'Alpha',
      description: null,
      folderName: 'cherryin-bundle--alpha',
      source: 'plugin',
      sourceUrl: marketplaceSkillSource('bundle', 'alpha'),
      sourcePluginId: 'cherryin-bundle',
      namespace: 'cherryin:bundle',
      author: null,
      version: '1.0.0',
      sourceTags: [],
      contentHash: 'h1',
      isGlobalEnabled: false,
      mirrorEnabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      isEnabled: false
    },
    {
      id: 'skill-beta',
      name: 'Beta',
      description: null,
      folderName: 'cherryin-bundle--beta',
      source: 'plugin',
      sourceUrl: marketplaceSkillSource('bundle', 'beta'),
      sourcePluginId: 'cherryin-bundle',
      namespace: 'cherryin:bundle',
      author: null,
      version: '1.0.0',
      sourceTags: [],
      contentHash: 'h2',
      isGlobalEnabled: false,
      mirrorEnabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      isEnabled: false
    },
    {
      id: 'skill-legacy',
      name: 'Legacy',
      description: null,
      folderName: 'legacy-pack',
      source: 'marketplace',
      sourceUrl: marketplaceSkillSource('legacy-pack', ''),
      sourcePluginId: null,
      namespace: 'cherryin:legacy-pack',
      author: null,
      version: '1.0.0',
      sourceTags: [],
      contentHash: 'h3',
      isGlobalEnabled: false,
      mirrorEnabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      isEnabled: false
    }
  ]
  MockUseDataApiUtils.mockQueryData('/skills', installedRows)

  vi.mocked(ipcApi.request).mockImplementation(async (route) => {
    if (route === 'skill.marketplace.list') {
      return {
        items: [bundleSkill, legacySkill],
        pagination: { offset: 0, limit: 100, total: 2, hasMore: false }
      }
    }
    if (route === 'plugin.uninstall') return undefined
    if (route === 'skill.uninstall') return { success: true, data: undefined }
    return undefined
  })

  const { result } = renderHook(() => useMarketplace(null, false), { wrapper })
  expect(result.current.installedMembers(bundleSkill)).toHaveLength(2)
  expect(result.current.installedMembers(legacySkill)).toHaveLength(1)

  await act(async () => {
    expect(await result.current.mutateSkill(bundleSkill, 'uninstall')).toBe(true)
    expect(await result.current.mutateSkill(legacySkill, 'uninstall')).toBe(true)
  })

  const pluginUninstallCalls = vi.mocked(ipcApi.request).mock.calls.filter(([route]) => route === 'plugin.uninstall')
  const skillUninstallCalls = vi.mocked(ipcApi.request).mock.calls.filter(([route]) => route === 'skill.uninstall')
  expect(pluginUninstallCalls).toEqual([['plugin.uninstall', { pluginId: 'cherryin-bundle' }]])
  expect(skillUninstallCalls).toEqual([['skill.uninstall', { skillId: 'skill-legacy' }]])
})

it('retains installed state and supports uninstall for 0-skill MCP-only GitHub plugins across catalog refresh', async () => {
  const mcpOnlyPluginItem: MarketplaceSkill = {
    ...skill,
    id: 'claude-mkt:mcp-only',
    name: { en: 'mcp-only', zh: null },
    isCollection: true,
    membersKnown: true,
    members: [{ path: '', name: 'mcp-only' }],
    subscription: {
      sourceId: 'claude-mkt',
      kind: 'github',
      url: 'https://github.com/acme/mcp-pack/tree/main/plugins/mcp-only'
    }
  }
  extensionsContextState.pluginsCatalog = [
    {
      id: 'mcp-only-plugin',
      version: '1.0.0',
      builtin: false,
      installState: 'installed-enabled',
      runtimeState: 'active',
      generation: 1,
      source: 'remote',
      sourceUrl: 'https://github.com/acme/mcp-pack/tree/main/plugins/mcp-only',
      display: { displayName: 'mcp-only' },
      skills: [],
      mcpServers: [
        {
          key: 'docs',
          name: 'docs',
          type: 'streamableHttp',
          baseUrl: 'https://docs.example/mcp',
          sourceFile: 'mcp.json'
        }
      ]
    },
    {
      id: 'builtin-mcp-plugin',
      version: '1.0.0',
      builtin: true,
      installState: 'installed-enabled',
      runtimeState: 'active',
      generation: 1,
      source: 'builtin',
      sourceUrl: 'https://github.com/acme/builtin-pack',
      display: { displayName: 'builtin-mcp' },
      skills: [],
      mcpServers: [
        {
          key: 'builtin-docs',
          name: 'builtin-docs',
          type: 'streamableHttp',
          baseUrl: 'https://builtin.example/mcp',
          sourceFile: 'mcp.json'
        }
      ]
    }
  ]

  vi.mocked(ipcApi.request).mockImplementation(async (route) => {
    if (route === 'skill.subscription.list' || route === 'skill.subscription.refresh') {
      return { items: [mcpOnlyPluginItem], skipped: 0 }
    }
    if (route === 'plugin.uninstall') return undefined
    return undefined
  })

  const { result } = renderHook(() => useMarketplace('claude-mkt'), { wrapper })
  await waitFor(() => expect(result.current.catalog.data).toEqual([mcpOnlyPluginItem]))
  expect(result.current.isGithubPluginPackage(mcpOnlyPluginItem)).toBe(true)
  expect(result.current.isInstalled(mcpOnlyPluginItem)).toBe(true)
  expect(result.current.uninstallPlugin(mcpOnlyPluginItem)?.id).toBe('mcp-only-plugin')
  expect(
    result.current.uninstallPlugin({
      ...mcpOnlyPluginItem,
      id: 'claude-mkt:builtin',
      subscription: { sourceId: 'claude-mkt', kind: 'github', url: 'https://github.com/acme/builtin-pack' }
    })
  ).toBeUndefined()

  await act(async () => {
    expect(await result.current.mutateSkill(mcpOnlyPluginItem, 'uninstall')).toBe(true)
  })
  expect(ipcApi.request).toHaveBeenCalledWith('plugin.uninstall', { pluginId: 'mcp-only-plugin' })
  expect(extensionsContextState.refreshPluginsCatalog).toHaveBeenCalled()
})
