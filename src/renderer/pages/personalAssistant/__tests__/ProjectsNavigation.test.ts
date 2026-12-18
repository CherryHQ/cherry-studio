import { expect, it } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import { getDefaultRouteTitle } from '@renderer/utils/routeTitle'
import { getSidebarApp, getSidebarDefaultLandingUrl, resolveSidebarActiveItem } from '@renderer/utils/sidebar'
import { createSidebarShortcutId, type SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'
import { isKnownNavigationPath } from '@shared/utils/navigationPath'

it('registers Projects as an addable app while preserving the existing empty startup fallback', async () => {
  const target = {
    kind: 'resource',
    locator: { providerId: 'core.app', resourceId: 'projects' }
  } satisfies SidebarShortcutTarget
  const shortcut = { id: createSidebarShortcutId(target), type: 'shortcut', target }
  const url = '/app/projects?workspaceId=project%2Fa&view=overview'
  expect(getSidebarApp('projects')?.routePrefix).toBe('/app/projects')
  expect(resolveSidebarActiveItem(url)).toBe('projects')
  await i18n.loadLanguages(['en-US', 'zh-CN'])
  expect(getDefaultRouteTitle(url, 'en-US')).toBe('Projects')
  expect(getDefaultRouteTitle(url, 'zh-CN')).toBe('项目')
  expect(isKnownNavigationPath(url)).toBe(true)
  expect(getSidebarDefaultLandingUrl([shortcut], 'default')).toBe('')
})
