import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { PluginsCatalogStatus } from '@renderer/components/extensions/ExtensionsContext'
import { ipcApi } from '@renderer/ipc'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'
import { type PluginCatalogItem, pluginInstallSourceInputSchema } from '@shared/ipc/schemas/plugin'
import type { MarketplaceSkill } from '@shared/types/skillMarketplace'

import { MarketplaceSkillDialog } from '../MarketplaceSkillDialog'
import { MarketplaceSkills } from '../MarketplaceSkills'
import { useMarketplace } from '../useMarketplace'

const extensionsContextState = vi.hoisted(() => ({
  pluginsCatalog: [] as readonly PluginCatalogItem[],
  pluginsCatalogStatus: 'ready' as PluginsCatalogStatus,
  pluginsCatalogError: null as Error | null,
  refreshPluginsCatalog: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@renderer/components/extensions/ExtensionsContext', () => ({
  useOptionalExtensionsContext: () => extensionsContextState
}))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))

const skill: MarketplaceSkill = {
  id: 'writing',
  name: { en: 'Writing', zh: null },
  description: { en: 'Short summary', zh: null },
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

beforeEach(async () => {
  await i18next.changeLanguage('en-us')
  MockUseCacheUtils.resetMocks()
  MockUseDataApiUtils.resetMocks()
  extensionsContextState.pluginsCatalog = []
  extensionsContextState.pluginsCatalogStatus = 'ready'
  extensionsContextState.pluginsCatalogError = null
  extensionsContextState.refreshPluginsCatalog.mockReset().mockResolvedValue(undefined)
  vi.mocked(ipcApi.request).mockReset()
})
afterEach(cleanup)

it.each([
  { en: 'Detailed usage instructions', zh: null },
  { en: '', zh: '详细使用说明' }
])('shows a curated skill long description using the available language', async (longDescription) => {
  vi.mocked(ipcApi.request).mockResolvedValue({ ...skill, longDescription })
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <MarketplaceSkillDialog
        skill={skill}
        open
        onOpenChange={() => {}}
        onReturnFocus={() => {}}
        installedCount={0}
        installing={false}
        installedLoading={false}
        failures={[]}
        onInstall={() => {}}
      />
    </SWRConfig>
  )

  expect(await screen.findByText(longDescription.en || longDescription.zh!)).toBeVisible()
})

it('expands a collection description independently from the selected install paths', async () => {
  const user = userEvent.setup()
  const onInstall = vi.fn()
  const item = {
    ...skill,
    isCollection: true,
    membersKnown: true,
    members: [
      { name: 'One', path: 'a', description: 'First tool' },
      { name: 'Two', path: 'b' }
    ],
    longDescription: skill.description
  }
  vi.mocked(ipcApi.request).mockResolvedValue(item)
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <MarketplaceSkillDialog
        skill={item}
        open
        onOpenChange={() => {}}
        onReturnFocus={() => {}}
        installedCount={0}
        installing={false}
        installedLoading={false}
        failures={[]}
        onInstall={onInstall}
      />
    </SWRConfig>
  )
  await user.click(await screen.findByRole('button', { name: 'One' }))
  expect(screen.getByText('First tool')).toBeVisible()
  expect(screen.getByRole('button', { name: /Install now/ })).toBeDisabled()
  await user.type(screen.getByRole('searchbox'), 'One')
  await user.click(screen.getByRole('button', { name: 'Select All' }))
  await user.clear(screen.getByRole('searchbox'))
  expect(screen.getByRole('checkbox', { name: 'Two' })).not.toBeChecked()
  await user.click(screen.getByRole('button', { name: /Install now/ }))
  expect(onInstall).toHaveBeenCalledWith(expect.objectContaining({ id: item.id }), ['a'])
})

