import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { failResponse } from '../fixtures/responseError'
import { encodePng } from '../fixtures/samplePng'
import { selectVisibleModel } from '../helpers/models'
import { selectSidebarApp } from '../helpers/navigation'

/** SiliconFlow model id; the registry resolves `kolors` from it. */
const KOLORS = 'Kwai-Kolors/Kolors'
const PROMPT = 'A lone lighthouse on a cliff at dusk, warm beam over calm water.'
const IMAGE_PATH = '/v1/images/generations'
/** en-US `paintings.req_error_token`; prepareScenario pins the UI language to en-US. */
const TOKEN_ERROR = 'Please check the validity of the token'
const BILLING_DETAIL = 'MP92_BILLING_DETAIL'
/** A provider-private field the UI must never quote. */
const PRIVATE_PAYLOAD = 'MP92_PRIVATE_RESPONSE_PAYLOAD'
const KEYS = { invalid: 'mp92-invalid-key', noBalance: 'mp92-no-balance-key', valid: 'mp92-valid-key' } as const
type Credential = keyof typeof KEYS

interface FixtureProvider {
  credential: Credential
  id: string
  key: string
  name: string
}

interface ImageRequest {
  credential: Credential | 'unknown'
  model: unknown
  path: string
  prompt: unknown
  status: number
}

function credentialFor(authorization: string | undefined): Credential | 'unknown' {
  return (
    (Object.keys(KEYS) as Credential[]).find((credential) => authorization === `Bearer ${KEYS[credential]}`) ??
    'unknown'
  )
}

/**
 * MP-92: painting provider errors and recovery. Each configured API key makes the loopback answer
 * like a provider would — 401 for an invalid token, 403 for an exhausted balance, an image otherwise —
 * so the case checks what the app reports and whether it recovers, not model quality or real billing.
 */
