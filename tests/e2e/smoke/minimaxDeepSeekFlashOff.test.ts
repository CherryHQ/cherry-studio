import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'

import type { Page } from '@playwright/test'

import type { Model } from '../../../src/shared/data/types/model'
import type { Provider } from '../../../src/shared/data/types/provider'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { selectSidebarApp } from '../regression/navigation'
import { closeElectronApp, expect, launchSmokeElectron, test as base } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

const test = base.extend({
  electronApp: async ({}, use, testInfo) => {
    const profileRoot = testInfo.outputPath('profile')
    const env = { ...process.env, NODE_ENV: 'development', CS_DEV_PROFILE_ROOT: profileRoot }
    Reflect.deleteProperty(env, 'ELECTRON_RENDERER_URL')
    try {
      const app = await launchSmokeElectron({ args: ['.'], env, timeout: 60_000 })
      try {
        await use(app)
      } finally {
        await closeElectronApp(app)
      }
    } finally {
      await rm(profileRoot, { recursive: true, force: true, maxRetries: 3 })
    }
  }
})

const providerId = 'minimax'
const modelId = 'minimax-deepseek-flash'
const apiModelId = 'DeepSeek-Flash'
const marker = 'ISSUE_27829_OFF_PROBE'

async function prepareChat(page: Page, baseUrl: string) {
  const shell = uiLocator(page, 'app.shell')
  const onboarding = page.locator('[data-onboarding-language-select]')
  await expect(shell.or(onboarding).filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 })
  const preferences = {
    'app.language': 'en-US',
    'app.onboarding.provider_setup.status': 'skipped',
    'app.privacy.policy_version': LATEST_PRIVACY_POLICY_VERSION
  } as const
  const readback = await page.evaluate(async (values) => {
    await window.api.preference.setMultiple(values)
    return {
      'app.language': await window.api.preference.get('app.language'),
      'app.onboarding.provider_setup.status': await window.api.preference.get('app.onboarding.provider_setup.status'),
      'app.privacy.policy_version': await window.api.preference.get('app.privacy.policy_version')
    }
  }, preferences)
  expect(readback).toEqual(preferences)

  const saved = await page.evaluate(
    async ({ providerId, modelId, apiModelId, baseUrl }) => {
      const request = async (method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown) => {
        const response = await window.api.dataApi.request({ id: crypto.randomUUID(), method, path, body })
        if (method === 'POST' && path === '/models' && response.status === 409) return response
        if (response.error || response.status >= 400) throw new Error(`${method} ${path}: ${JSON.stringify(response)}`)
        return response
      }
      const providers = await request('GET', '/providers')
      const existing = (providers.data as Provider[]).find((provider) => provider.id === providerId)
      const endpoint = {
        defaultChatEndpoint: 'openai-chat-completions',
        endpointConfigs: { 'openai-chat-completions': { baseUrl } }
      }
      if (!existing) {
        await request('POST', '/providers', {
          providerId,
          presetProviderId: providerId,
          name: 'MiniMax smoke',
          ...endpoint
        })
      }
      await request('PATCH', `/providers/${providerId}`, { ...endpoint, isEnabled: true })
      if (!existing?.apiKeys.length) {
        await request('POST', `/providers/${providerId}/api-keys`, { key: 'sk-e2e-minimax', label: 'e2e' })
      }
      const seedModel = async (id: string) => {
        await request('POST', '/models', [{ providerId, modelId: id, endpointTypes: ['openai-chat-completions'] }])
        const response = await request('GET', `/models/${providerId}::${id}`)
        return { status: response.status, data: response.data as Model }
      }
      const canonical = await seedModel(modelId)
      // ModelService projects the stored modelId as apiModelId. The MiniMax offer also resolves by its API ID.
      return canonical.data.apiModelId === modelId ? seedModel(apiModelId) : canonical
    },
    { providerId, modelId, apiModelId, baseUrl }
  )
  expect(saved, 'MiniMax catalog enrichment must resolve DeepSeek-Flash and expose Off').toMatchObject({
    status: 200,
    data: {
      providerId,
      presetModelId: modelId,
      apiModelId,
      reasoning: { selectableEfforts: expect.arrayContaining(['none', 'low', 'medium', 'high', 'xhigh', 'max']) }
    }
  })

  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(shell.first()).toBeVisible({ timeout: 60_000 })
  await selectSidebarApp(page, 'Chat')
  const chat = uiLocator(page, 'chat.view').filter({ visible: true }).first()
  const assistant = uiLocator(chat, 'chat.group-header').filter({ visible: true }).first()
  await expect(assistant).toBeVisible()
  await assistant.hover()
  await assistant.getByRole('button', { name: 'New Chat', exact: true }).click()
  const selected = page.getByRole('button', { name: 'Selected models', exact: true })
  await selected.click()
  const selector = page.getByTestId('model-selector-content').filter({ visible: true })
  await page.getByTestId('model-selector-search').filter({ visible: true }).fill(apiModelId)
  await selector.getByTestId(`model-selector-item-${saved.data.id}`).click()
  await expect(selector).toBeHidden()
  await expect(selected).toContainText(apiModelId)
  return uiLocator(page, 'chat.composer').filter({ visible: true }).first()
}

