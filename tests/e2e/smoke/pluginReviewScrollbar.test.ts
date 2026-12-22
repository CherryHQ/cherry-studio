import { mkdir, writeFile } from 'node:fs/promises'

import JSZip from 'jszip'

import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'
import { waitForAppReady } from './utils/waitHelpers'

test('the visible plugin review scrollbar clears every line of a long MCP address', async ({
  electronApp,
  mainWindow: page
}, testInfo) => {
  const endpointUrl = `https://api.example.org/mcp/workspaces/${'engineering'.repeat(20)}`
  const zip = new JSZip()
  zip.file(
    'plugin.json',
    JSON.stringify({
      name: 'workspace-tools',
      version: '1.0.0',
      mcpServers: {
        Search: { type: 'streamable-http', url: 'https://search.example.org/mcp', headers: { 'X-Workspace': 'docs' } },
        Workspace: { type: 'streamable-http', url: endpointUrl },
        Events: { type: 'sse', url: 'https://events.example.org/sse' },
        Local: { command: 'node', args: ['search.js'], env: { MODE: 'docs' } }
      }
    })
  )
  await mkdir(testInfo.outputPath(), { recursive: true })
  const archive = testInfo.outputPath('workspace-tools.zip')
  await writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }))

  await page.evaluate(async (version) => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.onboarding.provider_setup.status': 'skipped',
      'app.privacy.policy_version': version
    })
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()
  await waitForAppReady(page)
  const browserWindow = await electronApp.browserWindow(page)
  await browserWindow.evaluate((win) => win.setContentSize(1000, 640))
  await page.evaluate(() =>
    window.api.ipcApi.request('navigation.open_route_in_main', { path: '/app/marketplace/plugins' })
  )

  await page.getByRole('button', { name: 'Install Plugin', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Install extension' })
  await dialog.getByRole('tab', { name: 'Archive / JSON' }).click()
  await dialog.getByRole('textbox', { name: 'Archive / JSON' }).fill(archive)
  await dialog.getByRole('button', { name: 'Preview', exact: true }).click()

  const review = page.getByRole('dialog', { name: 'Review Plugin' })
  const viewport = review.getByRole('region', { name: 'Review Plugin' })
  const endpoint = viewport.getByText(endpointUrl, { exact: true })
  await endpoint.evaluate((element) => element.scrollIntoView({ block: 'center' }))
  await viewport.hover({ position: { x: 20, y: 60 } })
  await page.mouse.wheel(0, 20)
  await expect(review.locator('[data-slot="scroll-area-scrollbar"][data-state="visible"]')).toBeVisible()

  const { thumbLeft, lineRightEdges } = await endpoint.evaluate((element) => {
    const thumb = element.closest('[data-slot="scroll-area"]')!.querySelector('[data-slot="scroll-area-thumb"]')!
    const range = document.createRange()
    range.selectNodeContents(element)
    return {
      thumbLeft: thumb.getBoundingClientRect().left,
      lineRightEdges: [...range.getClientRects()].map((r) => r.right)
    }
  })
  expect(lineRightEdges.length).toBeGreaterThan(1)
  expect(Math.max(...lineRightEdges)).toBeLessThan(thumbLeft)
})
