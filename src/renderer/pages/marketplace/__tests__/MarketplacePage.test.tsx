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

it('defers both catalogs and keeps the combined Agent count after leaving the tab', async () => {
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
  const agentTab = navigation.getByRole('button', { name: /^Agent / })
  expect(agentTab).toHaveAccessibleName('Agent —')
  expect(readTextFile).not.toHaveBeenCalled()

  await user.click(agentTab)
  await waitFor(() => expect(readTextFile).toHaveBeenCalledTimes(2))
  expect(agentTab).toHaveAccessibleName('Agent —')

  await act(async () => {
    assistants.resolve(JSON.stringify([{ id: 'writer', name: 'Writer' }]))
  })
  expect(await screen.findByText('Task Planner')).toBeVisible()
  expect(agentTab).toHaveAccessibleName('Agent 2')

  await user.click(navigation.getByRole('button', { name: /^Skill / }))
  expect(agentTab).toHaveAttribute('aria-pressed', 'false')
  expect(agentTab).toHaveAccessibleName('Agent 2')
})

async function leavePendingAgentTab() {
  const user = userEvent.setup()
  MockUseCacheUtils.setCacheValue('app.path.resources', '/resources')
  const agents = Promise.withResolvers<string>()
  const assistants = Promise.withResolvers<string>()
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(window.innerHeight)
  const readTextFile = vi
    .spyOn(fileUtils, 'readTextFile')
    .mockImplementation(async (path) =>
      path.endsWith('/marketplace-agents.json') ? agents.promise : assistants.promise
    )

  await renderMarketplace()
  const navigation = within(await screen.findByRole('navigation'))
  const agentTab = navigation.getByRole('button', { name: 'Agent —' })
  expect(readTextFile).not.toHaveBeenCalled()
  await user.click(agentTab)
  await waitFor(() => expect(readTextFile).toHaveBeenCalledTimes(2))
  expect(agentTab).toHaveAccessibleName('Agent —')
  await user.click(navigation.getByRole('button', { name: /^Skill / }))
  expect(agentTab).toHaveAttribute('aria-pressed', 'false')
  return { user, agentTab, agents, assistants, readTextFile }
}

const emptyAgents = JSON.stringify({ schemaVersion: 1, items: [] })
const writer = JSON.stringify([{ id: 'writer', name: 'Writer' }])

it('updates the inactive Agent count only after both reads finish and reuses the templates', async () => {
  const { user, agentTab, agents, assistants, readTextFile } = await leavePendingAgentTab()
  await act(async () => assistants.resolve(writer))
  expect(agentTab).toHaveAccessibleName('Agent —')
  await act(async () => agents.resolve(emptyAgents))
  expect(agentTab).toHaveAccessibleName('Agent 1')

  await user.click(agentTab)
  expect(screen.getByText('Writer')).toBeVisible()
  expect(agentTab).toHaveAccessibleName('Agent 1')
  expect(readTextFile).toHaveBeenCalledTimes(2)
})

it('shows zero on the inactive Agent tab when both catalogs finish empty', async () => {
  const { agentTab, agents, assistants } = await leavePendingAgentTab()
  await act(async () => agents.resolve(emptyAgents))
  expect(agentTab).toHaveAccessibleName('Agent —')
  await act(async () => assistants.resolve('[]'))
  expect(agentTab).toHaveAccessibleName('Agent 0')
})

it.each(['agent', 'assistant'])('allows retry after a background %s catalog failure', async (failed) => {
  const { user, agentTab, agents, assistants, readTextFile } = await leavePendingAgentTab()
  await act(async () => {
    const error = new Error('catalog unavailable')
    if (failed === 'agent') {
      agents.reject(error)
      assistants.resolve('[]')
    } else {
      agents.resolve(emptyAgents)
      assistants.reject(error)
    }
  })
  expect(agentTab).toHaveAccessibleName('Agent —')
  await user.click(agentTab)
  expect(readTextFile).toHaveBeenCalledTimes(2)
  const retry = within(screen.getByRole('alert')).getByRole('button', { name: 'Retry' })
  readTextFile.mockImplementation(async (path) => (path.endsWith('/marketplace-agents.json') ? emptyAgents : writer))
  await user.click(retry)
  expect(await screen.findByText('Writer')).toBeVisible()
  expect(agentTab).toHaveAccessibleName('Agent 1')
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('filters curated skills by category and search while keeping categories available', async () => {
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
  marketplaceState.data = [
    base,
    {
      ...base,
      id: 'dev',
      name: { en: 'Code helper', zh: null },
      domain: 'Developer Tools'
    },
    { ...base, id: 'web', name: { en: 'Website helper', zh: null }, domain: 'Web Development' },
    { ...base, id: 'plan', name: { en: 'Roadmap helper', zh: null }, domain: 'Product & Planning' }
  ]
  const router = await renderMarketplace()
  const navigation = within(await screen.findByRole('navigation'))
  expect(navigation.queryByRole('button', { name: /^All / })).not.toBeInTheDocument()
  expect(navigation.getByRole('button', { name: /^Skill / })).toHaveAttribute('aria-pressed', 'true')
  const categories = within(screen.getByRole('group', { name: 'Categories' }))
  expect(categories.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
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
  await user.click(screen.getByRole('button', { name: 'Team skills' }))
  expect(screen.queryByRole('group', { name: 'Categories' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: /Document helper Read files/ })).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Picks' }))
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

  await user.click(navigation.getByRole('button', { name: /^Skill / }))
  await waitFor(() => expect(router.state.location.search).toEqual({}))
  await act(async () => {
    await router.navigate({ to: '/app/marketplace', search: { mcpView: 'sources' } })
  })
  expect(navigation.getByRole('button', { name: /MCP/ })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('button', { name: 'More sources' })).toHaveAttribute('aria-pressed', 'true')

  await user.click(screen.getByRole('button', { name: 'Picks' }))
  await waitFor(() => expect(router.state.location.search).toEqual({ mcpView: 'curated' }))
  await act(async () => {
    await router.navigate({ to: '/app/marketplace', search: { mcpView: 'sources' } })
  })
  expect(screen.getByRole('button', { name: 'More sources' })).toHaveAttribute('aria-pressed', 'true')

  await act(async () => {
    await router.navigate({ to: '/app/marketplace', search: { type: 'skill', source: 'skills.sh' } })
  })
  expect(navigation.getByRole('button', { name: /^Skill / })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('button', { name: 'skills.sh' })).toHaveAttribute('aria-pressed', 'true')
})
