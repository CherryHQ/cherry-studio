import type { Page } from '@playwright/test'

import uiLocale from '../../../src/renderer/i18n/locales/en-us.json'
import { ThemeMode } from '../../../src/shared/data/preference/preferenceTypes'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'
import { openSettings } from './utils/navigation'
import { uiLocator } from './utils/uiLocator'

const usageLabel = uiLocale['settings.usage.title']

const usageOverview = (page: Page) => page.locator('#setting-usage-overview:visible').first()

async function waitForShell(page: Page) {
  await expect(uiLocator(page, 'app.content').first()).toBeVisible({ timeout: 60000 })
}

async function prepare(page: Page) {
  await page.waitForFunction(() => Boolean(window.api?.preference))
  await page.evaluate(async (version) => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.onboarding.provider_setup.status': 'skipped',
      'app.privacy.policy_version': version
    })
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()
  await waitForShell(page)
}

async function openRoute(page: Page, path: string) {
  await page.evaluate((path) => window.api.ipcApi.request('navigation.open_route_in_main', { path }), path)
}

test('usage opens from Settings and is not a launchpad tile', async ({ mainWindow: page }) => {
  await prepare(page)

  await openRoute(page, '/app/launchpad')
  await expect(page.getByRole('heading', { name: uiLocale['launchpad.apps'], exact: true })).toBeVisible()
  await expect(
    uiLocator(page, 'app.content').locator('button[data-dnd-row-control]').filter({ hasText: usageLabel })
  ).toHaveCount(0)

  await openSettings(page)
  await uiLocator(page, 'settings.navigation').getByRole('button', { name: usageLabel, exact: true }).click()
  await expect(uiLocator(page, 'settings.content').locator('#setting-usage-overview')).toBeVisible()
})

test('an existing usage sidebar pin still opens the usage page', async ({ mainWindow: page }) => {
  await prepare(page)
  await page.evaluate(async () => {
    const shortcuts = await window.api.preference.get('ui.sidebar_shortcut')
    const target = { kind: 'resource' as const, locator: { providerId: 'core.app', resourceId: 'usage' } }
    await window.api.preference.set('ui.sidebar_shortcut', [
      ...shortcuts,
      { type: 'shortcut' as const, id: 'sidebar-shortcut:core.app:usage', target }
    ])
  })

  const sidebarEntry = uiLocator(page, 'app.sidebar').getByLabel(usageLabel, { exact: true })
  await expect(sidebarEntry).toBeVisible()
  await sidebarEntry.click()
  await expect(usageOverview(page)).toBeVisible()
})

test('usage page renders in light and dark themes', async ({ mainWindow: page }, testInfo) => {
  await prepare(page)

  for (const theme of [ThemeMode.dark, ThemeMode.light]) {
    await page.evaluate((theme) => window.api.preference.set('ui.theme_mode', theme), theme)
    await page.reload()
    await waitForShell(page)
    await openRoute(page, '/settings/usage')
    await expect(usageOverview(page)).toBeVisible()
    await expect(page.locator('body')).toHaveClass(new RegExp(theme))
    const screenshot = testInfo.outputPath(`usage-${theme}.png`)
    await page.screenshot({ path: screenshot })
    await testInfo.attach(`usage-${theme}`, { path: screenshot, contentType: 'image/png' })
  }
})
