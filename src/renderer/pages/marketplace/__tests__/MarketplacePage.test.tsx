import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { Route as MarketplaceRoute } from '@renderer/routes/app/marketplace.index'
import * as fileUtils from '@renderer/utils/file'
import type { MarketplaceSkill } from '@shared/types/skillMarketplace'

const marketplaceState = vi.hoisted(() => ({ data: [] as MarketplaceSkill[] }))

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

async function renderMarketplace() {
  const root = createRootRoute()
  const marketplace = createRoute({
    getParentRoute: () => root,
    path: '/app/marketplace',
    validateSearch: MarketplaceRoute.options.validateSearch,
    component: MarketplaceRoute.options.component
  })
  const router = createRouter({
    routeTree: root.addChildren([marketplace]),
    history: createMemoryHistory({ initialEntries: ['/app/marketplace'] })
  })
  await router.load()
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <RouterProvider router={router} />
    </SWRConfig>
  )
  return router
}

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
  const navigation = within(await screen.findByRole('navigation'))
  const agentTab = navigation.getByRole('button', { name: 'Agent' })
  expect(readTextFile).not.toHaveBeenCalled()

  await user.click(agentTab)
  await waitFor(() => expect(readTextFile).toHaveBeenCalledTimes(2))
  expect(agentTab).toHaveAccessibleName('Agent')

  await act(async () => {
    assistants.resolve(JSON.stringify([{ id: 'writer', name: 'Writer' }]))
  })
  expect(await screen.findByText('Task Planner')).toBeVisible()
  expect(agentTab).toHaveAccessibleName('Agent')

  await user.click(navigation.getByRole('button', { name: 'Skill' }))
  expect(agentTab).toHaveAttribute('aria-pressed', 'false')
  expect(agentTab).toHaveAccessibleName('Agent')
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
  await user.click(await screen.findByRole('button', { name: i18next.t('marketplace.type.agent') }))
  expect(await screen.findByRole('button', { name: label })).toBeVisible()
  expect(screen.getByText('Task Planner')).toBeVisible()
  await user.type(screen.getByRole('textbox'), label)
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

  await renderMarketplace()
  await user.click(await screen.findByRole('button', { name: 'Agent' }))
  expect(await screen.findByText('Task Planner')).toBeVisible()
  expect(within(cards()[0]).getByRole('button', { name: 'Add: Cherry Assistant' })).toBeEnabled()
  expect(screen.queryByText('Cherry Support')).not.toBeInTheDocument()

  await user.type(screen.getByRole('textbox'), 'cherry assistant')
  await waitFor(() => expect(cards()).toHaveLength(1))
  expect(screen.getByText('Cherry Assistant')).toBeVisible()
})

it('still offers Cherry Assistant when the template catalogs cannot be read', async () => {
  const user = userEvent.setup()
  MockUseCacheUtils.setCacheValue('app.path.resources', '/resources')
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(window.innerHeight)
  vi.spyOn(fileUtils, 'readTextFile').mockRejectedValue(new Error('missing'))

  await renderMarketplace()
  await user.click(await screen.findByRole('button', { name: 'Agent' }))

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
  const navigation = within(await screen.findByRole('navigation'))
  expect(navigation.queryByRole('button', { name: /^All / })).not.toBeInTheDocument()
  expect(navigation.getByRole('button', { name: 'Skill' })).toHaveAttribute('aria-pressed', 'true')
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
  await waitFor(() => expect(router.state.location.search).toEqual({}))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  MockUseCacheUtils.resetMocks()
})

it('keeps resource and MCP source choices in sync with the route when reopened', async () => {
  const user = userEvent.setup()
  const root = createRootRoute()
  const marketplace = createRoute({
    getParentRoute: () => root,
    path: '/app/marketplace',
    validateSearch: MarketplaceRoute.options.validateSearch,
    component: MarketplaceRoute.options.component
  })
  const router = createRouter({
    routeTree: root.addChildren([marketplace]),
    history: createMemoryHistory({ initialEntries: ['/app/marketplace?mcpView=sources'] })
  })
  await router.load()
  render(<RouterProvider router={router} />)
  const navigation = within(await screen.findByRole('navigation'))

  await user.click(navigation.getByRole('button', { name: 'Skill' }))
  await waitFor(() => expect(router.state.location.search).toEqual({}))
  await act(async () => {
    await router.navigate({ to: '/app/marketplace', search: { mcpView: 'sources' } })
  })
  expect(navigation.getByRole('button', { name: /MCP$/ })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('button', { name: 'More sources' })).toHaveAttribute('aria-pressed', 'true')

  await user.click(screen.getByRole('button', { name: 'Picks' }))
  await waitFor(() => expect(router.state.location.search).toEqual({ mcpView: 'curated' }))
  await act(async () => {
    await router.navigate({ to: '/app/marketplace', search: { mcpView: 'sources' } })
  })
  expect(screen.getByRole('button', { name: 'More sources' })).toHaveAttribute('aria-pressed', 'true')

  await user.click(navigation.getByRole('button', { name: 'Agent' }))
  await waitFor(() => expect(router.state.location.search).toEqual({ type: 'agent' }))
  await act(async () => {
    await router.navigate({ to: '/app/marketplace', search: { type: 'skill', source: 'skills.sh' } })
  })
  expect(navigation.getByRole('button', { name: 'Skill' })).toHaveAttribute('aria-pressed', 'true')
  await user.click(screen.getByRole('button', { name: 'Skill source: skills.sh' }))
  await user.click(screen.getByRole('menuitemradio', { name: 'Picks' }))
  await waitFor(() => expect(router.state.location.search).toEqual({}))
  expect(navigation.getByRole('button', { name: 'Skill' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('button', { name: 'Skill source: Picks' })).toBeVisible()
})
