import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { Dialog } from '@cherrystudio/ui'
import { Route as MarketplaceRoute } from '@renderer/routes/app/marketplace.index'
import * as fileUtils from '@renderer/utils/file'
import { PLUGIN_MARKETPLACE_CATEGORIES } from '@shared/types/pluginMarketplace'
import type { MarketplaceSkill } from '@shared/types/skillMarketplace'

import { PLUGIN_CATEGORY_KEYS } from '../marketplaceLabels'
import { MarketplacePluginDetails } from '../MarketplacePluginDetails'

const marketplaceState = vi.hoisted(() => ({ request: vi.fn(), data: [] as MarketplaceSkill[] }))

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: marketplaceState.request }, useIpcOn: vi.fn() }))
vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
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

async function renderMarketplace(path = '/app/marketplace') {
  const root = createRootRoute()
  const marketplace = createRoute({
    getParentRoute: () => root,
    path: '/app/marketplace',
    validateSearch: MarketplaceRoute.options.validateSearch,
    component: MarketplaceRoute.options.component
  })
  const router = createRouter({
    routeTree: root.addChildren([marketplace]),
    history: createMemoryHistory({ initialEntries: [path] })
  })
  await router.load()
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <RouterProvider router={router} />
    </SWRConfig>
  )
  return router
}

const findTypes = async () => within(await screen.findByRole('radiogroup', { name: 'Resource types' }))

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

it('opens on plugins, shows a package guide on demand and filters without downloading a package', async () => {
  const user = userEvent.setup()
  await i18next.changeLanguage('zh-cn')
  const { request } = marketplaceState
  const path = 'https://github.com/CherryHQ/cherry-studio/blob/' + 'b'.repeat(40) + '/plugins/vcs/'
  const introduction = {
    title: 'Git guide',
    summary: '在本地查看分支和工作树。',
    readme: path + 'README.zh.md',
    changelog: path + 'CHANGELOG.zh.md'
  }
  const target = {
    pluginId: 'cherry.git',
    version: '1.1.0',
    tarballLength: 2048,
    managed: true,
    introduction,
    manifest: {
      name: 'cherry.git',
      version: '1.1.0',
      display: { displayName: 'Git', developerName: 'CherryHQ', license: 'MIT', keywords: ['branches'] },
      engines: { cherry: '>=2.2.12 <3', sdk: '^1.0.0' },
      hostAccess: ['agent.context.provide', 'unsupported.example']
    }
  }
  request.mockResolvedValue([target, { pluginId: 'cherry.other', version: '1.0.0', tarballLength: 128 }])
  const router = await renderMarketplace()

  expect(await screen.findByRole('radio', { name: '插件' })).toBeChecked()
  expect(await screen.findByText('cherry.other')).toBeVisible()
  await user.click(screen.getByRole('button', { name: /^Git\s/ }))
  const detail = await screen.findByRole('dialog', { name: 'Git' })
  const dialog = within(detail)
  for (const field of ['CherryHQ', 'MIT', 'branches', '向智能体提供相关信息', '未识别的权限', 'unsupported.example']) {
    expect(dialog.getByText(field)).toBeVisible()
  }
  expect(detail).not.toHaveTextContent(/插件 SDK|agent\.context\.provide|\^1\.0\.0|>=2\.2\.12/)
  await user.click(dialog.getByRole('button', { name: '技术详情' }))
  for (const field of ['>=2.2.12 <3', '^1.0.0', '向智能体提供上下文', 'agent.context.provide']) {
    expect(dialog.getByText(field)).toBeVisible()
  }
  await user.click(dialog.getByRole('button', { name: '使用说明' }))
  await user.click(dialog.getByRole('button', { name: '版本历史' }))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

  const search = screen.getByRole('textbox', { name: '搜索插件' })
  await user.type(search, 'branches')
  await waitFor(() => expect(screen.queryByText('cherry.other')).toBeNull())
  expect(screen.getByText('Git')).toBeVisible()
  await user.clear(search)
  expect(await screen.findByText('cherry.other')).toBeVisible()
  expect(router.state.location.search).toEqual({})
  expect(request.mock.calls).toEqual([
    ['plugin.official.list', { language: 'zh' }],
    ['system.shell.open_external_website', introduction.readme],
    ['system.shell.open_external_website', introduction.changelog]
  ])
})

it('lists built-in servers while the official catalog loads and keeps it across tab switches', async () => {
  const user = userEvent.setup()
  const { request } = marketplaceState
  const pending = Promise.withResolvers<unknown>()
  request.mockReturnValueOnce(pending.promise)
  await renderMarketplace()
  const types = await findTypes()
  expect(screen.getByRole('button', { name: 'Install: Fetch' })).toBeVisible()
  // The signed catalog decides whether Git can be installed, so its row waits for the answer.
  expect(screen.getByRole('button', { name: 'Install: Git' })).toBeDisabled()
  await act(async () => pending.resolve([{ pluginId: 'cherry.git', version: '1.0.0', tarballLength: 2048 }]))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Install: Git' })).toBeEnabled())
  expect(screen.queryByRole('button', { name: 'Install: GitHub' })).toBeNull()

  await user.click(types.getByRole('radio', { name: 'Skills' }))
  await user.click(types.getByRole('radio', { name: 'Plugins' }))
  expect(await screen.findByRole('button', { name: 'Install: Git' })).toBeEnabled()
  expect(request.mock.calls.filter(([method]) => method === 'plugin.official.list')).toHaveLength(1)
})

