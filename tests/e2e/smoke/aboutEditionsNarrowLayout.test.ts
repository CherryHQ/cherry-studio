import { writeFile } from 'node:fs/promises'

import de from '../../../src/renderer/i18n/locales/de-de.json'
import en from '../../../src/renderer/i18n/locales/en-us.json'
import fr from '../../../src/renderer/i18n/locales/fr-fr.json'
import it from '../../../src/renderer/i18n/locales/it-it.json'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'
import { openSettings } from './utils/navigation'
import { uiLocator } from './utils/uiLocator'

test('keeps long editions titles between both icons in narrow detached settings (#28136)', async ({
  electronApp,
  mainWindow
}, testInfo) => {
  await mainWindow.evaluate(async (policy) => {
    await window.api.preference.set('app.privacy.policy_version', policy)
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('app.zoom_factor', 1.2)
  }, LATEST_PRIVACY_POLICY_VERSION)
  await mainWindow.reload()
  await openSettings(mainWindow)
  await uiLocator(mainWindow, 'app.tab-bar')
    .getByRole('button', { name: en['tab.open_in_new_window'], exact: true })
    .click()

  // Settings can move into a prewarmed window before a new standby appears.
  const settingsWindow = async () => {
    for (const candidate of electronApp.windows()) {
      if (candidate.url().includes('/windows/subWindow/') && (await uiLocator(candidate, 'settings.view').isVisible()))
        return candidate
    }
    return undefined
  }
  await expect.poll(settingsWindow).toBeTruthy()
  const page = (await settingsWindow())!
  await uiLocator(page, 'settings.navigation')
    .getByRole('button', { name: en['settings.about.label'], exact: true })
    .click()
  const win = await electronApp.browserWindow(page)
  for (const width of [432, 960]) {
    const zoomAfterResize = await win.evaluate((window, width) => {
      window.setContentSize(width, 720)
      const zoom = window.webContents.getZoomFactor()
      window.webContents.setZoomFactor(1.2)
      return zoom
    }, width)
    await expect
      .poll(async () => Math.abs((await page.evaluate(() => innerWidth)) - width / 1.2))
      .toBeLessThanOrEqual(1)

    for (const [language, catalog] of [
      ['it-IT', it],
      ['de-DE', de],
      ['fr-FR', fr]
    ] as const) {
      await page.evaluate((locale) => window.api.preference.set('app.language', locale), language)
      const title = catalog['settings.about.editions.title']
      const button = page.getByRole('button', { name: title, exact: true })
      await expect(button).toHaveText(title)
      await button.evaluate(async (element) => {
        await document.fonts.ready
        element.scrollIntoView({ block: 'center', behavior: 'instant' })
      })
      await expect(button).toBeInViewport({ ratio: 1 })
      const metrics = await button.evaluate((element, title) => {
        const [start, end] = element.querySelectorAll('svg')
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
        let text = walker.nextNode()
        while (text && text.textContent !== title) text = walker.nextNode()
        if (!text) throw new Error('Missing editions title')
        const range = document.createRange()
        range.selectNodeContents(text)
        const style = getComputedStyle(text.parentElement!)
        const bounds = element.getBoundingClientRect()
        return {
          viewport: innerWidth,
          width: bounds.width,
          startRight: start.getBoundingClientRect().right,
          endLeft: end.getBoundingClientRect().left,
          lines: Array.from(range.getClientRects(), ({ left, right, top, bottom }) => ({
            left,
            right,
            inside: top >= bounds.top - 1 && bottom <= bounds.bottom + 1
          })),
          overflow: element.scrollWidth - element.clientWidth,
          labelOverflow: style.overflow,
          textOverflow: style.textOverflow
        }
      }, title)
      const zoom = await win.evaluate((window) => window.webContents.getZoomFactor())
      await writeFile(
        testInfo.outputPath(`${language}-${width}.json`),
        JSON.stringify({ zoomAfterResize, zoom, ...metrics })
      )
      // Playwright clips the right edge of zoomed Electron windows.
      const png = await win.evaluate(async (window) => (await window.capturePage()).toPNG().toString('base64'))
      await writeFile(testInfo.outputPath(`${language}-${width}.png`), png, 'base64')
      expect(zoom).toBeCloseTo(1.2)
      if (width === 432) {
        expect(metrics.width).toBeCloseTo(102, 0)
        expect(metrics.lines.length).toBeGreaterThan(1)
      } else {
        expect(metrics.lines).toHaveLength(1)
      }
      expect(Math.max(...metrics.lines.map((line) => line.right))).toBeLessThan(metrics.endLeft)
      expect(Math.min(...metrics.lines.map((line) => line.left))).toBeGreaterThan(metrics.startRight)
      expect(metrics.lines.every((line) => line.inside)).toBe(true)
      expect(metrics.labelOverflow).toBe('visible')
      expect(metrics.textOverflow).not.toBe('ellipsis')
      expect(metrics.overflow).toBeLessThanOrEqual(1)
    }
  }
})
