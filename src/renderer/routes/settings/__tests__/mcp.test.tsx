import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider
} from '@tanstack/react-router'
import { act, cleanup, render, screen } from '@testing-library/react'
import i18next from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import SettingsPage from '@renderer/pages/settings/SettingsPage'
import { OPEN_MAIN_ROUTE_EVENT, type OpenMainRouteEvent, openRoute } from '@renderer/services/mainWindowNavigation'

import { Route as MarketplaceIndexRoute } from '../../app/marketplace.index'
import { Route as AppMcpDetailRoute } from '../../app/marketplace/mcp.$serverId'
import { Route as AppMcpIndexRoute } from '../../app/marketplace/mcp.index'
import { Route } from '../mcp'
import { redirectToMcpServers } from '../mcp.index'
import { redirectToMcpProvider } from '../mcp/$'
import { redirectToMcpCatalog } from '../mcp/builtin'
import { redirectToMcpSources } from '../mcp/marketplaces'
import { Route as McpInstallRoute } from '../mcp/mcp-install'
import { Route as NpxSearchRoute } from '../mcp/npx-search'
import { Route as ServersRoute } from '../mcp/servers'
import { Route as DetailRoute } from '../mcp/settings.$serverId'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@renderer/pages/settings/McpSettings/McpServersList', () => ({ default: () => <h1>Server content</h1> }))
vi.mock('@renderer/pages/settings/McpSettings/McpSettings', () => ({ default: () => <h1>Server details</h1> }))
vi.mock('@renderer/pages/marketplace/MarketplacePage', () => ({ default: () => <h1>Marketplace content</h1> }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn().mockResolvedValue(undefined) } }))

function createMcpRouter(initialEntry: string) {
  const root = createRootRoute()
  const settings = createRoute({ getParentRoute: () => root, path: '/settings', component: SettingsPage })
  const prompts = createRoute({
    getParentRoute: () => settings,
    path: 'prompts',
    component: () => <h1>Prompt content</h1>
  })
  const mcp = createRoute({ getParentRoute: () => settings, path: '/mcp', component: Route.options.component })
  const index = createRoute({ getParentRoute: () => mcp, path: '/', beforeLoad: redirectToMcpServers })
  const servers = createRoute({
    getParentRoute: () => mcp,
    path: 'servers',
    validateSearch: ServersRoute.options.validateSearch,
    beforeLoad: (ctx) => {
      ServersRoute.options.beforeLoad?.(ctx as never)
    }
  })
  const detail = createRoute({
    getParentRoute: () => mcp,
    path: 'settings/$serverId',
    validateSearch: DetailRoute.options.validateSearch,
    beforeLoad: (ctx) => {
      DetailRoute.options.beforeLoad?.(ctx as never)
    }
  })
  const mcpInstall = createRoute({
    getParentRoute: () => mcp,
    path: 'mcp-install',
    beforeLoad: (ctx) => {
      McpInstallRoute.options.beforeLoad?.(ctx as never)
    }
  })
  const npxSearch = createRoute({
    getParentRoute: () => mcp,
    path: 'npx-search',
    beforeLoad: (ctx) => {
      NpxSearchRoute.options.beforeLoad?.(ctx as never)
    }
  })
  const builtin = createRoute({
    getParentRoute: () => mcp,
    path: 'builtin',
    beforeLoad: redirectToMcpCatalog
  })
  const markets = createRoute({
    getParentRoute: () => mcp,
    path: 'marketplaces',
    beforeLoad: redirectToMcpSources
  })
  const provider = createRoute({
    getParentRoute: () => mcp,
    path: '$',
    beforeLoad: ({ params }) => redirectToMcpProvider(params._splat)
  })
  const marketplace = createRoute({
    getParentRoute: () => root,
    path: '/app/marketplace',
    component: () => <Outlet />
  })
  const marketplaceIndex = createRoute({
    getParentRoute: () => marketplace,
    path: '/',
    validateSearch: MarketplaceIndexRoute.options.validateSearch,
    component: MarketplaceIndexRoute.options.component
  })
  const marketplaceMcp = createRoute({
    getParentRoute: () => marketplace,
    path: 'mcp',
    validateSearch: AppMcpIndexRoute.options.validateSearch,
    component: () => <h1>Server content</h1>
  })
  const marketplaceMcpDetail = createRoute({
    getParentRoute: () => marketplace,
    path: 'mcp/$serverId',
    validateSearch: AppMcpDetailRoute.options.validateSearch,
    component: () => <h1>Server details</h1>
  })
  return createRouter({
    routeTree: root.addChildren([
      settings.addChildren([
        prompts,
        mcp.addChildren([index, servers, detail, mcpInstall, npxSearch, builtin, markets, provider])
      ]),
      marketplace.addChildren([marketplaceIndex, marketplaceMcp, marketplaceMcpDetail])
    ]),
    history: createMemoryHistory({ initialEntries: [initialEntry] })
  })
}

