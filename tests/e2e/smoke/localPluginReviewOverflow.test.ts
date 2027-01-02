import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { Locator } from '@playwright/test'

import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'

async function expectScrollableReview(address: Locator) {
  const layout = await address.evaluate((element) => {
    const content = element.closest<HTMLElement>('[data-slot="dialog-content"]')!
    const viewport = element.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    const { overflowY } = getComputedStyle(content)
    content.scrollTop = 0
    content.scrollTop = content.scrollHeight
    viewport.scrollTop = viewport.scrollHeight

    const dialogRect = content.getBoundingClientRect()
    const viewportRect = viewport.getBoundingClientRect()
    const clipTop = Math.max(dialogRect.top, viewportRect.top, 0)
    const clipBottom = Math.min(dialogRect.bottom, viewportRect.bottom, innerHeight)
    const clipLeft = Math.max(dialogRect.left, viewportRect.left, 0)
    const clipRight = Math.min(dialogRect.right, viewportRect.right, innerWidth)
    const range = document.createRange()
    range.selectNodeContents(element)
    const lastLine = Array.from(range.getClientRects()).at(-1)

    return {
      dialogScrollable: (overflowY === 'auto' || overflowY === 'scroll') && content.scrollTop > 0,
      visibleViewportHeight: Math.max(0, clipBottom - clipTop),
      viewportScrollable: viewport.scrollTop > 0,
      endVisible:
        !!lastLine &&
        lastLine.top >= clipTop &&
        lastLine.bottom <= clipBottom &&
        lastLine.left >= clipLeft &&
        lastLine.right <= clipRight
    }
  })
  expect(layout.dialogScrollable).toBe(true)
  expect(layout.visibleViewportHeight).toBeGreaterThan(0)
  expect(layout.viewportScrollable).toBe(true)
  expect(layout.endVisible).toBe(true)
}

test('local plugin review keeps its controls visible when an MCP address wraps', async ({
  electronApp,
  mainWindow
}) => {
  const endpoint =
    'https://api.example.org/engineering/platform/reference-library/release-documentation/mcp?workspace=international-product-documentation&region=asia-pacific'
  const name = 'review-overflow'
  const plugin = join(homedir(), '.claude', 'plugins', name)
  const manifest = join(plugin, '.claude-plugin')
  await mkdir(manifest, { recursive: true })
  await writeFile(join(manifest, 'plugin.json'), JSON.stringify({ name, version: '1.0.0' }))
  await writeFile(
    join(plugin, '.mcp.json'),
    JSON.stringify({ mcpServers: { Docs: { type: 'streamable-http', url: endpoint } } })
  )

  await mainWindow.evaluate(async (version) => {
    await window.api.preference.setMultiple({
      'app.privacy.policy_version': version,
      'app.onboarding.provider_setup.status': 'skipped',
      'app.language': 'en-US'
    })
    await window.api.ipcApi.request('tab.detach', {
      id: crypto.randomUUID(),
      url: '/app/marketplace/scan',
      title: 'Extensions',
      type: 'route'
    })
  }, LATEST_PRIVACY_POLICY_VERSION)

  const detached = () => electronApp.windows().find((page) => page.url().includes('/windows/subWindow/'))
  await expect.poll(() => Boolean(detached())).toBe(true)
  const page = detached()!
  await page.getByRole('tab', { name: /^Plugins/ }).click()
  await page
    .getByRole('listitem')
    .filter({ hasText: /Review Overflow/i })
    .getByRole('button', { name: 'Import' })
    .click()
  const dialog = page.getByRole('dialog', { name: 'Review Plugin' })
  const address = dialog.getByText(endpoint, { exact: true })
  await expect(address).toBeVisible()

  const win = await electronApp.browserWindow(page)
  await win.evaluate((window) => {
    window.setContentSize(760, 530)
    window.webContents.setZoomFactor(2)
  })
  await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([380, 265])
  await expect.soft(dialog.getByRole('heading', { name: 'Review Plugin' })).toBeInViewport({ ratio: 1 })
  for (const name of ['Close', 'Cancel', 'Install']) {
    await expect.soft(dialog.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 })
  }

  const layout = await address.evaluate((element) => {
    const viewport = element.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    const { left, right } = viewport.getBoundingClientRect()
    const range = document.createRange()
    range.selectNodeContents(element)
    const lines = Array.from(range.getClientRects())
    viewport.scrollTop = viewport.scrollHeight
    return {
      lineCount: lines.length,
      fitsWidth: lines.every((line) => line.left >= left && line.right <= right),
      canScroll: viewport.scrollTop > 0,
      endVisible: range.getBoundingClientRect().bottom <= viewport.getBoundingClientRect().bottom
    }
  })
  expect(layout.lineCount).toBeGreaterThan(1)
  expect(layout).toMatchObject({ fitsWidth: true, canScroll: true, endVisible: true })

  await win.evaluate((window) => {
    window.setContentSize(760, 360)
  })
  await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([380, 180])
  await expectScrollableReview(address)

  await page.evaluate(() => window.api.preference.set('app.language', 'ja-JP'))
  await win.evaluate((window) => {
    window.setContentSize(400, 500)
  })
  await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([200, 250])
  const japaneseDialog = page.getByRole('dialog', { name: 'プラグインの確認' })
  await expectScrollableReview(japaneseDialog.getByText(endpoint, { exact: true }))
})
