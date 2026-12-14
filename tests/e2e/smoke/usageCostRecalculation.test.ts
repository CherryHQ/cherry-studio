import { once } from 'node:events'
import { createServer } from 'node:http'

import type { ElectronApplication, Page } from '@playwright/test'

import type { AiUsageRecordListResponse } from '../../../src/shared/data/api/schemas/aiUsageRecords'
import type { DataRequest } from '../../../src/shared/data/api/types'
import { ThemeMode } from '../../../src/shared/data/preference/preferenceTypes'
import type { Model } from '../../../src/shared/data/types/model'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { sendChatMarker } from '../regression/helpers/chat'
import { closeOpenSettingsDrawer } from '../regression/helpers/settings'
import { closeElectronApp, expect, launchSmokeElectron, test } from './fixtures/electron.fixture'
import { openSettings } from './utils/navigation'
import { uiLocator } from './utils/uiLocator'

const providerId = 'usage-smoke'
const modelId = 'usage-metered'
const answer = 'Measured usage reply.'

async function mainWindow(app: ElectronApplication) {
  const main = () => app.windows().find((page) => /\/windows\/main\/index\.html(?:[?#]|$)/.test(page.url()))
  await expect.poll(() => Boolean(main()), { timeout: 60000 }).toBe(true)
  const page = main()!
  await page.waitForFunction(() => Boolean(window.api?.preference))
  return page
}

async function request<T = unknown>(page: Page, path: string, method: DataRequest['method'] = 'GET', body?: unknown) {
  const result = await page.evaluate((req) => window.api.dataApi.request(req), {
    id: crypto.randomUUID(),
    method,
    path,
    body
  })
  expect(result.status, path).toBe(method === 'POST' ? 201 : 200)
  return result.data as T
}

async function recordChat(page: Page, baseUrl: string) {
  await page.evaluate(
    (version) =>
      window.api.preference.setMultiple({
        'app.language': 'en-US',
        'app.onboarding.provider_setup.status': 'skipped',
        'app.privacy.policy_version': version,
        'topic.naming.enabled': false
      }),
    LATEST_PRIVACY_POLICY_VERSION
  )
  await request(page, '/providers', 'POST', {
    providerId,
    name: 'Usage smoke',
    defaultChatEndpoint: 'openai-chat-completions',
    endpointConfigs: { 'openai-chat-completions': { baseUrl } },
    apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
  })
  await request(page, `/providers/${providerId}`, 'PATCH', { isEnabled: true })
  await request(page, '/models', 'POST', [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }])
  const { id: assistantId } = await request<{ id: string }>(page, '/assistants', 'POST', {
    name: 'Usage assistant',
    modelId: `${providerId}::${modelId}`
  })
  const { id: topicId } = await request<{ id: string }>(page, '/topics', 'POST', {
    assistantId,
    name: 'Usage smoke topic'
  })
  await page.reload()
  await expect(uiLocator(page, 'app.content').first()).toBeVisible()
  await page.evaluate(
    (path) => window.dispatchEvent(new CustomEvent('cherry:open-main-route', { cancelable: true, detail: { path } })),
    `/app/chat?assistantId=${assistantId}&topicId=${topicId}`
  )
  await expect(
    page.locator('[data-ui~="app.tab-bar"] [data-active="true"]').filter({ hasText: 'Usage smoke topic' })
  ).toBeVisible()
  const messageId = await sendChatMarker(page, 'Measure this request.', answer)
  const usage = await request<AiUsageRecordListResponse>(page, '/ai-usage-records')
  expect(usage.items).toMatchObject([{ messageId, inputTokens: 120, outputTokens: 40, totalTokens: 160, cost: null }])
  return [
    `/messages/${messageId}`,
    `/topics/${topicId}`,
    `/assistants/${assistantId}`,
    '/agents',
    `/providers/${providerId}`
  ]
}

async function settings(page: Page, name: string) {
  await openSettings(page)
  await uiLocator(page, 'settings.navigation').getByRole('button', { name, exact: true }).click()
}

async function setPrices(page: Page, input: number, output: number) {
  await settings(page, 'Model Provider')
  await page.getByTestId(`provider-list-item-${providerId}`).click()
  const list = page.getByTestId('provider-model-list')
  await list.getByText(modelId, { exact: true }).first().hover()
  await list.getByRole('button', { name: 'Settings', exact: true }).click()
  const drawer = page.getByRole('dialog', { name: 'Edit Model' })
  await expect(drawer.getByLabel('Currency', { exact: true })).toContainText('$')
  for (const [label, value] of [
    ['Input Price', input],
    ['Output Price', output]
  ] as const) {
    const field = drawer.getByLabel(label, { exact: true })
    await field.fill(String(value))
    await field.blur()
  }
  await expect
    .poll(async () => (await request<Model[]>(page, '/models')).find((m) => m.providerId === providerId)?.pricing)
    .toMatchObject({
      input: { currency: 'USD', perMillionTokens: input },
      output: { currency: 'USD', perMillionTokens: output }
    })
  await closeOpenSettingsDrawer(page)
  await settings(page, 'Usage')
}

const action = (page: Page) => page.getByRole('button', { name: 'Recalculate costs', exact: true })
const entry = (page: Page) => page.getByRole('row').filter({ hasText: modelId })
const total = (page: Page) => page.getByText('Total cost', { exact: true }).filter({ visible: true }).locator('..')

async function confirm(page: Page, amount: string) {
  await action(page).click()
  const dialog = page.getByRole('dialog', { name: 'Recalculate historical costs' })
  await expect(dialog).toContainText('1 historical usage record')
  await dialog.getByRole('button', { name: 'Recalculate', exact: true }).click()
  await expect(page.getByText('Recalculated cost for 1 usage record.', { exact: true }).first()).toBeVisible()
  await expect(total(page)).toContainText(amount)
  await expect(entry(page)).toContainText(amount)
  await expect(page.getByLabel('Total · Cost', { exact: true }).filter({ visible: true })).toHaveText(amount)
}

test('recalculates historical estimates only after confirmation and retains them across restart', async ({}, testInfo) => {
  const server = createServer((req, res) => {
    req.resume()
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (choices: unknown[], usage?: object) =>
      res.write(
        `data: ${JSON.stringify({ id: 'chatcmpl-usage', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: modelId, choices, usage })}\n\n`
      )
    send([{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }])
    send([{ index: 0, delta: {}, finish_reason: 'stop' }])
    send([], { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 })
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const env = { ...process.env, NODE_ENV: 'development' }
  Reflect.deleteProperty(env, 'ELECTRON_RENDERER_URL')
  const launch = () => launchSmokeElectron({ args: ['.'], env, timeout: 60000 })
  let app: ElectronApplication | undefined
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Loopback provider did not bind')
    app = await launch()
    let page = await mainWindow(app)
    const paths = await recordChat(page, `http://127.0.0.1:${address.port}/v1`)
    await setPrices(page, 10, 20)
    await expect(total(page)).toContainText('N/A')
    await expect(entry(page)).toContainText('Unable to estimate')
    await page.screenshot({ path: testInfo.outputPath('01-before.png') })
    const unrelated = () => Promise.all(paths.map((path) => request(page, path)))
    const before = await unrelated()
    const original = await request(page, '/ai-usage-records')
    await action(page).click()
    const dialog = page.getByRole('dialog', { name: 'Recalculate historical costs' })
    await expect(dialog).toContainText('1 historical usage record')
    await expect(dialog).toContainText('all historical usage records')
    await page.screenshot({ path: testInfo.outputPath('02-preview.png') })
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
    expect(await request(page, '/ai-usage-records')).toEqual(original)
    expect(await unrelated()).toEqual(before)
    await page.getByRole('combobox', { name: 'Metric' }).click()
    await page.getByRole('option', { name: 'Cost', exact: true }).click()
    await page.getByRole('radio', { name: 'Total', exact: true }).click()
    await confirm(page, '$0.0020')
    await page.screenshot({ path: testInfo.outputPath('03-after.png') })
    expect(await unrelated()).toEqual(before)
    await page.evaluate(() => window.api.ipcApi.request('navigation.open_route_in_main', { path: '/app/launchpad' }))
    const apps = page.getByRole('heading', { name: 'Apps', exact: true })
    await expect(apps).toBeVisible()
    await uiLocator(page, 'app.content')
      .locator('section')
      .filter({ has: apps })
      .locator('button[data-dnd-row-control]:visible')
      .filter({ hasText: 'Usage' })
      .click()
    await expect(total(page)).toContainText('$0.0020')
    await expect(entry(page)).toContainText('$0.0020')
    await action(page).click()
    await expect(page.getByText(/All eligible historical usage records/)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Recalculate', exact: true })).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('04-no-changes.png') })
    await page.getByRole('dialog').getByRole('button', { name: 'Confirm', exact: true }).click()
    await expect(page.getByRole('dialog')).toBeHidden()
    await setPrices(page, 20, 40)
    await expect(total(page)).toContainText('$0.0020')
    await confirm(page, '$0.0040')
    expect(await unrelated()).toEqual(before)
    await closeElectronApp(app)
    app = undefined
    app = await launch()
    page = await mainWindow(app)
    await expect(uiLocator(page, 'app.content').first()).toBeVisible()
    await settings(page, 'Usage')
    await expect(total(page)).toContainText('$0.0040')
    await expect(entry(page)).toContainText('$0.0040')
    expect(await unrelated()).toEqual(before)

    await page.evaluate((theme) => window.api.preference.set('ui.theme_mode', theme), ThemeMode.dark)
    await page.reload()
    await expect(uiLocator(page, 'app.content').filter({ visible: true }).first()).toBeVisible()
    const bw = await app.browserWindow(page)
    await bw.evaluate((w) => {
      // The main window normally enforces a 960px minimum width.
      w.setMinimumSize(720, w.getMinimumSize()[1])
      w.setSize(720, 800)
    })
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(720)
    await settings(page, 'Usage')
    const button = action(page)
    await expect(button).toBeVisible()
    await expect
      .poll(() =>
        button.evaluate((element) => {
          const { left, right } = element.getBoundingClientRect()
          return left >= 0 && right <= window.innerWidth
        })
      )
      .toBe(true)
    await expect(page.locator('body')).toHaveClass(/\bdark\b/)
    await page.screenshot({ path: testInfo.outputPath('05-narrow-dark.png') })
  } finally {
    server.close()
    if (app) await closeElectronApp(app)
  }
})