it('can uninstall local members while the refreshed remote ZIP manifest is unknown', async () => {
  const user = userEvent.setup()
  const subscribed: MarketplaceSkill = {
    ...skill,
    subscription: { sourceId: 'feed', url: 'https://example.com/writing.zip', kind: 'zip' }
  }
  const mutateSkill = vi.fn().mockResolvedValue(true)
  const market = {
    catalog: { data: [subscribed], isLoading: false },
    installed: { loading: false, error: null },
    installedCount: () => 1,
    installedMembers: () => [{ path: '', name: 'Writing', skillId: 'installed-writing' }],
    mutating: new Set<string>(),
    failures: {},
    skipped: 0,
    mutateSkill
  } as unknown as ReturnType<typeof useMarketplace>
  render(<MarketplaceSkills market={market} query="" active />)

  expect(screen.getByRole('button', { name: 'Install: Writing' })).toBeEnabled()
  await user.click(screen.getByRole('button', { name: 'Uninstall: Writing' }))
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' }))

  await waitFor(() =>
    expect(mutateSkill).toHaveBeenCalledWith(
      subscribed,
      'uninstall',
      expect.objectContaining({
        standaloneSkills: [expect.objectContaining({ skillId: 'installed-writing' })],
        ownershipUnresolved: false
      })
    )
  )
})

it.each([true, false])('reviews GitHub packages (explicit ref: %s)', async (preserveGithubRef) => {
  const user = userEvent.setup()
  const githubPlugin: MarketplaceSkill = {
    ...skill,
    id: 'claude-mkt:gh-plug',
    name: { en: 'Code Review Plugin', zh: null },
    isCollection: true,
    membersKnown: true,
    members: [{ path: '', name: 'Code Review Plugin' }],
    subscription: {
      sourceId: 'claude-mkt',
      kind: 'github',
      url: 'https://github.com/anthropics/claude-plugins/tree/main/plugins/code-review',
      ...(preserveGithubRef ? { preserveGithubRef: true } : {})
    }
  }
  const previewPayload = {
    previewId: 'prev-mkt-1',
    pluginId: 'code-review',
    name: 'Code Review Plugin',
    version: '1.0.0',
    digest: 'sha256:review',
    source: 'remote',
    sourceUrl: githubPlugin.subscription!.url,
    manifestSource: 'plugin.json',
    isUpgrade: false,
    existingVersion: null,
    display: { displayName: 'Code Review Plugin' },
    skills: [],
    mcpServers: [
      {
        key: 'review-mcp',
        name: 'review-mcp',
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@acme/review-mcp'],
        sourceFile: 'mcp.json'
      }
    ],
    diagnostics: []
  }
  const confirmedPlugin = {
    id: 'code-review',
    version: '1.0.0',
    builtin: false,
    installState: 'installed-enabled',
    runtimeState: 'active',
    generation: 1,
    source: 'remote',
    sourceUrl: githubPlugin.subscription!.url,
    display: { displayName: 'Code Review Plugin' },
    skills: [],
    mcpServers: previewPayload.mcpServers
  }
  vi.mocked(ipcApi.request).mockImplementation(async (route, input) => {
    if (route === 'plugin.install.preview') {
      pluginInstallSourceInputSchema.parse(input)
      return previewPayload
    }
    if (route === 'plugin.install.confirm') return confirmedPlugin
    return undefined
  })

  const completePluginInstall = vi.fn().mockResolvedValue(undefined)
  const mutateSkill = vi.fn().mockResolvedValue(true)
  let installed = false
  const buildMarket = () =>
    ({
      catalog: { data: [githubPlugin], isLoading: false },
      installed: { loading: false, error: null },
      installedCount: () => 0,
      installedMembers: () => [],
      isGithubPluginPackage: () => true,
      isInstalled: () => installed,
      mutating: new Set<string>(),
      failures: {},
      skipped: 0,
      mutateSkill,
      completePluginInstall
    }) as unknown as ReturnType<typeof useMarketplace>

  const view = render(<MarketplaceSkills market={buildMarket()} query="" active />)

  await user.click(screen.getByRole('button', { name: 'Install: Code Review Plugin' }))
  await waitFor(() => {
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.install.preview', {
      kind: 'url',
      target: githubPlugin.subscription!.url,
      ...(preserveGithubRef ? { preserveGithubRef: true } : {})
    })
  })
  expect(ipcApi.request).not.toHaveBeenCalledWith('plugin.install.confirm', expect.anything())

  const reviewDialog = await screen.findByTestId('plugin-install-review-dialog')
  expect(within(reviewDialog).getByText('npx -y @acme/review-mcp')).toBeVisible()
  await user.click(within(reviewDialog).getByRole('button', { name: 'Cancel' }))
  await waitFor(() => {
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.install.cancel', { previewId: 'prev-mkt-1' })
  })
  expect(ipcApi.request).not.toHaveBeenCalledWith('plugin.install.confirm', expect.anything())

  await user.click(screen.getByRole('button', { name: 'Install: Code Review Plugin' }))
  const secondDialog = await screen.findByTestId('plugin-install-review-dialog')
  await user.click(within(secondDialog).getByRole('button', { name: 'Install' }))
  await waitFor(() => {
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.install.confirm', { previewId: 'prev-mkt-1' })
    expect(completePluginInstall).toHaveBeenCalledWith(githubPlugin, confirmedPlugin)
  })
  expect(mutateSkill).not.toHaveBeenCalled()

  // Re-rendering with isInstalled=true reflects 0-skill plugin installation on card and detail dialog.
  installed = true
  view.rerender(<MarketplaceSkills market={buildMarket()} query="" active />)
  expect(screen.getByRole('button', { name: 'Uninstall: Code Review Plugin' })).toBeEnabled()
  await user.click(screen.getByRole('button', { name: /^Code Review Plugin/i }))
  expect(await screen.findByRole('button', { name: 'Installed' })).toBeDisabled()
})

