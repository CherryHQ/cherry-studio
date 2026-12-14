import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import type { DeleteTopicsResult } from '@shared/data/api/schemas/topics'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { closeSettings, openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const TURN_COUNT = 6

export async function messageAnchorKeyboard(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Locally seeded multi-turn conversation via DataApi; real Electron UI, keyboard navigation, and Appearance settings.'
  })

  const previousNavigationMode = await page.evaluate(() => window.api.preference.get('chat.message.navigation_mode'))
  const topicName = app.resourceName('Anchor keyboard')
  let topicId: string | undefined

  try {
    await page.evaluate(() => window.api.preference.set('chat.message.navigation_mode', 'anchor'))

    const created = await page.evaluate(
      (name) =>
        window.api.dataApi.request({
          id: crypto.randomUUID(),
          method: 'POST',
          path: '/topics',
          body: { name }
        }),
      topicName
    )
    expect(created.status).toBe(201)
    topicId = (created.data as { id: string }).id

    const firstUserMessageId = await page.evaluate(
      async ({ id, turnCount }) => {
        const path = `/topics/${id}/messages`
        const create = async (body: Record<string, unknown>) => {
          const response = await window.api.dataApi.request({
            id: crypto.randomUUID(),
            method: 'POST',
            path,
            body
          })
          if (response.status !== 201) throw new Error(`Seed ${path} failed: ${JSON.stringify(response)}`)
          return (response.data as { id: string }).id
        }

        let firstUserMessageId = ''
        for (let turn = 1; turn <= turnCount; turn += 1) {
          const userId = await create({
            role: 'user',
            status: 'success',
            data: { parts: [{ type: 'text', text: `Anchor prompt ${turn}` }] }
          })
          if (turn === 1) firstUserMessageId = userId

          await create({
            role: 'assistant',
            status: 'success',
            data: {
              parts: [
                {
                  type: 'text',
                  text: `Anchor reply ${turn}. ${'Long conversation body so the message list scrolls cleanly. '.repeat(14)}`
                }
              ]
            }
          })
        }
        return firstUserMessageId
      },
      { id: topicId, turnCount: TURN_COUNT }
    )

    await page.evaluate(
      (id) => window.api.ipcApi.request('navigation.open_route_in_main', { path: `/app/chat?topicId=${id}` }),
      topicId
    )
    await page.getByRole('button', { name: topicName, exact: false }).first().click()

    const scrollers = page.locator('[data-message-virtual-list-scroller]')
    await expect
      .poll(() => scrollers.evaluateAll((nodes) => Math.max(0, ...nodes.map((node) => node.clientWidth))))
      .toBeGreaterThan(0)
    const scrollerIndex = await scrollers.evaluateAll((nodes) => {
      const widths = nodes.map((node) => node.clientWidth)
      return widths.indexOf(Math.max(...widths))
    })
    const scroller = scrollers.nth(scrollerIndex)
    const messageList = scroller.locator('xpath=ancestor::*[@id="messages"][1]')
    const rail = messageList
      .locator('[role="navigation"]')
      .filter({ has: page.locator('[data-message-anchor-tick]') })
      .first()
    const ticks = rail.locator('[data-message-anchor-tick]')
    const previewCard = rail.locator('.bg-popover')

    await expect(rail).toBeVisible()
    await expect(rail).not.toHaveAttribute('inert')
    const railAriaLabel = await rail.getAttribute('aria-label')
    expect(railAriaLabel?.trim().length ?? 0).toBeGreaterThan(0)
    await expect(ticks).toHaveCount(TURN_COUNT)
    const firstTickAriaLabel = await ticks.first().getAttribute('aria-label')
    expect(firstTickAriaLabel?.trim().length ?? 0).toBeGreaterThan(0)

    // Capture the hover preview card for turn 1 so we can compare it against keyboard focus.
    await ticks.first().hover()
    await expect(previewCard).toBeVisible()
    await expect(previewCard).toContainText('Anchor prompt 1')
    const hoverPreviewText = (await previewCard.innerText()).trim()
    await page.mouse.move(0, 0)
    await expect(previewCard).toHaveCount(0)

    // Move focus onto the first tick via Tab so :focus-visible activates and triggers the preview card.
    await ticks.first().focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await expect(ticks.first()).toBeFocused()
    expect(await ticks.first().evaluate((el) => el.matches(':focus-visible'))).toBe(true)
    await expect(previewCard).toBeVisible()
    expect((await previewCard.innerText()).trim()).toBe(hoverPreviewText)
    await attachScreenshot('mp174-anchor-focus-preview')

    // ArrowDown, ArrowUp, End, and Home navigate across all ticks.
    await page.keyboard.press('ArrowDown')
    await expect(ticks.nth(1)).toBeFocused()
    await expect(previewCard).toContainText('Anchor prompt 2')

    await page.keyboard.press('ArrowDown')
    await expect(ticks.nth(2)).toBeFocused()
    await expect(previewCard).toContainText('Anchor prompt 3')

    await page.keyboard.press('ArrowUp')
    await expect(ticks.nth(1)).toBeFocused()
    await expect(previewCard).toContainText('Anchor prompt 2')

    await page.keyboard.press('End')
    await expect(ticks.nth(TURN_COUNT - 1)).toBeFocused()
    await expect(previewCard).toContainText(`Anchor prompt ${TURN_COUNT}`)

    await page.keyboard.press('Home')
    await expect(ticks.first()).toBeFocused()
    await expect(previewCard).toContainText('Anchor prompt 1')

    // Press Enter on the first tick to scroll to turn 1 and update the active turn marker.
    await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(200)
    await page.keyboard.press('Enter')
    await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeLessThan(200)
    await expect
      .poll(() =>
        scroller.evaluate((node, messageId) => {
          const message = node.querySelector(`[data-message-id="${messageId}"]`)
          if (!message) return false
          const box = message.getBoundingClientRect()
          const viewport = node.getBoundingClientRect()
          return box.height > 0 && box.top >= viewport.top - 1 && box.bottom <= viewport.bottom + 1
        }, firstUserMessageId)
      )
      .toBe(true)
    await expect(ticks.first()).toHaveAttribute('data-active', 'true')
    await expect(ticks.first()).toHaveAttribute('aria-current', 'true')
    await attachScreenshot('mp174-anchor-enter-jump')

    // Disable the conversation navigation bar in Appearance settings and verify the rail disappears.
    await openSettingsSection(page, 'Appearance')
    const navigationRow = page.locator('#setting-appearance-message-navigation')
    await navigationRow.scrollIntoViewIfNeeded()
    await expect(navigationRow).toBeVisible()
    await navigationRow.getByRole('combobox').click()
    await page.getByRole('option', { name: 'None', exact: true }).click()
    await closeSettings(page)

    await expect(messageList.locator('[data-message-anchor-tick]')).toHaveCount(0)
    await attachScreenshot('mp174-anchor-disabled')
  } finally {
    try {
      if (topicId) {
        const deleted = (await page.evaluate(
          (id) => window.api.ipcApi.request('trash.topic.delete_permanently', { topicIds: [id] }),
          topicId
        )) as IpcResult<DeleteTopicsResult>
        expect(deleted).toEqual({ ok: true, data: { deletedIds: [topicId], deletedCount: 1 } })

        const readBack = await page.evaluate(
          (id) => window.api.dataApi.request({ id: crypto.randomUUID(), method: 'GET', path: `/topics/${id}` }),
          topicId
        )
        expect(readBack.status).toBe(404)
      }
    } finally {
      await page.evaluate(
        (mode) => window.api.preference.set('chat.message.navigation_mode', mode),
        previousNavigationMode
      )
    }
  }
}
