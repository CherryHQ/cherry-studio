import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { PluginsCatalogStatus } from '@renderer/components/extensions/ExtensionsContext'
import { ipcApi } from '@renderer/ipc'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import type { MarketplaceSkill, MarketplaceSkillPage } from '@shared/types/skillMarketplace'
import { marketplaceSkillSource } from '@shared/utils/cherrySkillMarketplace'

import { useMarketplace } from '../useMarketplace'

const extensionsContextState = vi.hoisted(() => ({
  pluginsCatalog: [] as readonly PluginCatalogItem[],
  pluginsCatalogStatus: 'ready' as PluginsCatalogStatus,
  pluginsCatalogError: null as Error | null,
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
  extensionsContextState.pluginsCatalogStatus = 'ready'
  extensionsContextState.pluginsCatalogError = null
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

it('shows a cold first page before completion without persisting partial results', async () => {
  const last = Promise.withResolvers<MarketplaceSkillPage>()
  vi.mocked(ipcApi.request).mockImplementation(async (route, input) => {
    if (route !== 'skill.marketplace.list') return undefined
    if ((input as { offset: number }).offset) return last.promise
    return { items: [skill], pagination: { offset: 0, limit: 100, total: 101, hasMore: true } }
  })
  const { result } = renderHook(() => useMarketplace(), { wrapper })
  await waitFor(() => expect(result.current.catalog.data).toEqual([skill]))
  expect(MockUseCacheUtils.getPersistCacheValue(cacheKey)).toBeFalsy()
  const next = { ...skill, id: 'next' }
  await act(async () =>
    last.resolve({ items: [next], pagination: { offset: 100, limit: 100, total: 101, hasMore: false } })
  )
  await waitFor(() => expect(MockUseCacheUtils.getPersistCacheValue(cacheKey)).toEqual([skill, next]))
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
  extensionsContextState.pluginsCatalog = [
    {
      id: 'cherryin-bundle',
      version: '1.0.0',
      builtin: false,
      installState: 'installed-enabled',
      runtimeState: 'active',
      generation: 1,
      source: 'remote',
      manifestSource: 'SKILL.md',
      display: { displayName: 'Bundle' },
      skills: [
        { id: 'skill-alpha', name: 'Alpha', relativeDir: 'alpha' },
        { id: 'skill-beta', name: 'Beta', relativeDir: 'beta' }
      ],
      mcpServers: []
    }
  ]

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
  const plan = result.current.getUninstallPlan(mcpOnlyPluginItem)
  expect(plan.ownershipUnresolved).toBe(false)
  expect(plan.pluginIds).toEqual(['mcp-only-plugin'])
  expect(plan.truePlugins.map((plugin) => plugin.id)).toEqual(['mcp-only-plugin'])
  expect(
    result.current.getUninstallPlan({
      ...mcpOnlyPluginItem,
      id: 'claude-mkt:builtin',
      subscription: { sourceId: 'claude-mkt', kind: 'github', url: 'https://github.com/acme/builtin-pack' }
    }).truePlugins
  ).toEqual([])

  await act(async () => {
    expect(await result.current.mutateSkill(mcpOnlyPluginItem, 'uninstall', plan)).toBe(true)
  })
  expect(ipcApi.request).toHaveBeenCalledWith('plugin.uninstall', { pluginId: 'mcp-only-plugin' })
  expect(extensionsContextState.refreshPluginsCatalog).toHaveBeenCalled()
})

it('collects all plugins sharing a GitHub URL in the uninstall plan and only uninstalls the confirmed plan', async () => {
  const sharedUrl = 'https://github.com/acme/shared-repo'
  const entry: MarketplaceSkill = {
    ...skill,
    id: 'claude-mkt:shared',
    name: { en: 'Shared Repo', zh: null },
    isCollection: false,
    membersKnown: true,
    members: [{ path: '', name: 'Helper' }],
    subscription: { sourceId: 'claude-mkt', kind: 'github', url: sharedUrl }
  }
  const pluginA: PluginCatalogItem = {
    id: 'plugin-a',
    version: '1.0.0',
    builtin: false,
    installState: 'installed-enabled',
    runtimeState: 'active',
    generation: 1,
    source: 'remote',
    sourceUrl: sharedUrl,
    manifestSource: 'plugin.json',
    display: { displayName: 'Plugin A' },
    skills: [{ id: 'skill-a', name: 'Helper', relativeDir: '' }],
    mcpServers: [
      { key: 'mcp-a', name: 'mcp-a', type: 'stdio', command: 'node', args: ['a.js'], sourceFile: 'mcp.json' }
    ]
  }
  const pluginB: PluginCatalogItem = {
    id: 'plugin-b',
    version: '2.0.0',
    builtin: false,
    installState: 'installed-enabled',
    runtimeState: 'active',
    generation: 1,
    source: 'remote',
    sourceUrl: sharedUrl,
    manifestSource: 'plugin.json',
    display: { displayName: 'Plugin B' },
    skills: [],
    mcpServers: [
      { key: 'mcp-b', name: 'mcp-b', type: 'stdio', command: 'node', args: ['b.js'], sourceFile: 'mcp.json' }
    ]
  }

  MockUseDataApiUtils.mockQueryData('/skills', [
    {
      id: 'skill-a',
      name: 'Helper',
      description: null,
      folderName: 'plugin-a--helper',
      source: 'plugin',
      sourceUrl: sharedUrl,
      sourcePluginId: 'plugin-a',
      namespace: null,
      author: null,
      version: '1.0.0',
      sourceTags: [],
      contentHash: 'ha',
      isGlobalEnabled: false,
      mirrorEnabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      isEnabled: false
    } satisfies InstalledSkill
  ])
  extensionsContextState.pluginsCatalog = [pluginA]
  vi.mocked(ipcApi.request).mockImplementation(async (route) => {
    if (route === 'skill.subscription.list' || route === 'skill.subscription.refresh') {
      return { items: [entry], skipped: 0 }
    }
    return undefined
  })

  const { result, rerender } = renderHook(() => useMarketplace('claude-mkt'), { wrapper })
  await waitFor(() => expect(result.current.catalog.data).toEqual([entry]))
  expect(result.current.installedMembers(entry).map((member) => member.skillId)).toEqual(['skill-a'])
  const confirmedOnlyA = result.current.getUninstallPlan(entry)
  expect(confirmedOnlyA.pluginIds).toEqual(['plugin-a'])

  // Even if plugin-b later joins the same URL, executing `confirmedOnlyA` removes ONLY `plugin-a`.
  extensionsContextState.pluginsCatalog = [pluginA, pluginB]
  rerender()
  const fullPlan = result.current.getUninstallPlan(entry)
  expect(fullPlan.pluginIds).toEqual(['plugin-a', 'plugin-b'])
  expect(fullPlan.truePlugins.map((plugin) => plugin.id)).toEqual(['plugin-a', 'plugin-b'])

  await act(async () => {
    expect(await result.current.mutateSkill(entry, 'uninstall', confirmedOnlyA)).toBe(true)
  })
  expect(vi.mocked(ipcApi.request).mock.calls.filter(([route]) => route === 'plugin.uninstall')).toEqual([
    ['plugin.uninstall', { pluginId: 'plugin-a' }]
  ])

  vi.mocked(ipcApi.request).mockClear()
  await act(async () => {
    expect(await result.current.mutateSkill(entry, 'uninstall', fullPlan)).toBe(true)
  })
  expect(vi.mocked(ipcApi.request).mock.calls.filter(([route]) => route === 'plugin.uninstall')).toEqual([
    ['plugin.uninstall', { pluginId: 'plugin-a' }],
    ['plugin.uninstall', { pluginId: 'plugin-b' }]
  ])
})

it('blocks uninstall when plugin ownership is unresolved due to loading, errored, or missing catalog entries', async () => {
  const pkgUrl = 'https://github.com/acme/owned-pkg'
  const entry: MarketplaceSkill = {
    ...skill,
    id: 'claude-mkt:owned',
    name: { en: 'Owned Skill', zh: null },
    isCollection: false,
    membersKnown: true,
    members: [{ path: '', name: 'Owned Skill' }],
    subscription: { sourceId: 'claude-mkt', kind: 'github', url: pkgUrl }
  }
  MockUseDataApiUtils.mockQueryData('/skills', [
    {
      id: 'skill-owned',
      name: 'Owned Skill',
      description: null,
      folderName: 'owned-plugin--owned-skill',
      source: 'plugin',
      sourceUrl: pkgUrl,
      sourcePluginId: 'owned-plugin',
      namespace: null,
      author: null,
      version: '1.0.0',
      sourceTags: [],
      contentHash: 'ho',
      isGlobalEnabled: false,
      mirrorEnabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      isEnabled: false
    } satisfies InstalledSkill
  ])
  vi.mocked(ipcApi.request).mockImplementation(async (route) => {
    if (route === 'skill.subscription.list' || route === 'skill.subscription.refresh') {
      return { items: [entry], skipped: 0 }
    }
    return undefined
  })

  extensionsContextState.pluginsCatalogStatus = 'loading'
  const { result, rerender } = renderHook(() => useMarketplace('claude-mkt'), { wrapper })
  await waitFor(() => expect(result.current.catalog.data).toEqual([entry]))
  expect(result.current.getUninstallPlan(entry).ownershipUnresolved).toBe(true)
  await act(async () => {
    expect(await result.current.mutateSkill(entry, 'uninstall')).toBe(false)
  })

  extensionsContextState.pluginsCatalogStatus = 'error'
  extensionsContextState.pluginsCatalogError = new Error('catalog failed')
  rerender()
  expect(result.current.getUninstallPlan(entry).ownershipUnresolved).toBe(true)
  await act(async () => {
    expect(await result.current.mutateSkill(entry, 'uninstall')).toBe(false)
  })

  extensionsContextState.pluginsCatalogStatus = 'ready'
  extensionsContextState.pluginsCatalogError = null
  extensionsContextState.pluginsCatalog = []
  rerender()
  const missingPlan = result.current.getUninstallPlan(entry)
  expect(missingPlan.ownershipUnresolved).toBe(true)
  expect(missingPlan.unresolvedPluginIds).toEqual(['owned-plugin'])
  await act(async () => {
    expect(await result.current.mutateSkill(entry, 'uninstall')).toBe(false)
  })

  expect(
    vi
      .mocked(ipcApi.request)
      .mock.calls.filter(([route]) => route === 'plugin.uninstall' || route === 'skill.uninstall')
  ).toEqual([])
})

it('resolves installedMembers accurately via indexed lookups when membersKnown is false', () => {
  const feedUrl = 'https://example.com/team-feed.json'
  const unknownCurated: MarketplaceSkill = {
    ...skill,
    id: 'curated-pack',
    membersKnown: false,
    members: []
  }
  const unknownSub: MarketplaceSkill = {
    ...skill,
    id: 'sub-pack',
    membersKnown: false,
    members: [],
    subscription: { sourceId: 'team', url: feedUrl, kind: 'zip' }
  }
  const unrelatedSub: MarketplaceSkill = {
    ...skill,
    id: 'other-sub-pack',
    membersKnown: false,
    members: [],
    subscription: { sourceId: 'other', url: 'https://example.com/other.json', kind: 'zip' }
  }

  const installedRows: InstalledSkill[] = [
    ...Array.from({ length: 20 }, (_, i) => ({
      id: `noise-${i}`,
      name: `Noise ${i}`,
      description: null,
      folderName: `noise-${i}`,
      source: 'plugin' as const,
      sourceUrl: `https://example.com/noise/${i}`,
      sourcePluginId: `noise-plugin-${i}`,
      namespace: `noise:ns-${i}`,
      author: null,
      version: '1.0.0',
      sourceTags: [],
      contentHash: `hn-${i}`,
      isGlobalEnabled: true,
      mirrorEnabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      isEnabled: false
    })),
    {
      id: 'curated-member-1',
      name: 'Curated One',
      description: null,
      folderName: 'cherryin-curated-pack--one',
      source: 'plugin',
      sourceUrl: marketplaceSkillSource('curated-pack', 'one'),
      sourcePluginId: 'cherryin-curated-pack',
      namespace: 'cherryin:curated-pack',
      author: null,
      version: '1.0.0',
      sourceTags: [],
      contentHash: 'hc1',
      isGlobalEnabled: true,
      mirrorEnabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      isEnabled: false
    },
    {
      id: 'sub-member-1',
      name: 'Sub One',
      description: null,
      folderName: 'sub-one',
      source: 'plugin',
      sourceUrl: `${feedUrl}#skills%2Fsub-one`,
      sourcePluginId: 'sub-plugin',
      namespace: 'sub:team',
      author: null,
      version: '1.0.0',
      sourceTags: [],
      contentHash: 'hs1',
      isGlobalEnabled: true,
      mirrorEnabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      isEnabled: false
    }
  ]

  MockUseDataApiUtils.mockQueryData('/skills', installedRows)
  const { result } = renderHook(() => useMarketplace(null, false), { wrapper })

  expect(result.current.installedMembers(unknownCurated)).toEqual([
    { path: 'one', name: 'Curated One', skillId: 'curated-member-1', sourcePluginId: 'cherryin-curated-pack' }
  ])
  expect(result.current.installedMembers(unknownSub)).toEqual([
    { path: 'skills/sub-one', name: 'Sub One', skillId: 'sub-member-1', sourcePluginId: 'sub-plugin' }
  ])
  expect(result.current.installedMembers(unrelatedSub)).toEqual([])
})
