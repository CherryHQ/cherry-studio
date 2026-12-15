import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import type { MarketplaceSkill } from '@shared/types/skillMarketplace'

import { MarketplaceSkillDialog } from '../MarketplaceSkillDialog'
import { MarketplaceSkills } from '../MarketplaceSkills'
import type { useMarketplace } from '../useMarketplace'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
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

  await waitFor(() => expect(mutateSkill).toHaveBeenCalledWith(subscribed, 'uninstall'))
})

it('previews and confirms or cancels GitHub plugin packages through PluginInstallReviewDialog and shows 0-skill installed state', async () => {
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
      url: 'https://github.com/anthropics/claude-plugins/tree/main/plugins/code-review'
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
  vi.mocked(ipcApi.request).mockImplementation(async (route) => {
    if (route === 'plugin.install.preview') return previewPayload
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
      target: githubPlugin.subscription!.url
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
    uninstallPlugin: () => matchedPlugin,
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
  expect(within(dialog).getByText('corp-mcp-pkg')).toBeVisible()
  expect(within(dialog).getByText('corp-db')).toBeVisible()

  await user.click(within(dialog).getByRole('button', { name: 'Uninstall' }))
  await waitFor(() => expect(mutateSkill).toHaveBeenCalledWith(entry, 'uninstall'))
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
})
