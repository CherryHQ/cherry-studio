import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useParams
} from '@tanstack/react-router'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { Dialog } from '@cherrystudio/ui'
import { Route as MarketplaceRoute } from '@renderer/routes/app/marketplace.index'
import type { MarketplaceSearchParams } from '@renderer/types/marketplace'
import * as fileUtils from '@renderer/utils/file'
import type { MarketplaceSkill } from '@shared/types/skillMarketplace'

import { MarketplacePluginDetails } from '../MarketplacePluginDetails'

const marketplaceState = vi.hoisted(() => ({ request: vi.fn(), data: [] as MarketplaceSkill[] }))

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: marketplaceState.request }, useIpcOn: vi.fn() }))
vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@renderer/hooks/useBuiltinMcpCatalog', () => ({
  useBuiltinMcpCatalog: () => ({ presets: [], mcpServers: [], adding: new Set(), isLoading: false })
}))
vi.mock('@renderer/utils/skillSearch', () => ({
  loadSkillRegistryPage: vi.fn().mockResolvedValue({ items: [], hasMore: false, nextCursor: 0 })
}))

vi.mock('../useMarketplace', () => ({
  useMarketplace: () => ({
    catalog: { data: marketplaceState.data },
    installed: { loading: false },
    installedCount: () => 0,
    mutating: new Set(),
    failures: {},
    skipped: 0
  })
}))

beforeEach(async () => {
  await i18next.changeLanguage('en-us')
  marketplaceState.request.mockReset().mockResolvedValue(undefined)
  marketplaceState.data = []
  MockUsePreferenceUtils.setPreferenceValue('ui.marketplace.skill_sources', [])
  vi.stubGlobal('scrollTo', vi.fn())
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
})

async function renderMarketplace(initialUrl = '/app/marketplace?type=skill') {
  const root = createRootRoute()
  const marketplace = createRoute({
    getParentRoute: () => root,
    path: '/app/marketplace',
    validateSearch: MarketplaceRoute.options.validateSearch,
    beforeLoad: (context) =>
      (MarketplaceRoute.options.beforeLoad as (context: { search: MarketplaceSearchParams }) => void)(context),
    component: MarketplaceRoute.options.component
  })
  const installedSkills = createRoute({
    getParentRoute: () => root,
    path: '/app/marketplace/skills',
    component: () => <h1>Installed skills</h1>
  })
  const pluginDetail = createRoute({
    getParentRoute: () => root,
    path: '/app/marketplace/plugins/$pluginId',
    component: function PluginDetailRoute() {
      const { pluginId } = useParams({ strict: false })
      return <h1>Plugin detail: {pluginId}</h1>
    }
  })
  const router = createRouter({
    routeTree: root.addChildren([marketplace, installedSkills, pluginDetail]),
    history: createMemoryHistory({ initialEntries: [initialUrl] })
  })
  await router.load()
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <RouterProvider router={router} />
    </SWRConfig>
  )
  return router
}

function openCatalog(
  router: Awaited<ReturnType<typeof renderMarketplace>>,
  search: MarketplaceSearchParams = { type: 'skill' }
) {
  return act(async () => {
    await router.navigate({ to: '/app/marketplace', search })
  })
}

it('opens installed skills from the Extensions root and preserves explicitly linked catalogs', async () => {
  const router = await renderMarketplace('/app/marketplace')
  expect(await screen.findByRole('heading', { name: 'Installed skills' })).toBeVisible()

  await openCatalog(router, { source: 'curated' })
  expect(screen.getByRole('button', { name: 'Skill source: Picks' })).toBeVisible()
  await openCatalog(router, { mcpView: 'sources' })
  expect(screen.getByRole('button', { name: 'More sources' })).toHaveAttribute('aria-pressed', 'true')
})

