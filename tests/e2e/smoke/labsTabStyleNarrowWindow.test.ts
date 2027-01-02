import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

test('detached Labs keeps both tab styles clickable at minimum width and 130% zoom', async ({
  mainWindow,
  electronApp
}) => {
  await mainWindow.evaluate(async (version) => {
    await window.api.preference.setMultiple({
      'app.privacy.policy_version': version,
      'app.onboarding.provider_setup.status': 'skipped',
      'app.language': 'en-US',
      'app.zoom_factor': 1.3,
      'ui.tabs.connected': false
    })
    await window.api.ipcApi.request('tab.detach', {
      id: crypto.randomUUID(),
      url: '/settings/labs',
      title: 'Labs',
      type: 'route'
    })
  }, LATEST_PRIVACY_POLICY_VERSION)

  const detached = () => electronApp.windows().find((page) => page.url().includes('/windows/subWindow/'))
  await expect.poll(() => Boolean(detached())).toBe(true)
  const page = detached()!
  const win = await electronApp.browserWindow(page)
  const row = page.locator('#setting-labs-tab-style')
  await expect(row).toBeVisible()
  await win.evaluate((w) => w.setContentSize(400, 720))
  await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(315)

  async function checkOptions() {
    const width = await page.evaluate(() => innerWidth)
    for (const name of ['Connected', 'Floating']) {
      const option = row.getByRole('radio', { name })
      await expect(option).toBeVisible()
      const box = await option.boundingBox()
      if (!box) throw new Error(name + ' has no layout box')
      const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
      const hit = await option.evaluate((el, { x, y }) => el.contains(document.elementFromPoint(x, y)), center)
      expect(hit, JSON.stringify({ name, width, box, hit })).toBe(true)
      await expect(option).toBeInViewport({ ratio: 1 })
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(width)
      await page.mouse.click(center.x, center.y)
      await expect(option).toHaveAttribute('aria-checked', 'true')
      await expect
        .poll(() => mainWindow.evaluate(() => window.api.preference.get('ui.tabs.connected')))
        .toBe(name === 'Connected')
      if (name === 'Connected') {
        await page.reload()
        await expect(option).toBeChecked()
      }
    }
    const content = uiLocator(page, 'settings.content')
    expect(await content.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  }

  await checkOptions()
  const navigation = uiLocator(page, 'settings.navigation')
  await expect(navigation).toBeHidden()
  const toggle = page.getByRole('button', { name: 'Settings', exact: true })
  await toggle.click()
  await expect(navigation).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(navigation).toBeHidden()
  await toggle.click()
  await navigation.getByRole('button', { name: 'Appearance' }).click()
  await expect(navigation).toBeHidden()
  await page.getByRole('button', { name: 'Search settings' }).click()
  await page.getByPlaceholder('Search settings').fill('Tab style')
  await page.getByRole('option').filter({ hasText: 'Tab style' }).first().click()
  await expect(row).toHaveClass(/search-hit-highlight/)
  await expect(row).toBeInViewport()
  await mainWindow.evaluate(() => window.api.preference.set('app.zoom_factor', 1))
  // Programmatic resizing skips the native will-resize event that reapplies the preference.
  await win.evaluate((w) => w.webContents.setZoomFactor(1))
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(400)
  await checkOptions()
  await win.evaluate((w) => w.setContentSize(1000, 720))
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1000)
  await expect(navigation).toBeVisible()
  await checkOptions()
})
