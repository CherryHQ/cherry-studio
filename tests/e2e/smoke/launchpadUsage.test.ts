import type { Page } from '@playwright/test'

import uiLocale from '../../../src/renderer/i18n/locales/en-us.json'
import { ThemeMode } from '../../../src/shared/data/preference/preferenceTypes'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

const usageTile = (page: Page) =>
  uiLocator(page, 'app.content')
    .locator('button[data-dnd-row-control]')
    .filter({ hasText: uiLocale['settings.usage.title'] })

const usageOverview = (page: Page) => uiLocator(page, 'settings.content').locator('#setting-usage-overview:visible')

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

async function openLaunchpad(page: Page) {
  await page.evaluate(() => window.api.ipcApi.request('navigation.open_route_in_main', { path: '/app/launchpad' }))
  await expect(page.getByRole('heading', { name: uiLocale['launchpad.apps'], exact: true })).toBeVisible()
}

test('launchpad omits the usage tile and /app/usage redirects to Settings › Usage', async ({ mainWindow: page }) => {
  await prepare(page)
  await openLaunchpad(page)

  await expect(usageTile(page)).toHaveCount(0)

  await page.evaluate(() => window.api.ipcApi.request('navigation.open_route_in_main', { path: '/app/usage' }))
  await expect(usageOverview(page)).toBeVisible()
  const usageNavButton = uiLocator(page, 'settings.navigation').getByRole('button', {
    name: uiLocale['settings.usage.title'],
    exact: true
  })
  await expect(usageNavButton).toBeVisible()

  await page.evaluate(() => window.api.ipcApi.request('navigation.open_route_in_main', { path: '/settings/general' }))
  await expect(usageOverview(page)).toHaveCount(0)
  await usageNavButton.click()
  await expect(usageOverview(page)).toBeVisible()
})

test('usage page renders in Settings across light and dark themes', async ({ mainWindow: page }, testInfo) => {
  await prepare(page)

  await page.evaluate((theme) => window.api.preference.set('ui.theme_mode', theme), ThemeMode.dark)
  await page.reload()
  await waitForShell(page)
  await page.evaluate(() => window.api.ipcApi.request('navigation.open_route_in_main', { path: '/settings/usage' }))
  await expect(usageOverview(page)).toBeVisible()
  await expect(page.locator('body')).toHaveClass(/dark/)
  const darkScreenshot = testInfo.outputPath('usage-dark.png')
  await page.screenshot({ path: darkScreenshot })
  await testInfo.attach('usage-dark', { path: darkScreenshot, contentType: 'image/png' })

  await page.evaluate((theme) => window.api.preference.set('ui.theme_mode', theme), ThemeMode.light)
  await page.reload()
  await waitForShell(page)
  await page.evaluate(() => window.api.ipcApi.request('navigation.open_route_in_main', { path: '/settings/usage' }))
  await expect(usageOverview(page)).toBeVisible()
  await expect(page.locator('body')).toHaveClass(/light/)
  const lightScreenshot = testInfo.outputPath('usage-light.png')
  await page.screenshot({ path: lightScreenshot })
  await testInfo.attach('usage-light', { path: lightScreenshot, contentType: 'image/png' })
})
