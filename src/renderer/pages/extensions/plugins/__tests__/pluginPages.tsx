import {
  type AnyRoute,
  createMemoryHistory,
  createRootRoute,
  createRouter,
  Outlet,
  RouterProvider
} from '@tanstack/react-router'
import { render } from '@testing-library/react'
import { SWRConfig } from 'swr'

import { Route as LayoutRoute } from '../../../../routes/app/marketplace'
import { Route as PluginRoute } from '../../../../routes/app/marketplace/plugins.$pluginId'
import { Route as TopicRoute } from '../../../../routes/app/marketplace/plugins.$pluginId.$topicId'

/** Renders the plugin pages with their real routes. */
export function openAt(...addresses: string[]) {
  const root = createRootRoute({ component: Outlet })
  const attach = (route: unknown, path: string, parent: () => AnyRoute) =>
    (route as AnyRoute).update({ id: path, path, getParentRoute: parent } as never)
  const layout = attach(LayoutRoute, '/app/marketplace', () => root)
  const plugin = attach(PluginRoute, '/plugins/$pluginId', () => layout)
  const topic = attach(TopicRoute, '/$topicId', () => plugin)
  const router = createRouter({
    routeTree: root.addChildren([layout.addChildren([plugin.addChildren([topic])])]),
    history: createMemoryHistory({ initialEntries: addresses })
  })
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <RouterProvider router={router as never} />
    </SWRConfig>
  )
  return { router, address: () => router.state.location.pathname }
}
