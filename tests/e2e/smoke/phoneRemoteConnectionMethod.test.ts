import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'

test('keeps the focused connection method readable in the smallest detached window at 200% zoom', async ({
  mainWindow,
  electronApp
}) => {
  await mainWindow.evaluate(async (version) => {
    await window.api.preference.setMultiple({
      'app.privacy.policy_version': version,
      'app.onboarding.provider_setup.status': 'skipped',
      'app.language': 'en-US',
      'app.zoom_factor': 2,
      'feature.remote_access.relay_mode': 'official'
    })
    await window.api.ipcApi.request('tab.detach', {
      id: crypto.randomUUID(),
      url: '/app/phone-remote',
      title: 'Phone Remote',
      type: 'route'
    })
  }, LATEST_PRIVACY_POLICY_VERSION)

  const detached = () => electronApp.windows().find((page) => page.url().includes('/windows/subWindow/'))
  await expect.poll(() => Boolean(detached())).toBe(true)
  const page = detached()!
  const win = await electronApp.browserWindow(page)
  await win.evaluate((window) => {
    window.setContentSize(400, 300)
    window.webContents.setZoomFactor(2)
  })
  await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([200, 150])

  await page.getByRole('button', { name: 'Already installed, pair device' }).click()
  const method = page.getByRole('combobox', { name: 'Connection method' })
  await method.evaluate((element) => element.scrollIntoView({ block: 'center' }))
  await method.press('Space')

  const official = page.getByRole('option', { name: 'Cherry Remote Control' })
  await expect(official).toBeFocused()
  await expect.soft(official).toBeInViewport({ ratio: 0.99 })

  await page.keyboard.press('ArrowDown')
  const custom = page.getByRole('option', { name: 'Custom', exact: true })
  await expect(custom).toBeFocused()
  await expect.soft(custom).toBeInViewport({ ratio: 0.99 })
})
