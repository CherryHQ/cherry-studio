import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { release } from 'node:os'

import type { Locator } from '@playwright/test'
import type { WebviewTag } from 'electron'

import { DEFAULT_ASSISTANT_SETTINGS } from '../../../src/shared/data/types/assistant'
import type { IpcResult } from '../../../src/shared/ipc/errors/IpcError'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'

const paneSelector = '[data-right-pane][data-right-pane-phase]'
const surfaceSelector = '[data-composer-dock-surface]:visible'
const cardSelector = '[data-composer-inputbar]:visible'

interface GuestState {
  point: { x: number; y: number }
  clickCount: number
  markerVisible: boolean
}

test('maximized session browser keeps the bottom of the guest above the composer', async ({
  electronApp,
  mainWindow: page
}, testInfo) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><title>Browser inset fixture</title>
      <style>
        body { margin: 0; font: 18px sans-serif; }
        main { min-height: 1800px; padding: 16px; background: linear-gradient(white, #cceaf6); }
        footer { padding: 16px 16px 64px; }
        button { position: fixed; bottom: 0; left: 50%; transform: translateX(-50%); height: 48px; }
      </style>
      <main>Browser inset fixture</main>
      <footer id="end"><span>End of the long page</span></footer>
      <button id="action" value="0" onclick="this.textContent = 'Bottom clicks: ' + ++this.value">Bottom clicks: 0</button>`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`

  try {
    await page.evaluate(async (policyVersion) => {
      await window.api.preference.setMultiple({
        'app.language': 'en-US',
        'app.browser.agent_control.enabled': true,
        'app.onboarding.provider_setup.status': 'skipped',
        'app.privacy.policy_version': policyVersion
      })
    }, LATEST_PRIVACY_POLICY_VERSION)
    const topicId = await page.evaluate(
      async (settings) => {
        const assistant = await window.api.dataApi.request({
          id: crypto.randomUUID(),
          method: 'POST',
          path: '/assistants',
          body: { name: 'Browser inset smoke', settings }
        })
        if (assistant.error) throw new Error(assistant.error.message)
        const topic = await window.api.dataApi.request({
          id: crypto.randomUUID(),
          method: 'POST',
          path: '/topics',
          body: { name: 'Browser inset smoke', assistantId: (assistant.data as { id: string }).id }
        })
        if (topic.error) throw new Error(topic.error.message)
        return (topic.data as { id: string }).id
      },
      { ...DEFAULT_ASSISTANT_SETTINGS, enableBrowser: true }
    )
    await page.reload()
    await page.waitForSelector('#root')
    const browserWindow = await electronApp.browserWindow(page)
    await browserWindow.evaluate((window) => window.setSize(1100, 760))
    const opened = await page.evaluate(
      (id) =>
        window.api.ipcApi.request('navigation.open_route_in_main', {
          path: `/app/chat?topicId=${id}`
        }) as Promise<IpcResult<void>>,
      topicId
    )
    expect(opened.ok).toBe(true)

    const pane = page.locator(paneSelector).filter({ visible: true })
    const paneContent = pane.locator(':scope > div')
    const surface = page.locator(surfaceSelector)
    const card = page.locator(cardSelector)
    const guest = page.getByTestId('webview-browser-guest').filter({ visible: true })
    const inset = () =>
      paneContent.evaluate((element) => getComputedStyle(element).getPropertyValue('--chat-composer-inset').trim())
    const measureBox = (locator: Locator) =>
      locator.evaluate((element) => element.getBoundingClientRect().toJSON() as DOMRect)
    const readGuest = () =>
      guest.evaluate(async (element) => {
        const webview = element as WebviewTag
        const state = (await webview.executeJavaScript(`(() => {
          const action = document.querySelector('#action')
          const marker = document.querySelector('#end span')
          const button = action.getBoundingClientRect()
          const end = marker.getBoundingClientRect()
          return {
            point: { x: button.x + button.width / 2, y: button.y + button.height / 2 },
            clickCount: Number(action.value),
            markerVisible: end.top >= 0 && end.bottom <= innerHeight
          }
        })()`)) as GuestState
        return { ...state, url: webview.getURL(), guestZoom: webview.getZoomFactor() }
      })
    const measure = async () => {
      const state = await readGuest()
      const surfaceBox = await measureBox(surface)
      const host = await guest.evaluate((element, { point, guestZoom }) => {
        const guestBox = element.getBoundingClientRect()
        const hostX = guestBox.left + point.x * guestZoom
        const hostY = guestBox.top + point.y * guestZoom
        const target = document.elementFromPoint(hostX, hostY)
        return {
          guestBox: guestBox.toJSON() as DOMRect,
          hostPoint: { x: hostX, y: hostY },
          hostHitGuest: target === element,
          hostHitTarget: target?.outerHTML.split('>')[0]?.concat('>') ?? null
        }
      }, state)
      return {
        ...state,
        ...host,
        surfaceBox,
        phase: await pane.getAttribute('data-right-pane-phase'),
        inset: await inset(),
        paneBox: await measureBox(pane),
        cardBox: await measureBox(card),
        clearance: surfaceBox.top - host.guestBox.bottom
      }
    }
    const clickGuest = ({ point, guestZoom }: Awaited<ReturnType<typeof readGuest>>) =>
      guest.evaluate(
        async (element, position) => {
          const webview = element as WebviewTag
          await webview.sendInputEvent({ type: 'mouseMove', ...position })
          await webview.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...position })
          await webview.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...position })
        },
        { x: Math.round(point.x * guestZoom), y: Math.round(point.y * guestZoom) }
      )

    await page.locator('[data-shell-tab-shortcut="browser"]:visible').click()
    await expect(pane).toHaveAttribute('data-right-pane-phase', 'docked')
    const address = pane.getByRole('combobox', { name: 'Web address', exact: true })
    await address.fill(url)
    await address.press('Enter')
    await expect(pane.getByRole('tab', { name: 'Browser inset fixture', exact: true })).toBeVisible()
    await expect(guest).toBeVisible()
    await expect.poll(readGuest).toMatchObject({ url, clickCount: 0, guestZoom: 1 })
    await expect(surface).toBeVisible()
    const windowState = await browserWindow.evaluate((window) => ({
      bounds: window.getBounds(),
      contentBounds: window.getContentBounds(),
      zoom: window.webContents.getZoomFactor()
    }))
    expect(windowState.zoom).toBe(1)
    const dockedBeforeClick = await measure()
    expect(dockedBeforeClick.hostHitGuest).toBe(true)
    await clickGuest(dockedBeforeClick)
    await expect.poll(readGuest).toMatchObject({ clickCount: 1 })
    const docked = await measure()

    await pane.getByRole('button', { name: 'Maximize', exact: true }).click()
    await expect(pane).toHaveAttribute('data-right-pane-phase', 'maximized')
    await expect.poll(async () => Number.parseFloat(await inset())).toBeGreaterThan(0)
    await expect.poll(readGuest).toMatchObject({ url, clickCount: 1 })
    await guest.evaluate((element) =>
      (element as WebviewTag).executeJavaScript('scrollTo(0, document.body.scrollHeight)')
    )
    await expect.poll(readGuest).toMatchObject({ markerVisible: true })

    const maximized = await measure()
    const measurements = {
      revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      diff: execFileSync('git', ['diff', 'HEAD', '--', 'src/renderer/components/SessionBrowserView.tsx'], {
        encoding: 'utf8'
      }),
      os: { platform: process.platform, release: release(), arch: process.arch },
      window: windowState,
      dockedBeforeClick,
      docked,
      maximized
    }
    const saveMeasurements = (data: typeof measurements & Record<string, unknown>) =>
      writeFile(testInfo.outputPath('measurements.json'), JSON.stringify(data, null, 2))
    const maximizedPng = await browserWindow.evaluate(async (window) =>
      (await window.webContents.capturePage()).toPNG().toString('base64')
    )
    await writeFile(testInfo.outputPath('maximized.png'), Buffer.from(maximizedPng, 'base64'))
    await saveMeasurements(measurements)
    expect(Math.abs(maximized.clearance - 16), 'maximized guest clearance from composer').toBeLessThanOrEqual(1)
    expect(maximized.guestBox.height).toBeGreaterThan(0)
    expect(maximized.hostHitGuest, maximized.hostHitTarget ?? 'No host hit target').toBe(true)
    await clickGuest(maximized)
    await expect.poll(readGuest).toMatchObject({ clickCount: 2, markerVisible: true })

    const draftLines = ['First draft line', 'Second draft line', 'Third draft line', 'Fourth draft line']
    const editor = card.locator('[data-composer-editor-frame] [contenteditable="true"]')
    await editor.click()
    await page.keyboard.type(draftLines[0])
    for (const line of draftLines.slice(1)) {
      await page.keyboard.press('Shift+Enter')
      await page.keyboard.type(line)
    }
    await expect(editor).toHaveText(draftLines.join('\n'), { useInnerText: true })
    await expect.poll(async () => (await measureBox(surface)).height).toBeGreaterThan(maximized.surfaceBox.height)
    await expect.poll(async () => Math.abs((await measure()).clearance - 16)).toBeLessThanOrEqual(1)
    const grown = await measure()

    await pane.getByRole('button', { name: 'Minimize', exact: true }).click()
    await expect(pane).toHaveAttribute('data-right-pane-phase', 'docked')
    await expect.poll(inset).toBe('')
    await expect(async () => {
      const box = await measureBox(guest)
      expect(Math.abs(box.height - docked.guestBox.height)).toBeLessThanOrEqual(1)
      expect(Math.abs(box.bottom - docked.guestBox.bottom)).toBeLessThanOrEqual(1)
    }).toPass({ timeout: 10000 })
    await expect.poll(readGuest).toMatchObject({ url, clickCount: 2 })
    await saveMeasurements({ ...measurements, grown, restored: await measure() })
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
})
