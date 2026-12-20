import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'

import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'
import { openSettings } from './utils/navigation'

test('WorkBuddy reuses an external WebUI despite a charset example inside a script', async ({
  mainWindow: page,
  electronApp
}, info) => {
  const requests: string[] = []
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`)
    response.setHeader('Content-Type', 'text/html')
    // The UTF-8 nonbreaking space becomes "Â " when decoded as windows-1252.
    response.end(`<script>const sample = '<meta charset="windows-1252">';</script>
      <meta charset="utf-8"><title>WorkBuddy\u00a0Code Remote Control</title>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a TCP port')
    const directory = join(process.env.CS_DEV_PROFILE_ROOT!, 'home', '.codebuddy')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'web-ui-port.json'), JSON.stringify({ ports: [address.port] }))
    await page.evaluate(async (version) => {
      await window.api.preference.setMultiple({
        'app.language': 'en-US',
        'app.privacy.policy_version': version,
        'app.onboarding.provider_setup.status': 'skipped'
      })
    }, LATEST_PRIVACY_POLICY_VERSION)
    await page.reload()
    await openSettings(page)
    await page.locator('[data-ui~="settings.view"]').getByRole('button', { name: 'Agents', exact: true }).click()
    await page.getByText('WorkBuddy Code', { exact: true }).click()
    await page.getByRole('heading', { name: 'WorkBuddy Code' }).waitFor()
    // Supply a local executable through the settings UI without installing the vendor CLI.
    await page.getByRole('button', { name: 'Advanced Settings' }).click()
    await page.getByLabel('Custom executable path').fill(process.execPath)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    const actions = page.getByRole('group', { name: 'Service actions' })
    await actions.waitFor()
    const open = actions.getByRole('button', { name: 'Open WebUI' })
    await page.bringToFront()
    await page.getByText('Saved', { exact: true }).waitFor({ state: 'hidden' })
    // Capture the stopped state too when discovery fails on the unfixed build.
    await open.waitFor({ timeout: 5000 }).catch((error) => {
      if (error.name !== 'TimeoutError') throw error
    })
    const path = info.outputPath('workbuddy.png')
    await page.screenshot({
      path,
      scale: 'css',
      animations: 'disabled',
      mask: [page.getByRole('button', { name: 'Program', exact: true })],
      maskColor: '#cbd5e1'
    })
    await info.attach('WorkBuddy', { path, contentType: 'image/png' })
    const evidence = {
      pid: electronApp.process().pid,
      port: address.port,
      requests,
      controls: await actions.ariaSnapshot()
    }
    const probe = info.outputPath('probe.json')
    await writeFile(probe, JSON.stringify(evidence, null, 2))
    await info.attach('probe', { path: probe, contentType: 'application/json' })
    expect(requests).toContain('GET /')
    await expect(open).toBeVisible()
    await expect(open).toBeEnabled()
    await expect(actions.getByRole('button', { name: /^(Start|Stop) service$/ })).toHaveCount(0)
  } finally {
    await server[Symbol.asyncDispose]()
  }
})
