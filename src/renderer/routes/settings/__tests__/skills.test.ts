import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet } from '@tanstack/react-router'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/pages/settings/SkillsSettings', () => ({ SkillsSettings: () => null }))
vi.mock('@renderer/pages/settings/SkillDetails/SkillDetails', () => ({ SkillDetails: () => null }))
vi.mock('@renderer/pages/settings/PluginsSettings/PluginsSettings', () => ({ PluginsSettings: () => null }))
vi.mock('@renderer/pages/settings/PluginsSettings/PluginSettingsDetail', () => ({ PluginSettingsDetail: () => null }))

import { Route as PluginsDetailRedirectRoute } from '../plugins.$pluginId'
import { Route as PluginsIndexRedirectRoute } from '../plugins.index'
import { Route as SkillDetailsRoute } from '../skills.$skillId'
import { Route as SkillsIndexRoute } from '../skills.index'

describe.each([
  { name: 'list', path: '/settings/skills', validateSearch: SkillsIndexRoute.options.validateSearch },
  { name: 'detail', path: '/settings/skills/skill-1', validateSearch: SkillDetailsRoute.options.validateSearch }
])('skill $name route search', ({ path, validateSearch }) => {
  async function readSearch(query: string) {
    const root = createRootRoute()
    const route = createRoute({ getParentRoute: () => root, path, validateSearch })
    const router = createRouter({
      routeTree: root.addChildren([route]),
      history: createMemoryHistory({ initialEntries: [`${path}${query}`] })
    })
    await router.load()
    return router.state.matches.at(-1)?.search
  }

  it.each(['invalid', '42', '%5B%5D'])('falls back to all for an invalid scope: %s', async (scope) => {
    expect(await readSearch(`?scope=${scope}`)).toMatchObject({ scope: 'all' })
  })

  it.each(['all', 'system', 'builtin'])('preserves the selected scope: %s', async (scope) => {
    expect(await readSearch(`?scope=${scope}`)).toMatchObject({ scope })
  })
})

describe('legacy skills and plugins redirects', () => {
  function createRedirectRouter(initialEntry: string) {
    const root = createRootRoute()
    const settingsSkills = createRoute({ getParentRoute: () => root, path: '/settings/skills', component: Outlet })
    const settingsSkillsIndex = createRoute({
      getParentRoute: () => settingsSkills,
      path: '/',
      validateSearch: SkillsIndexRoute.options.validateSearch,
      beforeLoad: (ctx) => {
        SkillsIndexRoute.options.beforeLoad?.(ctx as never)
      }
    })
    const settingsSkillsDetail = createRoute({
      getParentRoute: () => settingsSkills,
      path: '$skillId',
      validateSearch: SkillDetailsRoute.options.validateSearch,
      beforeLoad: (ctx) => {
        SkillDetailsRoute.options.beforeLoad?.(ctx as never)
      }
    })
    const settingsPlugins = createRoute({
      getParentRoute: () => root,
      path: '/settings/plugins',
      component: Outlet
    })
    const settingsPluginsIndex = createRoute({
      getParentRoute: () => settingsPlugins,
      path: '/',
      beforeLoad: (ctx) => {
        PluginsIndexRedirectRoute.options.beforeLoad?.(ctx as never)
      }
    })
    const settingsPluginsDetail = createRoute({
      getParentRoute: () => settingsPlugins,
      path: '$pluginId',
      beforeLoad: (ctx) => {
        PluginsDetailRedirectRoute.options.beforeLoad?.(ctx as never)
      }
    })

    const appMarketplace = createRoute({ getParentRoute: () => root, path: '/app/marketplace', component: Outlet })
    const appSkillsIndex = createRoute({
      getParentRoute: () => appMarketplace,
      path: 'skills',
      validateSearch: SkillsIndexRoute.options.validateSearch
    })
    const appSkillsDetail = createRoute({
      getParentRoute: () => appMarketplace,
      path: 'skills/$skillId',
      validateSearch: SkillDetailsRoute.options.validateSearch
    })
    const appPluginsIndex = createRoute({ getParentRoute: () => appMarketplace, path: 'plugins' })
    const appPluginsDetail = createRoute({ getParentRoute: () => appMarketplace, path: 'plugins/$pluginId' })

    return createRouter({
      routeTree: root.addChildren([
        settingsSkills.addChildren([settingsSkillsIndex, settingsSkillsDetail]),
        settingsPlugins.addChildren([settingsPluginsIndex, settingsPluginsDetail]),
        appMarketplace.addChildren([appSkillsIndex, appSkillsDetail, appPluginsIndex, appPluginsDetail])
      ]),
      history: createMemoryHistory({ initialEntries: [initialEntry] })
    })
  }

  it.each([
    ['/settings/skills?scope=system', '/app/marketplace/skills', { scope: 'system' }],
    ['/settings/skills/skill-1?scope=builtin', '/app/marketplace/skills/skill-1', { scope: 'builtin' }],
    ['/settings/plugins', '/app/marketplace/plugins', {}],
    ['/settings/plugins/plug-1', '/app/marketplace/plugins/plug-1', {}]
  ])('redirects %s to %s', async (from, to, expectedSearch) => {
    const router = createRedirectRouter(from)
    await router.load()
    expect(router.state.location.pathname).toBe(to)
    expect(router.state.matches.at(-1)?.search).toMatchObject(expectedSearch)
  })
})
