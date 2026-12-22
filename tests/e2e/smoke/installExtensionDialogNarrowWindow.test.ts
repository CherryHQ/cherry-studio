import type { Locator } from '@playwright/test'

import de from '../../../src/renderer/i18n/locales/de-de.json'
import ja from '../../../src/renderer/i18n/locales/ja-jp.json'
import pl from '../../../src/renderer/i18n/locales/pl-pl.json'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { type ElectronFixtures, expect, test } from './fixtures/electron.fixture'

async function openInstallDialog(
  { mainWindow, electronApp }: ElectronFixtures,
  language: 'de-DE' | 'ja-JP' | 'pl-PL',
  scope: 'skills' | 'plugins'
) {
  await mainWindow.evaluate(
    async ({ language, scope, version }) => {
      await window.api.preference.setMultiple({
        'app.privacy.policy_version': version,
        'app.onboarding.provider_setup.status': 'skipped',
        'app.language': language,
        'app.zoom_factor': 2
      })
      await window.api.ipcApi.request('tab.detach', {
        id: crypto.randomUUID(),
        url: `/app/marketplace/${scope}`,
        title: 'Extensions',
        type: 'route'
      })
    },
    { language, scope, version: LATEST_PRIVACY_POLICY_VERSION }
  )

  const detached = () => electronApp.windows().find((page) => page.url().includes('/windows/subWindow/'))
  await expect.poll(() => Boolean(detached())).toBe(true)
  const page = detached()!
  const win = await electronApp.browserWindow(page)
  await win.evaluate((window) => window.setContentSize(1000, 720))
  await page.getByTestId('extensions-add-menu-trigger').click()
  if (scope === 'skills') await page.getByTestId('extensions-add-package').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await win.evaluate((window) => {
    window.setContentSize(400, 300)
    window.webContents.setZoomFactor(2)
  })
  await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([200, 150])
  return dialog
}

async function scrollVerticallyTo(locator: Locator) {
  await locator.evaluate((element) => {
    element.scrollIntoView({ block: 'center' })
    // scrollIntoView can pan containers with hidden horizontal overflow.
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) ancestor.scrollLeft = 0
  })
}

test('the URL input and local folder tab can each be shown in full at 200% zoom', async ({
  mainWindow,
  electronApp
}) => {
  const dialog = await openInstallDialog({ mainWindow, electronApp }, 'de-DE', 'skills')
  for (const control of [
    dialog.getByRole('textbox', { name: de['settings.plugins.sourceUrl'], exact: true }),
    dialog.getByRole('tab', { name: de['settings.plugins.sourceLocalFolder'], exact: true })
  ]) {
    await scrollVerticallyTo(control)
    await expect.soft(control).toBeInViewport({ ratio: 1 })
  }
})

for (const [language, locale] of [
  ['pl-PL', pl],
  ['ja-JP', ja]
] as const) {
  test(`the full ${language} archive source label is readable at 200% zoom`, async ({ mainWindow, electronApp }) => {
    const dialog = await openInstallDialog({ mainWindow, electronApp }, language, 'plugins')
    const name = locale['extensions.install.source_file']
    const label = dialog.getByRole('tab', { name, exact: true }).getByText(name, { exact: true })
    await scrollVerticallyTo(label)
    await expect(label).toBeInViewport({ ratio: 1 })
  })
}
