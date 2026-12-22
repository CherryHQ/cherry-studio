import { createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router'
import { describe, expect, it } from 'vitest'

import { Route } from '../device-connections'

describe('legacy Settings device connections route', () => {
  it('redirects old links to the Phone Remote app', async () => {
    const root = createRootRoute()
    const settingsEntry = createRoute({
      getParentRoute: () => root,
      path: '/settings/device-connections',
      beforeLoad: (ctx) => {
        Route.options.beforeLoad?.(ctx as never)
      }
    })
    const phoneRemote = createRoute({ getParentRoute: () => root, path: '/app/phone-remote' })
    const router = createRouter({
      routeTree: root.addChildren([settingsEntry, phoneRemote]),
      history: createMemoryHistory({ initialEntries: ['/settings/device-connections'] })
    })
    await router.load()

    expect(router.state.location.pathname).toBe('/app/phone-remote')
  })
})