it('narrows plugins to one purpose and keeps entries without one under All', async () => {
  const user = userEvent.setup()
  marketplaceState.request.mockResolvedValue([])
  await renderMarketplace()
  await findTypes()
  const categories = within(screen.getByRole('group', { name: 'Categories' }))
  expect(
    categories
      .getAllByRole('button')
      .filter((button) => button.hasAttribute('aria-pressed'))
      .map((button) => button.textContent)
  ).toEqual(['All', ...PLUGIN_MARKETPLACE_CATEGORIES.map((id) => i18next.t(PLUGIN_CATEGORY_KEYS[id]))])
  expect(screen.getByText('Sequential Thinking')).toBeVisible()
  await user.click(categories.getByRole('button', { name: i18next.t(PLUGIN_CATEGORY_KEYS['search-research']) }))
  expect(screen.getByText('Fetch')).toBeVisible()
  expect(screen.queryByText('flomo')).toBeNull()
  expect(screen.queryByText('Sequential Thinking')).toBeNull()
})

it('defers both catalogs and keeps resource labels count-free while switching tabs', async () => {
  const user = userEvent.setup()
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

  await renderMarketplace()
  const types = await findTypes()
  const agentTab = types.getByRole('radio', { name: 'Agents' })
  expect(readTextFile).not.toHaveBeenCalled()

  await user.click(agentTab)
  await waitFor(() => expect(readTextFile).toHaveBeenCalledTimes(2))
  expect(agentTab).toHaveAccessibleName('Agents')

  await act(async () => {
    assistants.resolve(JSON.stringify([{ id: 'writer', name: 'Writer' }]))
  })
  expect(await screen.findByText('Task Planner')).toBeVisible()
  expect(agentTab).toHaveAccessibleName('Agents')

  await user.click(types.getByRole('radio', { name: 'Skills' }))
  expect(agentTab).not.toBeChecked()
  expect(agentTab).toHaveAccessibleName('Agents')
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

  await renderMarketplace()
  await user.click(await screen.findByRole('radio', { name: i18next.t('agent.sidebar_title') }))
  expect(await screen.findByRole('button', { name: label })).toBeVisible()
  expect(screen.getByText('Task Planner')).toBeVisible()
  await user.type(screen.getByRole('textbox'), label)
  await waitFor(() => expect(screen.queryByText('Task Planner')).not.toBeInTheDocument())
  expect(screen.getByText('Key Points Condensation')).toBeVisible()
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
  const router = await renderMarketplace('/app/marketplace?type=skill')
  expect((await findTypes()).getByRole('radio', { name: 'Skills' })).toBeChecked()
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
  await user.type(screen.getByRole('textbox'), 'Code')
  expect(screen.getByText('No resources found')).toBeVisible()
  expect(categories.getByRole('button', { name: 'Documentation' })).toHaveAttribute('aria-pressed', 'true')
  await user.click(categories.getByRole('button', { name: 'Developer Tools' }))
  expect(screen.getByRole('button', { name: /Code helper Read files/ })).toBeVisible()
  await user.clear(screen.getByRole('textbox'))
  await user.click(categories.getByRole('button', { name: 'All' }))
  expect(screen.getByRole('button', { name: /Document helper Read files/ })).toBeVisible()
  expect(screen.getByRole('button', { name: /Code helper Read files/ })).toBeVisible()
  await user.click(categories.getByRole('button', { name: 'Developer Tools' }))
  await user.click(screen.getByRole('button', { name: 'Skill source: Picks' }))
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
  await waitFor(() => expect(router.state.location.search).toEqual({ type: 'skill' }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  MockUseCacheUtils.resetMocks()
})

it('keeps older links working and the tabs in sync with the route', async () => {
  const user = userEvent.setup()
  marketplaceState.request.mockResolvedValue([])
  const router = await renderMarketplace('/app/marketplace?mcpView=sources')
  const types = await findTypes()
  const open = (search: Record<string, string>) =>
    act(async () => {
      await router.navigate({ to: '/app/marketplace', search })
    })

  // MCP sources sit behind the plugin tab now.
  expect(types.getByRole('radio', { name: 'Plugins' })).toBeChecked()
  expect(screen.getByRole('button', { name: 'Configure: ModelScope' })).toBeVisible()
  await user.click(screen.getByRole('button', { name: i18next.t('settings.plugins.back') }))
  await waitFor(() => expect(router.state.location.search).toEqual({}))
  expect(await screen.findByRole('button', { name: 'Install: Fetch' })).toBeVisible()

  await open({ type: 'mcp' })
  expect(types.getByRole('radio', { name: 'Plugins' })).toBeChecked()

  await user.click(types.getByRole('radio', { name: 'Agents' }))
  await waitFor(() => expect(router.state.location.search).toEqual({ type: 'agent' }))

  // Links from before plugins came first name only the skill source.
  await open({ source: 'skills.sh' })
  expect(types.getByRole('radio', { name: 'Skills' })).toBeChecked()
  await user.click(screen.getByRole('button', { name: 'Skill source: skills.sh' }))
  await user.click(screen.getByRole('menuitemradio', { name: 'Picks' }))
  await waitFor(() => expect(router.state.location.search).toEqual({ type: 'skill' }))
  expect(types.getByRole('radio', { name: 'Skills' })).toBeChecked()
  expect(screen.getByRole('button', { name: 'Skill source: Picks' })).toBeVisible()
})
