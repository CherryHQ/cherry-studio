import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import es from '../../../../src/renderer/i18n/locales/es-es.json'
import { test } from '../fixture'
import { openLaunchpad } from '../helpers/navigation'

const SPANISH = 'es-ES'
const ENGLISH = 'en-US'
/** The app grid follows the sidebar and tab bar in tab order; walking every earlier stop stays well below this. */
const MAX_TAB_PRESSES = 60
/** Hover and keyboard focus share the Tooltip open delay; wait past it before asserting that nothing appeared. */
const TOOLTIP_QUIET_MS = 800

/**
 * MP-179: a launchpad app tile whose name is truncated shows the full name on its first keyboard focus stop.
 * The tile `<button>` is the Sortable drag handle, so Tab reaches it directly instead of the sortable row wrapper.
 */
export async function launchpadTileFocusTooltip(page: Page, testInfo: TestInfo): Promise<void> {
  const original = await page.evaluate(async () => ({
    language: await window.api.preference.get('app.language'),
    menu: await window.api.preference.get('menu.presentation_mode')
  }))
  const tooltip = (text: string) => page.getByRole('tooltip').filter({ hasText: text })
  const appTiles = (heading: string) =>
    page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: heading, exact: true }) })
      .locator('button[data-dnd-row-control]')
  const setLanguageAndMenu = (language: typeof original.language, menu: typeof original.menu) =>
    page.evaluate((updates) => window.api.preference.setMultiple(updates), {
      'app.language': language,
      'menu.presentation_mode': menu
    })
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  try {
    testInfo.annotations.push({
      type: 'uncovered',
      description:
        'Space-started keyboard sorting and pointer drag reordering of the app grid are not exercised: they persist the ' +
        'shared ui.launchpad.app_order preference and are covered by the LaunchpadPage renderer tests added with the fix.'
    })

    await test.step('1) Switch the application to es-ES and open Launchpad', async () => {
      await openLaunchpad(page)
      await page.evaluate(() => window.api.preference.set('app.language', 'es-ES'))
      await expect(page.locator('html')).toHaveAttribute('lang', SPANISH)
      await expect(appTiles(es['launchpad.apps']).first()).toBeVisible()
    })

    const tiles = appTiles(es['launchpad.apps'])
    const gatewayName = es['launchpad.api_gateway']
    const gateway = tiles.filter({ hasText: gatewayName })
    const label = (index: number) => tiles.nth(index).locator(':scope > span').last()
    const labelWidths = (index: number) =>
      label(index).evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }))
    const focusedTile = () => tiles.evaluateAll((nodes) => nodes.findIndex((node) => node === document.activeElement))
    // Before the fix the sortable row wrapper was the tab stop outside the tile's Tooltip.
    const focusOnGatewayWrapper = () =>
      gateway.evaluate((button) => {
        const row = button.closest('[data-index]')
        return row !== null && row.contains(document.activeElement) && document.activeElement !== button
      })

    const gatewayIndex = await tiles.evaluateAll(
      (nodes, name) => nodes.findIndex((node) => (node.textContent ?? '').trim() === name),
      gatewayName
    )
    expect(gatewayIndex, 'Other app tiles must precede the gateway tile in the grid').toBeGreaterThan(0)

    await test.step('2) The unified gateway tile name is truncated', async () => {
      await expect(label(gatewayIndex)).toHaveText(gatewayName)
      const { scroll, client } = await labelWidths(gatewayIndex)
      expect(scroll, `The tile label must overflow (scrollWidth ${scroll}px, clientWidth ${client}px)`).toBeGreaterThan(
        client + 1
      )
    })

    await test.step('3) The first Tab stop on the truncated tile shows its full name', async () => {
      let focused = await focusedTile()
      for (let presses = 0; focused < 0 && presses < MAX_TAB_PRESSES; presses++) {
        await page.keyboard.press('Tab')
        expect(await focusOnGatewayWrapper(), 'Focus must not stop on the sortable row wrapper').toBe(false)
        focused = await focusedTile()
      }
      expect(focused, `Tab must enter the app grid at its first tile within ${MAX_TAB_PRESSES} presses`).toBe(0)

      const shortLabels: string[] = []
      for (let position = 0; position <= gatewayIndex; position++) {
        const name = ((await label(position).textContent()) ?? '').trim()
        const { scroll, client } = await labelWidths(position)
        if (scroll > client + 1) {
          await expect(tooltip(name), `"${name}" overflows its tile: focus must reveal the full name`).toBeVisible()
        } else {
          await page.waitForTimeout(TOOLTIP_QUIET_MS)
          await expect(tooltip(name), `"${name}" fits its tile: focus must not show a tooltip`).toHaveCount(0)
          shortLabels.push(name)
        }
        if (position < gatewayIndex) {
          await page.keyboard.press('Tab')
          expect(await focusedTile(), `One Tab must move from tile ${position} to tile ${position + 1}`).toBe(
            position + 1
          )
        }
      }
      expect(shortLabels, 'The walk must pass the short Chat tile before the gateway tile').toContain(es['title.chat'])
      await expect(gateway).toBeFocused()
      expect(
        await gateway.evaluate((button) => button.matches(':focus-visible')),
        'Tab focus must be keyboard focus'
      ).toBe(true)
      await screenshot('MP-179 full name tooltip on the first keyboard focus')
    })

    await test.step('4) Tab past the tile hides the tooltip', async () => {
      await page.keyboard.press('Tab')
      await expect(gateway).not.toBeFocused()
      await expect(tooltip(gatewayName)).toHaveCount(0)
    })

    await test.step('5) Enter on the focused tile opens the API Gateway page', async () => {
      await page.keyboard.press('Shift+Tab')
      await expect(gateway).toBeFocused()
      await expect(tooltip(gatewayName)).toBeVisible()
      await page.keyboard.press('Enter')
      const view = page.locator('[data-ui~="api-gateway.view"]:visible')
      await expect(view).toBeVisible()
      await expect(view.locator('[data-ui~="api-gateway.panel"]')).toBeVisible()
      await expect(view.getByRole('heading', { name: es['apiGateway.title'], exact: true })).toBeVisible()
    })

    await test.step('6) The tile context menu still opens', async () => {
      await setLanguageAndMenu(ENGLISH, 'cherry')
      await expect(page.locator('html')).toHaveAttribute('lang', ENGLISH)
      await openLaunchpad(page)
      const englishGateway = appTiles(en['launchpad.apps']).filter({ hasText: en['launchpad.api_gateway'] })
      await expect(englishGateway).toBeVisible()
      await englishGateway.click({ button: 'right' })
      await expect(page.getByRole('menuitem', { name: en['tab.open_in_new_window'], exact: true })).toBeVisible()
      await expect(page.getByRole('menuitem', { name: /^(Add to|Remove from) Sidebar$/ })).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('menu')).toHaveCount(0)
      await expect(englishGateway).toBeVisible()
    })
  } finally {
    await setLanguageAndMenu(original.language, original.menu)
  }
}
