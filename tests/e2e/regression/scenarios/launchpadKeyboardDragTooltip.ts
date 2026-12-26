import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { getOrderedLaunchpadApps } from '@renderer/utils/sidebar'
import type { UnifiedPreferenceType } from '@shared/data/preference/preferenceTypes'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import es from '../../../../src/renderer/i18n/locales/es-es.json'
import { test } from '../fixture'
import { openLaunchpad } from '../helpers/navigation'

const SPANISH = 'es-ES'
/** Seeding the canonical built-in app order makes the order a drop persists predictable. */
const CANONICAL_APP_IDS = [
  'agents',
  'assistants',
  'scheduled_tasks',
  'paintings',
  'marketplace',
  'translate',
  'mini_app',
  'knowledge',
  'files',
  'code_tools',
  'notes',
  'api_gateway',
  'usage'
] as const
/** The app grid follows the sidebar and tab bar in tab order; walking every earlier stop stays well below this. */
const MAX_TAB_PRESSES = 60
/** Only the "stays hidden" checks wait past the tooltip open delay; the restore itself must not need any wait. */
const TOOLTIP_QUIET_MS = 800

const swapWithPrevious = <T>(items: readonly T[], index: number): T[] => {
  const next = [...items]
  const previous = next[index - 1]
  next[index - 1] = next[index]
  next[index] = previous
  return next
}

/**
 * MP-202: a launchpad app tile with a truncated name hides its full-name tooltip for the whole
 * Space-started keyboard drag and shows it again as soon as the drag is dropped or canceled while
 * the tile button keeps focus. A tile whose name fits never shows a tooltip.
 */