test('MiniMax DeepSeek-Flash sends reasoning_effort none when Chat effort is Off', async ({
  mainWindow: page
}, testInfo) => {
  test.setTimeout(180_000)
  const requests: Record<string, unknown>[] = []
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      const data = [{ id: apiModelId, object: 'model', created: 0, owned_by: 'mock' }]
      res.end(JSON.stringify({ object: 'list', data }))
      return
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end()
      return
    }
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    const body: Record<string, unknown> = JSON.parse(raw)
    requests.push(body)
    const metadata = { id: 'chatcmpl-smoke', model: body.model, created: Math.floor(Date.now() / 1000) }
    const message = { role: 'assistant', content: 'OK' }
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const chunk = { ...metadata, object: 'chat.completion.chunk' }
      for (const choice of [
        { index: 0, delta: message, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'stop' }
      ]) {
        res.write(`data: ${JSON.stringify({ ...chunk, choices: [choice] })}\n\n`)
      }
      res.end('data: [DONE]\n\n')
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      const choices = [{ index: 0, message, finish_reason: 'stop' }]
      res.end(JSON.stringify({ ...metadata, object: 'chat.completion', choices }))
    }
  })

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing loopback server address')
    const composer = await prepareChat(page, `http://127.0.0.1:${address.port}/v1`)
    await composer.getByRole('button', { name: 'Response settings', exact: true }).click()
    const effort = page.getByRole('radiogroup', { name: 'Reasoning effort', exact: true })
    await expect(effort).toBeVisible()
    const off = effort.getByRole('radio', { name: 'Off', exact: true })
    await expect(off).toBeVisible()
    await off.locator('xpath=ancestor::label[1]').click()
    await expect(off).toHaveAttribute('aria-checked', 'true')

    const path = testInfo.outputPath('minimax-deepseek-flash-off.png')
    await page.screenshot({ path })
    await testInfo.attach('minimax-deepseek-flash-off', { path, contentType: 'image/png' })
    await page.keyboard.press('Escape')
    await expect(effort).toBeHidden()

    await composer.locator('[contenteditable="true"]').first().fill(marker)
    const send = uiLocator(composer, 'chat.composer.action.send')
    await expect(send).toBeEnabled()
    await send.click()
    const probe = () =>
      requests.find((body) => body.model === apiModelId && JSON.stringify(body.messages).includes(marker))
    await expect.poll(probe, { timeout: 30_000 }).toBeDefined()
    const body = probe()
    expect(body).toHaveProperty('reasoning_effort', 'none')
    expect(body).not.toHaveProperty('thinking')
  } finally {
    server.close()
  }
})
