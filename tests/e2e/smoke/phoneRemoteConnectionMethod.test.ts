import en from '../../../src/renderer/i18n/locales/en-us.json'
import fr from '../../../src/renderer/i18n/locales/fr-fr.json'
import it from '../../../src/renderer/i18n/locales/it-it.json'
import pt from '../../../src/renderer/i18n/locales/pt-pt.json'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { type ElectronFixtures, expect, test } from './fixtures/electron.fixture'

async function openPhoneRemote(
  { mainWindow, electronApp }: ElectronFixtures,
  language: 'en-US' | 'fr-FR' | 'it-IT' | 'pt-PT'
) {
  await mainWindow.evaluate(
    async ({ version, language, font, title }) => {
      await window.api.preference.setMultiple({
        'app.privacy.policy_version': version,
        'app.onboarding.provider_setup.status': 'skipped',
        'app.language': language,
        ...(language !== 'en-US' && { 'ui.theme_user.font_family': font }),
        'app.zoom_factor': 2,
        'feature.remote_access.relay_mode': 'official'
      })
      await window.api.ipcApi.request('tab.detach', {
        id: crypto.randomUUID(),
        url: '/app/phone-remote',
        title,
        type: 'route'
      })
    },
    {
      version: LATEST_PRIVACY_POLICY_VERSION,
      language,
      title: { 'en-US': en, 'fr-FR': fr, 'it-IT': it, 'pt-PT': pt }[language]['deviceConnections.title'],
      font: process.platform === 'darwin' ? 'Menlo' : process.platform === 'win32' ? 'Courier New' : 'DejaVu Sans Mono'
    }
  )

  const detached = () => electronApp.windows().find((page) => page.url().includes('/windows/subWindow/'))
  await expect.poll(() => Boolean(detached())).toBe(true)
  const page = detached()!
  const win = await electronApp.browserWindow(page)
  await win.evaluate((window) => {
    window.setContentSize(400, 300)
    window.webContents.setZoomFactor(2)
  })
  await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([200, 150])

  return page
}

test('keeps the focused connection method readable in the smallest detached window at 200% zoom', async ({
  mainWindow,
  electronApp
}) => {
  const page = await openPhoneRemote({ mainWindow, electronApp }, 'en-US')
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

for (const [language, messages] of [
  ['fr-FR', fr],
  ['it-IT', it],
  ['pt-PT', pt]
] as const) {
  test(`keeps the wrapped ${language} pairing heading in view on the first Tab at 400×300 and 200% zoom`, async ({
    mainWindow,
    electronApp
  }) => {
    const page = await openPhoneRemote({ mainWindow, electronApp }, language)
    const heading = page.getByRole('heading', { level: 2, name: messages['deviceConnections.pairing.title'] })
    const method = page.getByRole('combobox', { name: messages['deviceConnections.relay.method'] })
    const viewport = page.locator('[data-slot="scroll-area-viewport"]').filter({ has: heading })
    await page.getByRole('button', { name: messages['deviceConnections.guide.continue'] }).press('Enter')
    await expect(heading).toBeInViewport({ ratio: 1 })
    expect(await heading.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(25)
    const before = await viewport.evaluate((el) => ({ height: el.clientHeight, scrollTop: el.scrollTop }))
    expect(before.height).toBe(112)

    await page.keyboard.press('Tab')
    await expect(method).toBeFocused()
    await expect(method).toBeInViewport({ ratio: 1 })
    expect(await viewport.evaluate((el) => el.scrollTop)).toBe(before.scrollTop)
    await expect(heading).toBeInViewport({ ratio: 1 })

    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name: messages['deviceConnections.setup.login'] })).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(method).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(
      page.getByRole('button', { name: messages['deviceConnections.guide.stepDownload'], exact: true })
    ).toBeFocused()
  })
}
