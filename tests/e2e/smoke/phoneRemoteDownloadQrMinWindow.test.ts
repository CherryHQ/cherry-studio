import { writeFile } from 'node:fs/promises'

import type { Locator } from '@playwright/test'

import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'
import { openSettings } from './utils/navigation'
import { uiLocator } from './utils/uiLocator'

test('Phone Remote fits the entire iOS download code in a short detached window', async ({
  mainWindow,
  electronApp
}, info) => {
  await mainWindow.evaluate(async (version) => {
    await window.api.preference.setMultiple({
      'app.privacy.policy_version': version,
      'app.onboarding.provider_setup.status': 'skipped',
      'app.language': 'en-US',
      'app.zoom_factor': 2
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
  const panel = uiLocator(page, 'phone-remote.view')
  const viewport = panel.locator('[data-slot="scroll-area-viewport"]')
  const next = panel.getByRole('button', { name: 'Already installed, pair device' })
  await expect(next).toBeVisible()

  async function resize(width: number, height: number, zoom: number) {
    await mainWindow.evaluate((z) => window.api.preference.set('app.zoom_factor', z), zoom)
    await win.evaluate(
      (w, { width, height, zoom }) => {
        w.setContentSize(width, height)
        // Programmatic resizing skips will-resize, which normally reapplies the preference.
        w.webContents.setZoomFactor(zoom)
      },
      { width, height, zoom }
    )
    await expect
      .poll(() => page.evaluate(() => [innerWidth, innerHeight]))
      .toEqual([Math.round(width / zoom), Math.round(height / zoom)])
  }

  async function capture(name: string, target = page) {
    const window = await electronApp.browserWindow(target)
    // Playwright's page screenshot crops the renderer at non-default Electron zoom.
    const png = await window.evaluate(async (w) => (await w.webContents.capturePage()).toPNG().toString('base64'))
    await writeFile(info.outputPath(name + '.png'), Buffer.from(png, 'base64'))
  }

  async function checkQr(root: Locator, name: string, dialog = false) {
    const svg = root.locator('svg').filter({ has: root.page().locator('title', { hasText: 'iOS · App Store' }) })
    await expect(svg).toBeVisible()
    if (dialog) await root.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
    await svg.evaluate((el) => el.scrollIntoView({ block: 'center' }))
    const boxes = await svg.evaluate((el, dialog) => {
      const white = el.parentElement!
      const card = dialog ? white : white.parentElement!
      const view = el.closest(dialog ? '[role="dialog"]' : '[data-slot="scroll-area-viewport"]')!
      const rect = (node: Element) => node.getBoundingClientRect().toJSON()
      return {
        view: rect(view),
        card: rect(card),
        white: rect(white),
        svg: rect(el),
        overflow: view.scrollWidth - view.clientWidth
      }
    }, dialog)
    if (dialog || name.startsWith('short-')) await capture(name, root.page())
    const { view, card, white, svg: code } = boxes
    expect.soft(view.top).toBeGreaterThanOrEqual(0)
    expect.soft(view.bottom).toBeLessThanOrEqual(await root.page().evaluate(() => innerHeight))
    for (const box of [card, white, code]) {
      expect.soft(box.top).toBeGreaterThanOrEqual(view.top)
      expect.soft(box.bottom).toBeLessThanOrEqual(view.bottom)
      expect.soft(box.left).toBeGreaterThanOrEqual(view.left)
      expect.soft(box.right).toBeLessThanOrEqual(view.right)
    }
    expect.soft(code.width).toEqual(code.height)
    expect.soft(code.width).toBeGreaterThanOrEqual(64)
    expect.soft(boxes.overflow).toBeLessThanOrEqual(1)
    return boxes
  }

  for (const width of [400, 500]) {
    await resize(width, 300, 2)
    const { view } = await checkQr(panel, 'short-' + width)
    expect(view.height).toBe(112)
  }
  // Leave room for window chrome so macOS runners with a 720 DIP work area do not clamp the content height.
  const workAreaHeight = await electronApp.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize.height)
  const normalHeight = Math.max(480, Math.min(720, workAreaHeight - 80))
  await resize(1000, normalHeight, 1)
  const normal = await checkQr(panel, 'normal')
  expect(normal.card).toMatchObject({ width: 200, height: 200 })
  expect(normal.svg.width).toBe(152)

  await openSettings(mainWindow)
  await uiLocator(mainWindow, 'settings.navigation').getByRole('button', { name: 'Phone Remote' }).click()
  await checkQr(uiLocator(mainWindow, 'settings.content'), 'settings')

  await resize(400, 300, 2)
  const description = panel.getByText('Scan the QR code to download', { exact: false })
  for (const block of ['start', 'end'] as const) {
    await description.evaluate((el, block) => el.scrollIntoView({ block }), block)
    await expect(description).toBeInViewport()
  }
  for (const control of [
    panel.getByRole('tab', { name: 'iOS' }),
    panel.getByRole('tab', { name: 'Android' }),
    panel.getByRole('button', { name: 'Open App Store' }),
    panel.getByRole('button', { name: 'Copy install link' }),
    next
  ]) {
    await control.evaluate((el) => el.scrollIntoView({ block: 'center' }))
    await expect(control).toBeInViewport({ ratio: 1 })
    await control.click({ trial: true })
    expect(
      await control.evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(x + width / 2, y + height / 2))
      })
    ).toBe(true)
  }
  await resize(800, 540, 1.5)
  await viewport.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  expect(await viewport.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await next.click()
  await expect(panel.getByRole('heading', { name: 'Pair a phone' })).toBeInViewport()
  await expect(panel.getByRole('combobox', { name: 'Connection method' })).toBeInViewport()
  expect(await viewport.evaluate((el) => el.scrollTop)).toBe(0)

  await mainWindow.evaluate(() =>
    window.api.cache.broadcastSync({ type: 'persist', key: 'settings.device_connections.step', value: 'complete' })
  )
  await resize(400, 300, 2)
  await panel.getByRole('button', { name: 'Download mobile app' }).click()
  await checkQr(page.getByRole('dialog'), 'dialog', true)
})