it('shows a standalone plugin manifest without an official badge, download action or catalog access', async () => {
  const user = userEvent.setup()
  const repository = 'https://github.com/example/reader'
  render(
    <Dialog open>
      <MarketplacePluginDetails
        manifest={{
          name: 'someone.reader',
          version: '3.2.0',
          display: { displayName: 'Reader', shortDescription: 'Read documents', repository, developerName: 'A reader' }
        }}
      />
    </Dialog>
  )
  const dialog = within(await screen.findByRole('dialog', { name: 'Reader' }))
  expect(dialog.getByText('3.2.0')).toBeVisible()
  expect(dialog.getByText('A reader')).toBeVisible()
  expect(dialog.queryByRole('button', { name: 'Technical details' })).toBeNull()
  expect(dialog.queryByText('Official')).toBeNull()
  expect(dialog.queryByRole('button', { name: 'Download' })).toBeNull()
  expect(marketplaceState.request).not.toHaveBeenCalled()
  await user.click(dialog.getByRole('button', { name: 'View repository' }))
  expect(marketplaceState.request.mock.calls).toEqual([['system.shell.open_external_website', repository]])
})

it('summarizes exactly the requested access before revealing the technical names', async () => {
  const user = userEvent.setup()
  const hostAccess = [
    'workspace.list',
    'agent.sessions.archive',
    'agent.sessions.get',
    'model.generate',
    'model.image.generate',
    'workspace.list'
  ]
  render(
    <Dialog open>
      <MarketplacePluginDetails
        manifest={{ name: 'example.reviews', display: { displayName: 'Reviews' }, hostAccess }}
      />
    </Dialog>
  )
  const detail = await screen.findByRole('dialog', { name: 'Reviews' })
  const dialog = within(detail)
  expect(detail).toHaveTextContent('List workspaces')
  expect(detail).toHaveTextContent('Read session details')
  expect(detail).toHaveTextContent('Archive sessions')
  expect(detail).toHaveTextContent('Send text to your default or quick model')
  expect(detail).toHaveTextContent('Generate images with your painting model')
  expect(detail).not.toHaveTextContent(/Worker|Create sessions|Send requests|Add workspaces|workspace\.list/)
  const toggle = dialog.getByRole('button', { name: 'Technical details' })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await user.click(toggle)
  for (const permission of new Set(hostAccess)) expect(dialog.getByText(permission)).toBeVisible()
  await user.keyboard('{Enter}')
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(marketplaceState.request).not.toHaveBeenCalled()
})