export async function paintingProviderErrors(page: Page, testInfo: TestInfo): Promise<void> {
  const image = encodePng(1024, 1024, [224, 128, 48]).toString('base64')
  const requests: ImageRequest[] = []
  const respond = (credential: Credential | 'unknown'): { status: number; payload: object } => {
    switch (credential) {
      case 'invalid':
        // Providers echo the rejected key in this message; the UI must not repeat it.
        return {
          status: 401,
          payload: {
            error: {
              message: `Incorrect API key provided: ${KEYS.invalid}. Check the provider console.`,
              type: 'invalid_request_error',
              code: 'invalid_api_key'
            },
            debug: PRIVATE_PAYLOAD
          }
        }
      case 'noBalance':
        // 403 is the status the product's painting transports read as "no balance" (dmxapiTransport).
        return {
          status: 403,
          payload: {
            error: {
              message: `Insufficient balance: ${BILLING_DETAIL}`,
              type: 'insufficient_quota',
              code: 'insufficient_quota'
            },
            debug: PRIVATE_PAYLOAD
          }
        }
      case 'valid':
        return { status: 200, payload: { images: [{ b64_json: image }] } }
      default:
        return { status: 401, payload: { error: { message: 'Unexpected MP92 credential' } } }
    }
  }
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock image endpoint that answers 401, 403 or an image by API key; real Electron UI, IPC and persisted data. Does not validate external model quality or real provider billing.'
  })
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>
      const credential = credentialFor(req.headers.authorization)
      const unexpected = { status: 404, payload: { error: { message: 'Unexpected MP92 endpoint' } } }
      const { status, payload } = req.url === IMAGE_PATH ? respond(credential) : unexpected
      requests.push({ path: req.url ?? '', credential, status, model: body.model, prompt: body.prompt })
      res.setHeader('Content-Type', 'application/json')
      res.writeHead(status).end(JSON.stringify(payload))
    })().catch(() => failResponse(res))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const stamp = Date.now()
  const invalid: FixtureProvider = {
    credential: 'invalid',
    id: `regression-mp92-invalid-${stamp}`,
    key: KEYS.invalid,
    name: 'MP92 invalid token loopback'
  }
  const noBalance: FixtureProvider = {
    credential: 'noBalance',
    id: `regression-mp92-balance-${stamp}`,
    key: KEYS.noBalance,
    name: 'MP92 no balance loopback'
  }
  const valid: FixtureProvider = {
    credential: 'valid',
    id: `regression-mp92-valid-${stamp}`,
    key: KEYS.valid,
    name: 'MP92 valid loopback'
  }
  const providers = [invalid, noBalance, valid]
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, [...getSensitiveConfigValues(), ...Object.values(KEYS)]))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const attachRequests = () =>
    testInfo.attach('MP-92 provider request journal (loopback fixture)', {
      body: JSON.stringify(requests, null, 2),
      contentType: 'application/json'
    })
  try {
    const statuses = await page.evaluate(
      async ({ providers, baseUrl, modelId }) => {
        const statuses: number[] = []
        for (const { id, name, key } of providers) {
          const provider = await window.api.dataApi.request({
            id: `mp92-provider-${id}`,
            method: 'POST',
            path: '/providers',
            body: {
              providerId: id,
              presetProviderId: 'silicon',
              name,
              defaultChatEndpoint: 'openai-chat-completions',
              endpointConfigs: { 'openai-chat-completions': { baseUrl } },
              apiKeys: [{ id: 'mock-key', key, isEnabled: true }]
            }
          })
          const enabled = await window.api.dataApi.request({
            id: `mp92-enable-${id}`,
            method: 'PATCH',
            path: `/providers/${id}`,
            body: { isEnabled: true }
          })
          statuses.push(provider.status, enabled.status)
        }
        const created = await window.api.dataApi.request({
          id: 'mp92-models',
          method: 'POST',
          path: '/models',
          body: providers.map(({ id }) => ({
            providerId: id,
            modelId,
            presetModelId: 'kolors',
            capabilities: ['image-generation'],
            inputModalities: ['text'],
            outputModalities: ['image']
          }))
        })
        statuses.push(created.status)
        return statuses
      },
      { providers, baseUrl: `http://127.0.0.1:${port}/v1`, modelId: KOLORS }
    )
    expect(statuses).toEqual([201, 200, 201, 200, 201, 200, 201])
    await page.reload()
    await selectSidebarApp(page, 'Paintings')
    const view = page.locator('[data-ui~="paintings.view"]:visible')
    await expect(view).toBeVisible()
    await view.getByRole('button', { name: 'New Image', exact: true }).click()
    const editor = view.locator('[contenteditable="true"]').first()
    await expect(editor).toBeEditable()
    await editor.fill(PROMPT)
    const modelTrigger = view.locator('[data-selector-shell-root="true"] > button').first()
    const send = view.getByRole('button', { name: 'Send', exact: true })
    const pause = view.locator('[data-ui~="chat.composer.action.pause"]')
    const generating = view.getByRole('status', { name: /Drawing in progress/ })
    const dialog = page.locator('[data-confirm-popup="true"]:visible')
    const result = view.getByTestId('artboard-image-transform').last()
    const imageRequests = () => requests.filter(({ path }) => path === IMAGE_PATH)
    const useProvider = async (provider: FixtureProvider): Promise<void> => {
      await modelTrigger.click()
      await selectVisibleModel(page, KOLORS, provider.id)
      await expect(modelTrigger).toContainText(`| ${provider.name}`)
    }
    // The loopback answers at once, so this budget covers only the app surfacing the failure.
    // A reported failure must also end the generating state: no pause button, no skeleton, Send back.
    const expectFailureReported = async (shows: string[], hides: string[], name: string): Promise<void> => {
      await expect(dialog).toBeVisible({ timeout: 30_000 })
      for (const text of shows) await expect(dialog).toContainText(text)
      for (const text of hides) await expect(dialog).not.toContainText(text)
      // Neither a configured key nor a provider-private field may reach the user-facing text.
      for (const secret of [...Object.values(KEYS), PRIVATE_PAYLOAD]) await expect(dialog).not.toContainText(secret)
      await screenshot(name)
      await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
      await expect(dialog).toHaveCount(0)
      // The modal marks the app content aria-hidden while open, so role locators only resolve after it closes.
      await expect(pause).toHaveCount(0)
      await expect(generating).toHaveCount(0)
      await expect(send).toBeEnabled()
    }

    // 1–2. An invalid token is reported as such, without the key, and the request is not retried.
    await useProvider(invalid)
    await send.click()
    await expect.poll(() => imageRequests().length).toBe(1)
    expect(imageRequests()[0]).toMatchObject({ credential: 'invalid', status: 401, model: KOLORS, prompt: PROMPT })
    await expectFailureReported([TOKEN_ERROR], ['Insufficient balance'], 'MP-92 invalid token error')
    expect(imageRequests()).toHaveLength(1)

    // 3. A provider without balance: the quota message is shown, not the token one, and nothing retries.
    await useProvider(noBalance)
    await expect(editor).toHaveText(PROMPT)
    await send.click()
    await expect.poll(() => imageRequests().length).toBe(2)
    expect(imageRequests()[1]).toMatchObject({ credential: 'noBalance', status: 403, model: KOLORS, prompt: PROMPT })
    await expectFailureReported(
      ['Insufficient balance', BILLING_DETAIL],
      [TOKEN_ERROR],
      'MP-92 insufficient balance error'
    )
    expect(imageRequests()).toHaveLength(2)

    // 4. Back on a valid provider the same prompt generates without any error dialog.
    await useProvider(valid)
    await expect(editor).toHaveText(PROMPT)
    await send.click()
    await expect.poll(() => imageRequests().length).toBe(3)
    expect(imageRequests()[2]).toMatchObject({ credential: 'valid', status: 200, model: KOLORS, prompt: PROMPT })
    await expect(result).toBeVisible({ timeout: 60_000 })
    await expect(view.getByTestId('artboard-prompt-bar-measure')).toContainText(PROMPT)
    await expect(dialog).toHaveCount(0)
    expect(imageRequests()).toHaveLength(3)
    await screenshot('MP-92 recovery on the valid provider')
  } finally {
    try {
      await page.evaluate(
        async (ids: string[]) => {
          for (const id of ids) {
            await window.api.dataApi.request({ id: `mp92-cleanup-${id}`, method: 'DELETE', path: `/providers/${id}` })
          }
        },
        providers.map(({ id }) => id)
      )
      await attachRequests()
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }
  }
}