it('shows plugin-specific uninstall confirmation mentioning MCP servers and private plugin data when uninstalling a matched plugin', async () => {
  const user = userEvent.setup()
  const entry: MarketplaceSkill = {
    ...skill,
    id: 'sub:innocent-skill',
    name: { en: 'Innocent Skill', zh: null },
    isCollection: false,
    membersKnown: true,
    members: [{ path: '', name: 'Innocent Skill' }],
    subscription: {
      sourceId: 'sub',
      kind: 'github',
      url: 'https://github.com/acme/corp-mcp-pkg'
    }
  }
  const matchedPlugin = {
    id: 'corp-mcp-pkg',
    version: '1.0.0',
    builtin: false,
    installState: 'installed-enabled',
    runtimeState: 'active',
    generation: 1,
    source: 'remote',
    sourceUrl: 'https://github.com/acme/corp-mcp-pkg',
    display: { displayName: 'Corp MCP Suite' },
    skills: [],
    mcpServers: [
      {
        key: 'corp-db',
        name: 'corp-db',
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@acme/corp-db'],
        sourceFile: 'mcp.json'
      }
    ]
  }
  const mutateSkill = vi.fn().mockResolvedValue(true)
  const market = {
    catalog: { data: [entry], isLoading: false },
    installed: { loading: false, error: null },
    installedCount: () => 0,
    installedMembers: () => [],
    isGithubPluginPackage: () => true,
    isInstalled: () => true,
    getUninstallPlan: () => ({
      fingerprint: '["corp-mcp-pkg"]',
      pluginIds: ['corp-mcp-pkg'],
      resolvedPlugins: [matchedPlugin],
      truePlugins: [matchedPlugin],
      standaloneSkills: [],
      unresolvedPluginIds: [],
      ownershipUnresolved: false
    }),
    mutating: new Set<string>(),
    failures: {},
    skipped: 0,
    mutateSkill
  } as unknown as ReturnType<typeof useMarketplace>

  render(<MarketplaceSkills market={market} query="" active />)
  await user.click(screen.getByRole('button', { name: 'Uninstall: Innocent Skill' }))

  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByText('Uninstall Corp MCP Suite?')).toBeVisible()
  expect(within(dialog).getByText(/bundled skills, MCP servers, and private plugin data/i)).toBeVisible()
  expect(within(dialog).getByText('Corp MCP Suite')).toBeVisible()
  expect(dialog).not.toHaveTextContent('corp-mcp-pkg')
  expect(within(dialog).getByText('corp-db')).toBeVisible()

  await user.click(within(dialog).getByRole('button', { name: 'Uninstall' }))
  await waitFor(() =>
    expect(mutateSkill).toHaveBeenCalledWith(
      entry,
      'uninstall',
      expect.objectContaining({ pluginIds: ['corp-mcp-pkg'], ownershipUnresolved: false })
    )
  )
})

