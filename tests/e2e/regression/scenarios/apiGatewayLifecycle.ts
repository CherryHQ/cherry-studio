import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'

import { expect, type Page, type TestInfo } from '@playwright/test'

import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { OutputFor } from '@shared/ipc/types'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { openCodeTool } from '../helpers/codeTools'
import { ensureCustomChatProvider } from '../helpers/models'
import { openLaunchpadApp } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const GATEWAY_TITLE = 'Unified Gateway'
const REQUEST_TIMEOUT_MS = 10_000

async function reserveLoopbackPort(): Promise<number> {
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = (reservation.address() as AddressInfo).port
  await new Promise<void>((resolve, reject) => reservation.close((error) => (error ? reject(error) : resolve())))
  return port
}

export async function apiGatewayLifecycle(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  testInfo.annotations.push(
    {
      type: 'coverage-note',
      description:
        'Selecting a gateway model in Agent Services syncs the OpenClaw runtime config, so that page is only checked for the offered model and the gateway is started from its own page. A bare loopback GET /v1/models is keyless by design (lanGuard.allowsKeylessModelRequest), so the 401/403 checks send a cross-origin Origin header to exercise the API key.'
    },
    {
      type: 'uncovered',
      description: `The "Keep Cherry Studio running after enabling" hint (code.api_gateway.requires_running) has no reachable control: its only caller opens the configuration panel instead whenever no gateway model resolves.`
    }
  )
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const providerId = await ensureCustomChatProvider(app, page)
  await closeSettings(page)
  const { chatModel } = app.config.customProvider
  const gatewayModelId = `${providerId}:${chatModel}`
  const original = await page.evaluate(async () => ({
    enabled: await window.api.preference.get('feature.api_gateway.enabled'),
    host: await window.api.preference.get('feature.api_gateway.host'),
    port: await window.api.preference.get('feature.api_gateway.port'),
    running: (await window.api.cache.getAllShared())['feature.api_gateway.running']?.value ?? false
  }))
  const port = await reserveLoopbackPort()
  const url = `http://127.0.0.1:${port}`
  const request = (path: string, headers: Record<string, string>) =>
    fetch(`${url}${path}`, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  const failureCode = (error: unknown): string => {
    const cause = (error as { cause?: { code?: string; errors?: Array<{ code?: string }> } }).cause
    return cause?.code ?? cause?.errors?.[0]?.code ?? String(error)
  }
  const httpStatus = async (path: string, headers: Record<string, string>) => {
    try {
      const response = await request(path, headers)
      return `HTTP ${response.status}`
    } catch (error) {
      return failureCode(error)
    }
  }
  // A bare loopback model listing is keyless, so a browser origin makes the API key decisive.
  const crossOrigin = { origin: 'https://example.org' }

  // The coding partner page must offer the configured model through the gateway.
  await openCodeTool(page, 'OpenClaw')
  const agentModels = page
    .locator('[data-ui~="code.view"]:visible')
    .first()
    .getByRole('region', { name: 'Models', exact: true })
  await agentModels.getByRole('button', { name: 'Search', exact: true }).click()
  await agentModels.getByRole('textbox', { name: 'Search models...', exact: true }).fill(chatModel)
  await expect(agentModels.getByRole('button', { name: `${chatModel} · ${GATEWAY_TITLE}`, exact: true })).toBeVisible()

  try {
    // Nothing else may own the port, and the case begins from the product's stopped state.
    await page.evaluate(
      async ({ port, running }) => {
        if (running) {
          const stopped = (await window.api.ipcApi.request('api_gateway.stop')) as IpcResult<
            OutputFor<'api_gateway.stop'>
          >
          if (!stopped.ok || !stopped.data.success) throw new Error('Unified Gateway did not stop for the case setup')
        }
        await window.api.preference.setMultiple({
          'feature.api_gateway.host': '127.0.0.1',
          'feature.api_gateway.port': port
        })
      },
      { port, running: original.running }
    )
    await openLaunchpadApp(page, GATEWAY_TITLE)
    const panel = page.locator('[data-ui~="api-gateway.panel"]:visible')
    await expect(panel).toBeVisible()
    const status = panel.getByRole('status').filter({ hasText: /^(Running|Stopped)$/ })
    const start = panel.getByRole('button', { name: 'Start', exact: true })
    const stop = panel.getByRole('button', { name: 'Stop', exact: true })
    await expect(status).toHaveText('Stopped')
    await expect(start).toBeVisible()
    await expect(panel.getByRole('spinbutton', { name: 'Port', exact: true })).toHaveValue(String(port))

    await start.click()
    await expect(status).toHaveText('Running')
    await expect(stop).toBeVisible()
    await expect.poll(() => httpStatus('/health', {})).toBe('HTTP 200')
    await expect(panel.getByText(`${url}/v1`, { exact: true })).toBeVisible()
    const keyInput = panel.locator('input[aria-label="API Key"]')
    await expect(keyInput).toHaveValue(/^cs-sk-/)
    const authorization = { authorization: `Bearer ${await keyInput.inputValue()}` }

    // The address and key shown on the page are what a curl client uses.
    const listed = await request('/v1/models', authorization)
    expect(listed.status).toBe(200)
    const body = (await listed.json()) as { object: string; data: Array<{ id: string; object: string }> }
    expect(body.object).toBe('list')
    expect(body.data.every(({ object }) => object === 'model')).toBe(true)
    expect(body.data.map(({ id }) => id)).toContain(gatewayModelId)
    const models = panel.getByRole('region', { name: 'Models', exact: true })
    await models.getByRole('searchbox', { name: 'Search models...', exact: true }).fill(chatModel)
    await expect(models.getByRole('button', { name: `Copy · ${gatewayModelId}`, exact: true })).toBeVisible()
    await screenshot('MP-96 gateway running with the configured model')

    // Missing credentials are rejected with 401 and a wrong key with 403.
    expect((await request('/v1/models', { ...crossOrigin, ...authorization })).status).toBe(200)
    const missing = await request('/v1/models', crossOrigin)
    expect(missing.status).toBe(401)
    expect(((await missing.json()) as { error: string }).error).toMatch(/Unauthorized/)
    const wrongKey = await request('/v1/models', { ...crossOrigin, 'x-api-key': 'cs-sk-not-the-configured-key' })
    expect(wrongKey.status).toBe(403)

    await stop.click()
    await expect(status).toHaveText('Stopped')
    await expect(start).toBeVisible()
    await expect.poll(() => httpStatus('/v1/models', authorization)).toBe('ECONNREFUSED')
    await screenshot('MP-96 gateway stopped')
  } finally {
    await page.evaluate(async (original) => {
      await window.api.ipcApi.request('api_gateway.stop')
      await window.api.preference.setMultiple({
        'feature.api_gateway.host': original.host,
        'feature.api_gateway.port': original.port
      })
      if (original.enabled) await window.api.ipcApi.request('api_gateway.start')
    }, original)
  }
}