export async function launchpadKeyboardDragTooltip(page: Page, testInfo: TestInfo): Promise<void> {
  const original = await page.evaluate(async () => ({
    language: await window.api.preference.get('app.language'),
    appOrder: await window.api.preference.get('ui.launchpad.app_order')
  }))
  const setPreferences = (updates: Partial<UnifiedPreferenceType>) =>
    page.evaluate((value) => window.api.preference.setMultiple(value), updates)
  const restorePreferences = () =>
    setPreferences({ 'app.language': original.language, 'ui.launchpad.app_order': original.appOrder })
  const readAppOrder = () => page.evaluate(() => window.api.preference.get('ui.launchpad.app_order'))
  const gatewayName = es['launchpad.api_gateway']
  const tooltip = (text: string) => page.getByRole('tooltip').filter({ hasText: text })
  const tiles = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: es['launchpad.apps'], exact: true }) })
    .locator('button[data-dnd-row-control]')
  const gateway = tiles.filter({ hasText: gatewayName })
  const tileLabels = () => tiles.evaluateAll((nodes) => nodes.map((node) => (node.textContent ?? '').trim()))
  const focusedTileIndex = () =>
    tiles.evaluateAll((nodes) => nodes.findIndex((node) => node === document.activeElement))
  const labelWidths = (index: number) =>
    tiles
      .nth(index)
      .locator(':scope > span')
      .last()
      .evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }))
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  /** Space picks the focused tile up; the tooltip must stay hidden until the drag ends and return at once. */
  const dragSession = async (
    name: string,
    {
      move,
      end,
      previewLabels,
      expectedLabels
    }: { move: boolean; end: 'Escape' | 'Space'; previewLabels: string[]; expectedLabels: string[] }
  ) =>
    test.step(name, async () => {
      await expect(gateway).toBeFocused()
      await expect(tooltip(gatewayName)).toBeVisible()
      await page.keyboard.press('Space')
      await expect(gateway, 'Space must pick the focused tile up').toHaveAttribute('aria-pressed', 'true')
      await expect(tooltip(gatewayName), 'The tooltip must hide as soon as the drag starts').toBeHidden()
      if (move) {
        await page.keyboard.press('ArrowLeft')
        await expect.poll(tileLabels, 'ArrowLeft must preview the tile one slot to the left').toEqual(previewLabels)
        await expect(gateway, 'Moving must keep focus on the dragged tile').toBeFocused()
      }
      await page.waitForTimeout(TOOLTIP_QUIET_MS)
      await expect(tooltip(gatewayName), 'The tooltip must stay hidden while the drag is active').toHaveCount(0)
      await page.keyboard.press(end)
      await expect(gateway, `${end} must end the drag`).toHaveAttribute('aria-pressed', 'false')
      await expect(gateway, `${end} must keep focus on the dragged tile`).toBeFocused()
      expect(
        await gateway.evaluate((button) => button.matches(':focus-visible')),
        'The tile must still be in keyboard focus'
      ).toBe(true)
      await expect(tooltip(gatewayName), 'The full-name tooltip must return as soon as the drag ends').toBeVisible()
      await expect.poll(tileLabels, `${end} must leave the grid in its expected order`).toEqual(expectedLabels)
    })

  try {
    testInfo.annotations.push({
      type: 'uncovered',
      description:
        'Pointer-initiated tile drags are not exercised: the fix restores the tooltip only for a keyboard-focused tile, ' +
        'so a pointer drag keeps it closed by design. Moves use a single ArrowLeft; ArrowRight, ArrowUp and ArrowDown ' +
        'moves and the Tab drop key are not exercised separately.'
    })

    const originalIds = await test.step('1) Open Launchpad in es-ES with the seeded tile order', async () => {
      await openLaunchpad(page)
      // Seed the full list because the renderer adds missing built-ins without saving them.
      await setPreferences({
        'app.language': SPANISH,
        'ui.launchpad.app_order': getOrderedLaunchpadApps(CANONICAL_APP_IDS)
      })
      await expect(page.locator('html')).toHaveAttribute('lang', SPANISH)
      const appOrder = await readAppOrder()
      await expect(tiles).toHaveCount(appOrder.length)
      await expect(gateway).toBeVisible()
      return appOrder
    })

    const gatewayIndex = CANONICAL_APP_IDS.indexOf('api_gateway')
    await expect
      .poll(
        async () => (await tileLabels()).indexOf(gatewayName),
        'The seeded order must place the gateway tile at its canonical slot'
      )
      .toBe(gatewayIndex)
    const originalLabels = await tileLabels()
    const movedLabels = swapWithPrevious(originalLabels, gatewayIndex)
    const movedIds = swapWithPrevious(originalIds, gatewayIndex)

    await test.step('2) Tab to the truncated gateway tile shows its full name', async () => {
      let focused = await focusedTileIndex()
      for (let presses = 0; focused !== gatewayIndex && presses < MAX_TAB_PRESSES; presses++) {
        await page.keyboard.press('Tab')
        focused = await focusedTileIndex()
      }
      expect(focused, `Tab must reach the gateway tile within ${MAX_TAB_PRESSES} presses`).toBe(gatewayIndex)
      expect(
        await gateway.evaluate((button) => button.matches(':focus-visible')),
        'Tab focus must be keyboard focus'
      ).toBe(true)
      const { scroll, client } = await labelWidths(gatewayIndex)
      expect(scroll, `The tile label must overflow (scrollWidth ${scroll}px, clientWidth ${client}px)`).toBeGreaterThan(
        client + 1
      )
      await expect(tooltip(gatewayName), 'The truncated tile must show its full name on keyboard focus').toBeVisible()
    })

    await dragSession('3) Escape cancels the drag and the tooltip returns without leaving the tile', {
      move: false,
      end: 'Escape',
      previewLabels: movedLabels,
      expectedLabels: originalLabels
    })
    await screenshot('MP-202 tooltip restored after cancel')

    await dragSession('4) Escape after an ArrowLeft move restores the order and the tooltip', {
      move: true,
      end: 'Escape',
      previewLabels: movedLabels,
      expectedLabels: originalLabels
    })
    expect(await readAppOrder(), 'A canceled drag must not persist the previewed order').toEqual(originalIds)

    await dragSession('5) Space drops the tile one slot left and the tooltip returns', {
      move: true,
      end: 'Space',
      previewLabels: movedLabels,
      expectedLabels: movedLabels
    })
    await expect.poll(readAppOrder, 'The dropped order must be persisted').toEqual(movedIds)
    await screenshot('MP-202 tooltip restored after drop')

    await test.step('6) Tab to the next tile, whose name fits, shows no tooltip', async () => {
      await page.keyboard.press('Tab')
      expect(await focusedTileIndex(), 'Tab must move from the dropped tile to its right neighbor').toBe(gatewayIndex)
      await expect(tooltip(gatewayName)).toHaveCount(0)
      const { scroll, client } = await labelWidths(gatewayIndex)
      expect(
        scroll,
        `The neighbor label must fit its tile (scrollWidth ${scroll}px, clientWidth ${client}px)`
      ).toBeLessThanOrEqual(client + 1)
      await page.waitForTimeout(TOOLTIP_QUIET_MS)
      await expect(page.getByRole('tooltip'), 'A tile whose name fits must not show a tooltip').toHaveCount(0)
    })
  } finally {
    await restorePreferences()
  }
}