it('shows localized plugin metadata and details without catalog toolbar buttons', async () => {
  const user = userEvent.setup()
  const router = await renderMarketplace()
  const { request } = marketplaceState
  const path = 'https://github.com/CherryHQ/cherry-studio/blob/' + 'b'.repeat(40) + '/plugins/vcs/'
  const introduction = {
    title: 'Git guide',
    summary: '在本地查看分支和工作树。',
    readme: path + 'README.zh.md'
  }
  const changelog = [
    { version: '1.1.0', notes: '- 切换分支后同步各个视图。\n\n![blocked](https://example.org/tracker.png)' },
    { version: '1.0.0', notes: '- 首次发布本机 Git 集成。' }
  ]
  const logoDataUrl = 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" />')
  const target = {
    pluginId: 'cherry.git',
    version: '1.1.0',
    tarballLength: 2048,
    managed: true,
    introduction,
    changelog,
    manifest: {
      name: 'cherry.git',
      version: '1.1.0',
      display: { displayName: 'Git', developerName: 'CherryHQ', license: 'MIT', keywords: ['branches'] },
      engines: { cherry: '>=2.2.12 <3', sdk: '^1.0.0' },
      hostAccess: ['agent.context.provide', 'unsupported.example']
    },
    logoDataUrl
  }
  expect(request).not.toHaveBeenCalledWith('plugin.official.list', expect.anything())
  await act(async () => {
    await i18next.changeLanguage('zh-cn')
  })
  request.mockResolvedValueOnce([target, { pluginId: 'cherry.other', version: '1.0.0', tarballLength: 128 }])
  await openCatalog(router, { type: 'plugin' })
  const git = within(await screen.findByRole('article', { name: 'Git' }))
  expect(git.getByRole('img', { name: 'Git' })).toHaveAttribute('src', logoDataUrl)
  fireEvent.error(git.getByRole('img', { name: 'Git' }))
  expect(git.queryByRole('img')).toBeNull()
  expect(git.getByText('官方')).toBeVisible()
  expect(git.getByText(/1\.1\.0/)).toBeVisible()
  expect(git.queryByRole('button', { name: '使用说明' })).not.toBeInTheDocument()
  expect(git.queryByRole('button', { name: '版本历史' })).not.toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: '官方目录' })).toBeNull()
  expect(screen.queryByText(target.pluginId)).toBeNull()
  await user.click(git.getByRole('button', { name: 'Git' }))
  const detail = await screen.findByRole('dialog', { name: 'Git' })
  const dialog = within(detail)
  expect(dialog.queryByRole('button', { name: '使用说明' })).not.toBeInTheDocument()
  expect(dialog.queryByRole('button', { name: '版本历史' })).not.toBeInTheDocument()
  expect(dialog.getByRole('heading', { name: '更新日志' })).toBeVisible()
  expect(dialog.getByText('切换分支后同步各个视图。')).toBeVisible()
  expect(detail.querySelector('img[src*="tracker.png"]')).toBeNull()
  await user.click(dialog.getByRole('button', { name: 'v1.0.0' }))
  expect(dialog.getByText('首次发布本机 Git 集成。')).toBeVisible()
  for (const field of ['CherryHQ', 'MIT', 'branches', '向智能体提供相关信息', '未识别的权限', 'unsupported.example']) {
    expect(dialog.getByText(field)).toBeVisible()
  }
  expect(detail).not.toHaveTextContent(/插件 SDK|agent\.context\.provide|\^1\.0\.0|>=2\.2\.12/)
  expect(dialog.queryByText('查看信息')).toBeNull()
  await user.click(dialog.getByRole('button', { name: '技术详情' }))
  for (const field of ['>=2.2.12 <3', '^1.0.0', '向智能体提供上下文', 'agent.context.provide']) {
    expect(dialog.getByText(field)).toBeVisible()
  }
  expect(detail).toHaveAccessibleDescription(introduction.summary)
  expect(request).toHaveBeenCalledTimes(1)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(router.state.location.search).toMatchObject({ type: 'plugin' })
  expect(git.getByText('Git')).toBeVisible()
  expect(git.getByText(introduction.summary)).toBeVisible()
  expect(git.getByRole('button', { name: '管理' })).toBeEnabled()
  expect(git.queryByRole('button', { name: '下载' })).toBeNull()
  expect(screen.getByText('cherry.other')).toBeVisible()
  const content = within(screen.getByRole('main'))
  expect(content.queryByRole('button', { name: '搜索资源' })).not.toBeInTheDocument()
  expect(content.queryByRole('button', { name: '刷新' })).not.toBeInTheDocument()
  expect(request.mock.calls).toEqual([['plugin.official.list', { language: 'zh' }]])
})