beforeEach(async () => {
  await i18next.changeLanguage('en-us')
  vi.stubGlobal('scrollTo', vi.fn())
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('MCP navigation', () => {
  it.each(['/settings/mcp', '/settings/mcp/servers', '/settings/mcp/mcp-install', '/settings/mcp/npx-search'])(
    'redirects %s transparently to /app/marketplace/mcp without Settings chrome',
    async (path) => {
      const router = createMcpRouter(path)
      await router.load()
      render(<RouterProvider router={router} />)
      expect(await screen.findByRole('heading', { name: 'Server content' })).toBeVisible()
      expect(router.state.location.pathname).toBe('/app/marketplace/mcp')
      expect(screen.queryByRole('button', { name: 'Search settings' })).not.toBeInTheDocument()
    }
  )

  it('preserves protocolInstallRequestId and autoEnable search params across legacy redirects', async () => {
    const requestId = '11111111-1111-4111-8111-111111111111'
    const serversRouter = createMcpRouter(`/settings/mcp/servers?protocolInstallRequestId=${requestId}`)
    await serversRouter.load()
    expect(serversRouter.state.location.pathname).toBe('/app/marketplace/mcp')
    expect(serversRouter.state.matches.at(-1)?.search).toEqual({ protocolInstallRequestId: requestId })

    const detailRouter = createMcpRouter('/settings/mcp/settings/server-1?autoEnable=true')
    await detailRouter.load()
    render(<RouterProvider router={detailRouter} />)
    expect(await screen.findByRole('heading', { name: 'Server details' })).toBeVisible()
    expect(detailRouter.state.location.pathname).toBe('/app/marketplace/mcp/server-1')
    expect(detailRouter.state.matches.at(-1)?.search).toEqual({ autoEnable: 'true' })
  })

  it('routes openRoute from Settings to /app/marketplace/mcp and omits MCP from the Settings menu', async () => {
    const router = createMcpRouter('/settings/prompts')
    await router.load()
    render(<RouterProvider router={router} />)
    expect(screen.queryByRole('button', { name: /MCP/ })).not.toBeInTheDocument()

    let navigation: Promise<unknown> | undefined
    const listener = (event: Event) => {
      event.preventDefault()
      const [to, search] = (event as OpenMainRouteEvent).detail.path.split('?')
      navigation = router.navigate({ to, search: Object.fromEntries(new URLSearchParams(search)) })
    }
    window.addEventListener(OPEN_MAIN_ROUTE_EVENT, listener)
    try {
      await act(async () => {
        openRoute('/settings/mcp/servers')
        await navigation
      })
    } finally {
      window.removeEventListener(OPEN_MAIN_ROUTE_EVENT, listener)
    }
    expect(await screen.findByRole('heading', { name: 'Server content' })).toBeVisible()
    expect(router.state.location.pathname).toBe('/app/marketplace/mcp')

    await act(async () => {
      await router.navigate({ to: '/settings/mcp/settings/$serverId', params: { serverId: 'server-1' } })
    })
    expect(await screen.findByRole('heading', { name: 'Server details' })).toBeVisible()
    expect(router.state.location.pathname).toBe('/app/marketplace/mcp/server-1')
  })

  it.each([
    ['/settings/mcp/builtin', { mcpView: 'curated' }],
    ['/settings/mcp/marketplaces', { mcpView: 'sources' }],
    ['/settings/mcp/bailian', { mcpView: 'sources', mcpProvider: 'bailian' }],
    ['/settings/mcp/modelscope', { mcpView: 'sources', mcpProvider: 'modelscope' }]
  ])('opens the corresponding marketplace view for the old discovery URL %s', async (path, search) => {
    const router = createMcpRouter(path)
    await router.load()
    render(<RouterProvider router={router} />)
    expect(await screen.findByRole('heading', { name: 'Marketplace content' })).toBeVisible()
    expect(router.state.location.pathname).toBe('/app/marketplace')
    expect(router.state.matches.at(-1)?.search).toMatchObject(search)
  })
})