function RealMarketplaceSkillsHarness({ sourceId = 'sub' }: { sourceId?: string; tick?: number }) {
  const market = useMarketplace(sourceId, true)
  return <MarketplaceSkills market={market} query="" active />
}

it.each([false, true])('uninstalls shared packages with cleanup failure=%s', async (failCleanup) => {
  const user = userEvent.setup()
  const sharedUrl = 'https://github.com/acme/shared-suite'
  const entry: MarketplaceSkill = {
    ...skill,
    id: 'sub:shared-suite',
    name: { en: 'Shared Suite', zh: null },
    isCollection: false,
    membersKnown: true,
    members: [{ path: '', name: 'Shared Helper' }],
    subscription: { sourceId: 'sub', kind: 'github', url: sharedUrl }
  }
  const pluginAlpha: PluginCatalogItem = {
    id: 'plugin-alpha',
    version: '1.0.0',
    builtin: false,
    installState: 'installed-enabled',
    runtimeState: 'active',
    generation: 1,
    source: 'remote',
    sourceUrl: sharedUrl,
    manifestSource: 'plugin.json',
    display: { displayName: 'Plugin Alpha' },
    skills: [{ id: 'skill-alpha', name: 'Shared Helper', relativeDir: '' }],
    mcpServers: [
      { key: 'alpha-mcp', name: 'alpha-mcp', type: 'stdio', command: 'node', args: ['a.js'], sourceFile: 'mcp.json' }
    ]
  }
  const pluginBeta: PluginCatalogItem = {
    id: 'plugin-beta',
    version: '2.0.0',
    builtin: false,
    installState: 'installed-enabled',
    runtimeState: 'active',
    generation: 1,
    source: 'remote',
    sourceUrl: sharedUrl,
    manifestSource: 'plugin.json',
    display: { displayName: 'Plugin Beta' },
    skills: [],
    mcpServers: [
      { key: 'beta-mcp', name: 'beta-mcp', type: 'stdio', command: 'node', args: ['b.js'], sourceFile: 'mcp.json' }
    ]
  }
  MockUseDataApiUtils.mockQueryData('/skills', [
    {
      id: 'skill-alpha',
      name: 'Shared Helper',
      description: null,
      folderName: 'plugin-alpha--helper',
      source: 'plugin',
      sourceUrl: sharedUrl,
      sourcePluginId: 'plugin-alpha',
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
  extensionsContextState.pluginsCatalog = [pluginAlpha, pluginBeta]
  let firstRemoval = true
  vi.mocked(ipcApi.request).mockImplementation(async (route) => {
    if (route === 'plugin.uninstall' && failCleanup && firstRemoval) {
      firstRemoval = false
      throw Object.assign(new Error('cleanup denied'), { code: 'PLUGIN_CLEANUP_PENDING' })
    }
    if (route === 'skill.subscription.list' || route === 'skill.subscription.refresh') {
      return { items: [entry], skipped: 0 }
    }
    return undefined
  })

  const swrCache = new Map()
  const renderUi = (tick: number) => (
    <SWRConfig value={{ provider: () => swrCache, dedupingInterval: 0 }}>
      <RealMarketplaceSkillsHarness tick={tick} />
    </SWRConfig>
  )
  const view = render(renderUi(0))

  const uninstallBtn = await screen.findByRole('button', { name: 'Uninstall: Shared Suite' })
  await user.click(uninstallBtn)

  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByText('Uninstall Plugin Alpha, Plugin Beta?')).toBeVisible()
  expect(within(dialog).getByText('Plugin Alpha')).toBeVisible()
  expect(within(dialog).getByText('alpha-mcp')).toBeVisible()
  expect(within(dialog).getByText('Plugin Beta')).toBeVisible()
  expect(dialog).not.toHaveTextContent(/plugin-alpha|plugin-beta/)
  expect(within(dialog).getByText('beta-mcp')).toBeVisible()

  await user.click(within(dialog).getByRole('button', { name: 'Uninstall' }))
  await waitFor(() => {
    expect(vi.mocked(ipcApi.request).mock.calls.filter(([route]) => route === 'plugin.uninstall')).toEqual([
      ['plugin.uninstall', { pluginId: 'plugin-alpha' }],
      ['plugin.uninstall', { pluginId: 'plugin-beta' }]
    ])
  })
  if (failCleanup) {
    // The catalog can already contain a replacement with the same ID and URL.
    extensionsContextState.pluginsCatalog = [{ ...pluginAlpha, installedAt: 200 }]
    view.rerender(renderUi(1))
    await user.click(await within(dialog).findByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(vi.mocked(ipcApi.request).mock.calls.filter(([route]) => route === 'plugin.uninstall')).toEqual([
      ['plugin.uninstall', { pluginId: 'plugin-alpha' }],
      ['plugin.uninstall', { pluginId: 'plugin-beta' }],
      ['plugin.uninstall', { pluginId: 'plugin-alpha', cleanupOnly: true }]
    ])
  }
  expect(ipcApi.request).not.toHaveBeenCalledWith('skill.uninstall', expect.anything())
})

it('blocks uninstall when plugin catalog is loading or errored and refreshes confirmation if another plugin appears mid-dialog', async () => {
  const user = userEvent.setup()
  const sharedUrl = 'https://github.com/acme/shared-suite'
  const entry: MarketplaceSkill = {
    ...skill,
    id: 'sub:shared-suite',
    name: { en: 'Shared Suite', zh: null },
    isCollection: false,
    membersKnown: true,
    members: [{ path: '', name: 'Shared Helper' }],
    subscription: { sourceId: 'sub', kind: 'github', url: sharedUrl }
  }
  const pluginAlpha: PluginCatalogItem = {
    id: 'plugin-alpha',
    version: '1.0.0',
    builtin: false,
    installState: 'installed-enabled',
    runtimeState: 'active',
    generation: 1,
    source: 'remote',
    sourceUrl: sharedUrl,
    manifestSource: 'plugin.json',
    display: { displayName: 'Plugin Alpha' },
    skills: [{ id: 'skill-alpha', name: 'Shared Helper', relativeDir: '' }],
    mcpServers: [
      { key: 'alpha-mcp', name: 'alpha-mcp', type: 'stdio', command: 'node', args: ['a.js'], sourceFile: 'mcp.json' }
    ]
  }
  const pluginBeta: PluginCatalogItem = {
    id: 'plugin-beta',
    version: '2.0.0',
    builtin: false,
    installState: 'installed-enabled',
    runtimeState: 'active',
    generation: 1,
    source: 'remote',
    sourceUrl: sharedUrl,
    manifestSource: 'plugin.json',
    display: { displayName: 'Plugin Beta' },
    skills: [],
    mcpServers: [
      { key: 'beta-mcp', name: 'beta-mcp', type: 'stdio', command: 'node', args: ['b.js'], sourceFile: 'mcp.json' }
    ]
  }
  MockUseDataApiUtils.mockQueryData('/skills', [
    {
      id: 'skill-alpha',
      name: 'Shared Helper',
      description: null,
      folderName: 'plugin-alpha--helper',
      source: 'plugin',
      sourceUrl: sharedUrl,
      sourcePluginId: 'plugin-alpha',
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
  vi.mocked(ipcApi.request).mockImplementation(async (route) => {
    if (route === 'skill.subscription.list' || route === 'skill.subscription.refresh') {
      return { items: [entry], skipped: 0 }
    }
    return undefined
  })

  extensionsContextState.pluginsCatalogStatus = 'loading'
  extensionsContextState.pluginsCatalog = []
  const swrCache = new Map()
  const renderUi = (tick: number) => (
    <SWRConfig value={{ provider: () => swrCache, dedupingInterval: 0 }}>
      <RealMarketplaceSkillsHarness tick={tick} />
    </SWRConfig>
  )
  const view = render(renderUi(0))
  const loadingUninstall = await screen.findByRole('button', { name: 'Uninstall: Shared Suite' })
  expect(loadingUninstall).toBeDisabled()

  extensionsContextState.pluginsCatalogStatus = 'error'
  extensionsContextState.pluginsCatalogError = new Error('Catalog unavailable')
  view.rerender(renderUi(1))
  expect(screen.getByRole('button', { name: 'Uninstall: Shared Suite' })).toBeDisabled()
  const errorAlert = screen.getByRole('alert')
  expect(errorAlert).toBeVisible()
  await user.click(within(errorAlert).getByRole('button', { name: /retry/i }))
  expect(extensionsContextState.refreshPluginsCatalog).toHaveBeenCalledTimes(1)

  extensionsContextState.pluginsCatalogStatus = 'ready'
  extensionsContextState.pluginsCatalogError = null
  extensionsContextState.pluginsCatalog = [pluginAlpha]
  view.rerender(renderUi(2))

  const readyUninstall = screen.getByRole('button', { name: 'Uninstall: Shared Suite' })
  expect(readyUninstall).toBeEnabled()
  await user.click(readyUninstall)

  const initialDialog = await screen.findByRole('dialog')
  expect(within(initialDialog).getByText('Uninstall Plugin Alpha?')).toBeVisible()
  expect(within(initialDialog).queryByText('Plugin Beta')).toBeNull()

  // Simulate another matching package appearing before user clicks Uninstall.
  extensionsContextState.pluginsCatalog = [pluginAlpha, pluginBeta]
  view.rerender(renderUi(3))

  await user.click(within(initialDialog).getByRole('button', { name: 'Uninstall' }))
  expect(ipcApi.request).not.toHaveBeenCalledWith('plugin.uninstall', expect.anything())
  expect(ipcApi.request).not.toHaveBeenCalledWith('skill.uninstall', expect.anything())

  const updatedDialog = await screen.findByRole('dialog')
  expect(within(updatedDialog).getByText('Uninstall Plugin Alpha, Plugin Beta?')).toBeVisible()
  expect(within(updatedDialog).getByText('beta-mcp')).toBeVisible()

  await user.click(within(updatedDialog).getByRole('button', { name: 'Uninstall' }))
  await waitFor(() => {
    expect(vi.mocked(ipcApi.request).mock.calls.filter(([route]) => route === 'plugin.uninstall')).toEqual([
      ['plugin.uninstall', { pluginId: 'plugin-alpha' }],
      ['plugin.uninstall', { pluginId: 'plugin-beta' }]
    ])
  })
})

it('prevents concurrent plugin previews from replacing an active review dialog', async () => {
  const user = userEvent.setup()
  const pkgA: MarketplaceSkill = {
    ...skill,
    id: 'sub:pkg-a',
    name: { en: 'Plugin A', zh: null },
    subscription: { sourceId: 'sub', kind: 'github', url: 'https://github.com/acme/pkg-a' }
  }
  const pkgB: MarketplaceSkill = {
    ...skill,
    id: 'sub:pkg-b',
    name: { en: 'Plugin B', zh: null },
    subscription: { sourceId: 'sub', kind: 'github', url: 'https://github.com/acme/pkg-b' }
  }

  const deferredA = Promise.withResolvers<unknown>()
  vi.mocked(ipcApi.request).mockImplementation(async (route) => {
    if (route === 'plugin.install.preview') return deferredA.promise
    return undefined
  })

  const market = {
    catalog: { data: [pkgA, pkgB], isLoading: false },
    installed: { loading: false, error: null },
    installedCount: () => 0,
    installedMembers: () => [],
    isGithubPluginPackage: () => true,
    isInstalled: () => false,
    mutating: new Set<string>(),
    failures: {},
    skipped: 0,
    mutateSkill: vi.fn()
  } as unknown as ReturnType<typeof useMarketplace>

  render(<MarketplaceSkills market={market} query="" active />)

  await user.click(screen.getByRole('button', { name: 'Install: Plugin A' }))
  expect(ipcApi.request).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('button', { name: 'Install: Plugin B' })).toBeDisabled()

  await user.click(screen.getByRole('button', { name: 'Install: Plugin B' }))
  expect(ipcApi.request).toHaveBeenCalledTimes(1)

  deferredA.resolve({
    previewId: 'prev-a',
    pluginId: 'pkg-a',
    name: 'Plugin A',
    version: '1.0.0',
    digest: 'sha256:a',
    source: 'remote',
    sourceUrl: pkgA.subscription!.url,
    manifestSource: 'plugin.json',
    isUpgrade: false,
    existingVersion: null,
    display: { displayName: 'Plugin A' },
    skills: [],
    mcpServers: [
      { key: 'a-mcp', name: 'a-mcp', type: 'stdio', command: 'node', args: ['a.js'], sourceFile: 'mcp.json' }
    ],
    diagnostics: []
  })

  const reviewDialog = await screen.findByTestId('plugin-install-review-dialog')
  expect(within(reviewDialog).getByText('Plugin A')).toBeVisible()

  const installB = screen.getByRole('button', { name: 'Install: Plugin B', hidden: true })
  expect(installB).toBeDisabled()
  fireEvent.click(installB)
  expect(ipcApi.request).toHaveBeenCalledTimes(1)
  expect(within(screen.getByTestId('plugin-install-review-dialog')).getByText('Plugin A')).toBeVisible()

  await user.click(within(reviewDialog).getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(screen.queryByTestId('plugin-install-review-dialog')).not.toBeInTheDocument())
})

it('groups curated packages by category and repository without changing the selected package id', async () => {
  const user = userEvent.setup()
  const first = { ...skill, githubRepoUrl: 'https://github.com/Team/Tools' }
  const second = {
    ...first,
    id: 'editing',
    name: { en: 'Editing', zh: null },
    githubRepoUrl: 'https://github.com/team/tools.git'
  }
  const other = { ...first, id: 'code', name: { en: 'Coding', zh: null }, domain: 'Development' }
  const mutateSkill = vi.fn()
  const market = {
    catalog: { data: [first, second, other], isLoading: false },
    installed: { loading: false, error: null },
    installedCount: () => 0,
    installedMembers: () => [],
    mutating: new Set(),
    failures: {},
    skipped: 0,
    mutateSkill
  } as unknown as ReturnType<typeof useMarketplace>
  render(<MarketplaceSkills market={market} query="" active />)
  expect(screen.getByText('Coding')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Install: Editing' })).toBeNull()
  await user.click(screen.getByText('Team/Tools'))
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Install: Editing' }))
  expect(mutateSkill).toHaveBeenCalledWith(second, 'install')
})