it('keeps details, changelog, and manage navigation available when an incompatible official plugin manifest is missing', async () => {
  const user = userEvent.setup()
  const router = await renderMarketplace()
  const { request } = marketplaceState
  const introduction = {
    title: 'Git guide',
    summary: 'Inspect branches and worktrees locally.',
    readme: 'https://github.com/CherryHQ/cherry-studio/blob/' + 'b'.repeat(40) + '/plugins/vcs/README.md'
  }
  const release = {
    pluginId: 'cherry.git',
    version: '1.2.1',
    tarballLength: 2048,
    base: { version: '1.2.0', digest: 'f'.repeat(128) },
    managed: true,
    incompatible: { cherry: '>=2.3.0 <3', sdk: '^1.1.0' },
    introduction,
    changelog: [
      { version: '1.2.1', notes: '- Requires newer Cherry Studio runtime.' },
      { version: '1.2.0', notes: '- Initial local branch view.' }
    ]
  }
  request.mockResolvedValueOnce([release])
  await openCatalog(router, { type: 'plugin' })

  const git = within(await screen.findByRole('article', { name: 'Git guide' }))
  expect(git.getByRole('button', { name: 'Upgrade app' })).toBeVisible()
  expect(git.queryByRole('button', { name: 'Download' })).toBeNull()
  expect(git.queryByRole('button', { name: 'Update' })).toBeNull()

  await user.click(git.getByRole('button', { name: 'Git guide' }))
  const detail = await screen.findByRole('dialog', { name: 'Git guide' })
  const dialog = within(detail)
  expect(dialog.getByText('1.2.1')).toBeVisible()
  expect(dialog.getByText(/requires a newer version of Cherry Studio/i)).toBeVisible()
  expect(detail).toHaveAccessibleDescription(introduction.summary)
  expect(dialog.getByText(introduction.summary, { selector: 'p:not(.sr-only)' })).toBeVisible()
  expect(dialog.getByRole('heading', { name: 'Release Notes' })).toBeVisible()
  expect(dialog.getByText('Requires newer Cherry Studio runtime.')).toBeVisible()
  expect(dialog.getByRole('button', { name: /v1\.2\.0.*Current version/ })).toBeVisible()
  expect(dialog.queryByText('Requested access in Cherry Studio')).toBeNull()
  expect(dialog.queryByRole('button', { name: 'Technical details' })).toBeNull()

  await user.click(dialog.getByRole('button', { name: 'Manage' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(await screen.findByRole('heading', { name: 'Plugin detail: cherry.git' })).toBeVisible()
  expect(router.state.location.pathname).toBe('/app/marketplace/plugins/cherry.git')
})

it('falls back to pluginId when manifest, introduction, and changelog are all missing', async () => {
  const user = userEvent.setup()
  const router = await renderMarketplace()
  const { request } = marketplaceState
  const incompatibleInstalled = {
    pluginId: 'cherry.git',
    version: '1.2.1',
    tarballLength: 2048,
    managed: true,
    incompatible: { cherry: '>=2.3.0 <3', sdk: '^1.1.0' }
  }
  const plainRelease = {
    pluginId: 'cherry.plain',
    version: '1.0.0',
    tarballLength: 128
  }
  request.mockResolvedValueOnce([incompatibleInstalled, plainRelease])
  await openCatalog(router, { type: 'plugin' })

  const plain = within(await screen.findByRole('article', { name: 'cherry.plain' }))
  expect(plain.getByText('cherry.plain')).toBeVisible()
  expect(plain.queryByRole('button', { name: 'cherry.plain' })).toBeNull()
  expect(plain.getByRole('button', { name: 'Download' })).toBeEnabled()

  const git = within(await screen.findByRole('article', { name: 'cherry.git' }))
  await user.click(git.getByRole('button', { name: 'cherry.git' }))
  const detail = await screen.findByRole('dialog', { name: 'cherry.git' })
  const dialog = within(detail)
  expect(dialog.getByText('1.2.1')).toBeVisible()
  expect(dialog.getByText(/requires a newer version of Cherry Studio/i)).toBeVisible()
  expect(dialog.queryByText('Requested access in Cherry Studio')).toBeNull()
  expect(dialog.queryByRole('button', { name: 'Technical details' })).toBeNull()

  await user.click(dialog.getByRole('button', { name: 'Manage' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(await screen.findByRole('heading', { name: 'Plugin detail: cherry.git' })).toBeVisible()
  expect(router.state.location.pathname).toBe('/app/marketplace/plugins/cherry.git')
})

it('expands search on demand and restores each catalog’s filter', async () => {
  const user = userEvent.setup()
  const router = await renderMarketplace()
  const content = within(screen.getByRole('main'))
  const search = () => content.getByRole('searchbox', { name: 'Search resources' })
  const openSearch = () => user.click(content.getByRole('button', { name: 'Search resources' }))
  expect(content.queryByRole('searchbox')).not.toBeInTheDocument()
  await openSearch()
  expect(search()).toHaveFocus()
  await user.type(search(), 'notes')
  await openCatalog(router, { mcpView: 'curated' })
  expect(content.queryByRole('searchbox')).not.toBeInTheDocument()
  await openSearch()
  expect(search()).toHaveValue('')
  await user.type(search(), 'cherry')
  await openCatalog(router)
  expect(search()).toHaveValue('notes')
  expect(search()).not.toHaveFocus()
  await openCatalog(router, { mcpView: 'curated' })
  expect(search()).toHaveValue('cherry')
  await user.click(content.getByRole('button', { name: 'Clear' }))
  expect(content.queryByRole('searchbox')).not.toBeInTheDocument()
  expect(content.getByRole('button', { name: 'Search resources' })).toHaveFocus()
})

it('refreshes the plugin catalog on entry while keeping cached cards usable', async () => {
  const { request } = marketplaceState
  const release = { pluginId: 'cherry.git', version: '1.0.0', tarballLength: 2048 }
  const router = await renderMarketplace()
  const first = Promise.withResolvers<unknown>()
  request.mockReturnValueOnce(first.promise)
  await openCatalog(router, { type: 'plugin' })
  expect(await screen.findByRole('status', { name: i18next.t('common.loading') })).toBeVisible()
  await act(async () => first.resolve([release]))
  expect(await screen.findByRole('article', { name: release.pluginId })).toBeVisible()

  await openCatalog(router)
  const refresh = Promise.withResolvers<unknown>()
  request.mockReturnValueOnce(refresh.promise)
  await openCatalog(router, { type: 'plugin' })
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  const card = screen.getByRole('article', { name: release.pluginId })
  expect(card).toHaveTextContent('1.0.0')
  expect(within(card).getByRole('button', { name: 'Download' })).toBeEnabled()
  await act(async () => refresh.reject(new Error('offline')))
  expect(card).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()

  await openCatalog(router)
  request.mockResolvedValueOnce([{ ...release, version: '1.1.0' }])
  await openCatalog(router, { type: 'plugin' })
  expect(await screen.findByText(/1\.1\.0/)).toBeVisible()
  expect(request).toHaveBeenCalledTimes(3)
})

it('defers both agent catalogs until opening the agent catalog', async () => {
  MockUseCacheUtils.setCacheValue('app.path.resources', '/resources')
  const assistants = Promise.withResolvers<string>()
  const title = { en: 'Task Planner', zh: '任务规划师' }
  const agent = {
    id: 'planner',
    name: title,
    description: { en: 'Plan tasks', zh: '规划任务' },
    avatar: '📋',
    category: 'Tools',
    instructions: 'Plan'
  }
  // JSDOM has no layout, so the virtual grid needs a nonzero viewport to render cards.
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(window.innerHeight)
  const readTextFile = vi
    .spyOn(fileUtils, 'readTextFile')
    .mockImplementation(async (path) =>
      path.endsWith('/marketplace-agents.json')
        ? JSON.stringify({ schemaVersion: 1, items: [agent] })
        : assistants.promise
    )

  const router = await renderMarketplace()
  expect(readTextFile).not.toHaveBeenCalled()

  await openCatalog(router, { type: 'agent' })
  await waitFor(() => expect(readTextFile).toHaveBeenCalledTimes(2))

  await act(async () => {
    assistants.resolve(JSON.stringify([{ id: 'writer', name: 'Writer' }]))
  })
  expect(await screen.findByText('Task Planner')).toBeVisible()
})

it.each([
  ['en-us', 'Writing'],
  ['it-it', 'Scrittura']
])('finds templates by the visible category in %s', async (language, label) => {
  const user = userEvent.setup()
  await i18next.changeLanguage(language)
  MockUseCacheUtils.setCacheValue('app.path.resources', '/resources')
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(window.innerHeight)
  vi.spyOn(fileUtils, 'readTextFile').mockImplementation(async (path) =>
    JSON.stringify(
      path.endsWith('/marketplace-agents.json')
        ? { schemaVersion: 1, items: [] }
        : [
            { id: 'summary', name: 'Key Points Condensation', group: ['Writing'] },
            { id: 'planner', name: 'Task Planner', group: ['Tools'] }
          ]
    )
  )

  const router = await renderMarketplace()
  await openCatalog(router, { type: 'agent' })
  expect(await screen.findByRole('button', { name: label })).toBeVisible()
  expect(screen.getByText('Task Planner')).toBeVisible()
  const content = within(screen.getByRole('main'))
  await user.click(content.getByRole('button', { name: i18next.t('marketplace.search_placeholder') }))
  await user.type(content.getByRole('searchbox'), label)
  await waitFor(() => expect(screen.queryByText('Task Planner')).not.toBeInTheDocument())
  expect(screen.getByText('Key Points Condensation')).toBeVisible()
})

it('pins Cherry Assistant above the templates, finds it by search and does not list Cherry Support', async () => {
  const user = userEvent.setup()
  MockUseCacheUtils.setCacheValue('app.path.resources', '/resources')
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(window.innerHeight)
  vi.spyOn(fileUtils, 'readTextFile').mockImplementation(async (path) =>
    JSON.stringify(
      path.endsWith('/marketplace-agents.json')
        ? { schemaVersion: 1, items: [] }
        : [{ id: 'planner', name: 'Task Planner', group: ['Tools'] }]
    )
  )
  const cards = () => screen.getAllByTestId('marketplace-card')

  const router = await renderMarketplace()
  await openCatalog(router, { type: 'agent' })
  expect(await screen.findByText('Task Planner')).toBeVisible()
  expect(within(cards()[0]).getByRole('button', { name: 'Add: Cherry Assistant' })).toBeEnabled()
  expect(screen.queryByText('Cherry Support')).not.toBeInTheDocument()

  const content = within(screen.getByRole('main'))
  await user.click(content.getByRole('button', { name: i18next.t('marketplace.search_placeholder') }))
  await user.type(content.getByRole('searchbox'), 'cherry assistant')
  await waitFor(() => expect(cards()).toHaveLength(1))
  expect(screen.getByText('Cherry Assistant')).toBeVisible()
})

it('still offers Cherry Assistant when the template catalogs cannot be read', async () => {
  MockUseCacheUtils.setCacheValue('app.path.resources', '/resources')
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(window.innerHeight)
  vi.spyOn(fileUtils, 'readTextFile').mockRejectedValue(new Error('missing'))

  const router = await renderMarketplace()
  await openCatalog(router, { type: 'agent' })

  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Add: Cherry Assistant' })).toBeEnabled()
})

it('ranks curated skill categories, folds small ones into Other, and filters by category and search', async () => {
  const user = userEvent.setup()
  MockUsePreferenceUtils.setPreferenceValue('ui.marketplace.skill_sources', [
    { id: 'team', name: 'Team skills', url: 'https://example.com/skills.zip', kind: 'zip' }
  ])
  const base: MarketplaceSkill = {
    id: 'docs',
    name: { en: 'Document helper', zh: null },
    description: { en: 'Read files', zh: null },
    domain: 'Documentation',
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
  const fillers = (domain: string, count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...base,
      id: `${domain}-${index}`,
      name: { en: `${domain} filler ${index}`, zh: null },
      description: { en: 'Extra', zh: null },
      domain
    }))
  marketplaceState.data = [
    { ...base, id: 'legal', name: { en: 'Contract helper', zh: null }, domain: 'Legal' },
    ...fillers('Product & Planning', 4),
    { ...base, id: 'plan', name: { en: 'Roadmap helper', zh: null }, domain: 'Product & Planning' },
    { ...base, id: 'dev', name: { en: 'Code helper', zh: null }, domain: 'Developer Tools' },
    ...fillers('Developer Tools', 5),
    base,
    ...fillers('Documentation', 6),
    { ...base, id: 'web', name: { en: 'Website helper', zh: null }, domain: 'Web Development' },
    ...fillers('Web Development', 4)
  ]
  const router = await renderMarketplace()
  expect(screen.queryByRole('radiogroup', { name: 'Resource types' })).not.toBeInTheDocument()
  const categories = within(screen.getByRole('group', { name: 'Categories' }))
  expect(
    categories
      .getAllByRole('button')
      .filter((button) => button.hasAttribute('aria-pressed'))
      .map((button) => button.textContent)
  ).toEqual(['All', 'Documentation', 'Developer Tools', 'Product & Planning', 'Web Development', 'Other'])
  expect(categories.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
  await user.click(categories.getByRole('button', { name: 'Other' }))
  expect(screen.getByRole('button', { name: /Contract helper Read files/ })).toBeVisible()
  expect(screen.queryByRole('button', { name: /Document helper Read files/ })).not.toBeInTheDocument()
  await user.click(categories.getByRole('button', { name: 'Documentation' }))
  expect(screen.getByRole('button', { name: /Document helper Read files/ })).toBeVisible()
  expect(screen.queryByRole('button', { name: /Code helper Read files/ })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Search resources' }))
  await user.type(screen.getByRole('searchbox'), 'Code')
  expect(screen.getByText('No resources found')).toBeVisible()
  expect(categories.getByRole('button', { name: 'Documentation' })).toHaveAttribute('aria-pressed', 'true')
  await user.click(categories.getByRole('button', { name: 'Developer Tools' }))
  expect(screen.getByRole('button', { name: /Code helper Read files/ })).toBeVisible()
  await user.clear(screen.getByRole('searchbox'))
  await user.click(categories.getByRole('button', { name: 'All' }))
  expect(screen.getByRole('button', { name: /Document helper Read files/ })).toBeVisible()
  expect(screen.getByRole('button', { name: /Code helper Read files/ })).toBeVisible()
  await user.click(categories.getByRole('button', { name: 'Developer Tools' }))
  await user.click(categories.getByRole('button', { name: 'Skill source: Picks' }))
  await user.click(screen.getByRole('menuitemradio', { name: 'Team skills' }))
  expect(screen.queryByRole('group', { name: 'Categories' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: /Document helper Read files/ })).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Skill source: Team skills' }))
  await user.click(screen.getByRole('menuitemradio', { name: 'Picks' }))
  expect(screen.queryByRole('button', { name: /Document helper Read files/ })).not.toBeInTheDocument()
  await act(async () => {
    await i18next.changeLanguage('zh-CN')
  })
  const localized = within(screen.getByRole('group', { name: '分类' }))
  await user.click(localized.getByRole('button', { name: 'Web 开发' }))
  expect(screen.getByRole('button', { name: /Website helper Read files/ })).toBeVisible()
  expect(screen.queryByRole('button', { name: /Roadmap helper Read files/ })).not.toBeInTheDocument()
  await user.click(localized.getByRole('button', { name: '产品与规划' }))
  expect(screen.getByRole('button', { name: /Roadmap helper Read files/ })).toBeVisible()
  expect(screen.queryByRole('button', { name: /Website helper Read files/ })).not.toBeInTheDocument()
  await waitFor(() => expect(router.state.location.search).toEqual({ type: 'skill', source: 'curated' }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  MockUseCacheUtils.resetMocks()
})

it('keeps resource and MCP source choices in sync with the route when reopened', async () => {
  const user = userEvent.setup()
  const router = await renderMarketplace('/app/marketplace?mcpView=sources')
  expect(screen.getByRole('button', { name: 'More sources' })).toHaveAttribute('aria-pressed', 'true')

  await user.click(screen.getByRole('button', { name: 'Picks' }))
  await waitFor(() => expect(router.state.location.search).toEqual({ mcpView: 'curated' }))
  await act(async () => {
    await router.navigate({ to: '/app/marketplace', search: { mcpView: 'sources' } })
  })
  expect(screen.getByRole('button', { name: 'More sources' })).toHaveAttribute('aria-pressed', 'true')

  await openCatalog(router, { type: 'skill', source: 'skills.sh' })
  await user.click(screen.getByRole('button', { name: 'Skill source: skills.sh' }))
  await user.click(screen.getByRole('menuitemradio', { name: 'Picks' }))
  await waitFor(() => expect(router.state.location.search).toEqual({ type: 'skill', source: 'curated' }))
  expect(screen.getByRole('button', { name: 'Skill source: Picks' })).toBeVisible()
})
