import { once } from 'node:events'
import { mkdir, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

import { errors, type Page } from '@playwright/test'

import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { selectSidebarApp } from '../regression/navigation'
import { closeElectronApp, expect, launchSmokeElectron, test as base } from './fixtures/electron.fixture'

const NEEDLE = 'NeedleFromToolTurn'
const REPORT_PATH =
  process.platform === 'win32' ? `C:\\Users\\tester\\Downloads\\${NEEDLE}.txt` : `/Users/tester/Downloads/${NEEDLE}.txt`
const ANSWER = `The search completed. Saved to ${REPORT_PATH}.`
const QUERY = 'Cherry Studio smoke test search'
const SEARCH_RESULT_URL = 'https://example.com/cherry-studio'
const PROVIDER_ID = 'global-search-preview-smoke'
const MODEL_ID = 'mock-chat'
const ASSISTANT_NAME = 'Global search preview smoke'

const test = base.extend({
  electronApp: async ({}, use, testInfo) => {
    const profile = testInfo.outputPath('profile')
    const env = { ...process.env, NODE_ENV: 'development', CS_DEV_PROFILE_ROOT: profile }
    Reflect.deleteProperty(env, 'ELECTRON_RENDERER_URL')

    try {
      await mkdir(profile, { recursive: true })
      const app = await launchSmokeElectron({ args: ['.'], env, timeout: 60_000 })
      try {
        await use(app)
      } finally {
        await closeElectronApp(app)
      }
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }
})

test.setTimeout(180_000)

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

async function serveMock(request: IncomingMessage, response: ServerResponse) {
  if (request.method === 'GET' && request.url === '/v1/models') {
    json(response, 200, { object: 'list', data: [{ id: MODEL_ID, object: 'model' }] })
    return
  }
  if (request.method === 'POST' && request.url === '/v1/tools/search') {
    const { query } = await readBody(request)
    if (query !== QUERY) {
      json(response, 400, { error: 'Unexpected search query' })
      return
    }
    json(response, 200, {
      results: [{ title: 'Cherry Studio', url: SEARCH_RESULT_URL, snippet: 'Local smoke result.' }]
    })
    return
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    json(response, 404, {})
    return
  }

  const { messages } = (await readBody(request)) as {
    messages: Array<{ role: string; tool_call_id?: string; content?: string }>
  }
  const toolResult = messages.find((message) => message.role === 'tool' && message.tool_call_id === 'call-search')
  if (toolResult && !toolResult.content?.includes(SEARCH_RESULT_URL)) {
    json(response, 502, { error: 'Expected the local web search result in the tool output' })
    return
  }
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const chunk = (delta: object, finishReason: string | null = null) => {
    response.write(
      `data: ${JSON.stringify({ id: 'chatcmpl-preview', object: 'chat.completion.chunk', created: 1, model: MODEL_ID, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
    )
  }

  chunk({ role: 'assistant', content: '' })
  if (toolResult) {
    chunk({ content: ANSWER })
    chunk({}, 'stop')
  } else {
    chunk({
      tool_calls: [
        {
          index: 0,
          id: 'call-search',
          type: 'function',
          function: { name: 'web_search', arguments: JSON.stringify({ query: QUERY }) }
        }
      ]
    })
    chunk({}, 'tool_calls')
  }
  response.end('data: [DONE]\n\n')
}

async function finishOnboarding(page: Page) {
  const shell = page.locator('main[data-ui~="app.content"]')
  const languageSelect = page.locator('[data-onboarding-language-select]')
  const setUpLater = page.getByRole('button', { name: 'Set up later', exact: true })
  const ready = shell.or(languageSelect).filter({ visible: true }).first()

  for (let attempt = 0; attempt < 4; attempt++) {
    await expect(ready).toBeVisible({ timeout: 60_000 })
    if (await shell.isVisible()) return
    if (attempt === 0) {
      await languageSelect.locator('button[data-slot="select-trigger"]').click()
      await page.getByRole('option', { name: 'English', exact: true }).click()
    }
    await setUpLater.click()
    try {
      await shell.waitFor({ state: 'visible', timeout: 5_000 })
      return
    } catch (error) {
      if (!(error instanceof errors.TimeoutError)) throw error
    }
  }
  await expect(shell).toBeVisible({ timeout: 60_000 })
}

async function configureAssistant(page: Page, origin: string) {
  const responses = await page.evaluate(
    async ({ providerId, modelId, uniqueModelId, assistantName, origin }) => {
      const { dataApi, preference } = window.api
      const provider = await dataApi.request({
        id: 'preview-provider',
        method: 'POST',
        path: '/providers',
        body: {
          providerId,
          name: 'Preview smoke mock',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: { 'openai-chat-completions': { baseUrl: `${origin}/v1` } },
          apiKeys: [{ id: 'mock-key', key: 'mock-key', isEnabled: true }]
        }
      })
      const enabled = await dataApi.request({
        id: 'preview-provider-enable',
        method: 'PATCH',
        path: `/providers/${providerId}`,
        body: { isEnabled: true }
      })
      const models = await dataApi.request({
        id: 'preview-model',
        method: 'POST',
        path: '/models',
        body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'], capabilities: ['function-call'] }]
      })
      const assistant = await dataApi.request({
        id: 'preview-assistant',
        method: 'POST',
        path: '/assistants',
        body: { name: assistantName, modelId: uniqueModelId }
      })
      const updated = await dataApi.request({
        id: 'preview-assistant-update',
        method: 'PATCH',
        path: `/assistants/${(assistant.data as { id: string }).id}`,
        body: { settings: { enableWebSearch: true } }
      })
      await preference.set('app.language', 'en-US')
      await preference.set('topic.naming.enabled', false)
      await preference.set('chat.web_search.default_search_keywords_provider', 'deepseek')
      await preference.set('chat.web_search.model_tools_preferred', false)
      await preference.set('chat.web_search.provider_overrides', {
        deepseek: { apiKeys: ['mock-search-key'], capabilities: { searchKeywords: { apiHost: origin } } }
      })
      return { provider, enabled, models, assistant, updated }
    },
    {
      providerId: PROVIDER_ID,
      modelId: MODEL_ID,
      uniqueModelId: createUniqueModelId(PROVIDER_ID, MODEL_ID),
      assistantName: ASSISTANT_NAME,
      origin
    }
  )
  expect(responses.provider).toHaveProperty('status', 201)
  expect(responses.enabled).toHaveProperty('status', 200)
  expect(responses.models).toHaveProperty('status', 201)
  expect(responses.assistant).toHaveProperty('status', 201)
  expect(responses.updated).toHaveProperty('status', 200)
}

test('global search opens a message with tool calls without a render error', async ({ mainWindow }, testInfo) => {
  const server = createServer((request, response) => {
    void serveMock(request, response).catch((error: unknown) =>
      json(response, 500, { error: error instanceof Error ? error.message : String(error) })
    )
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Fixture failed to bind a TCP port')

    await mainWindow.route(/^https?:\/\//, (route) => {
      const hostname = new URL(route.request().url()).hostname
      return hostname === '127.0.0.1' || hostname === 'localhost' ? route.continue() : route.abort()
    })
    await finishOnboarding(mainWindow)
    await configureAssistant(mainWindow, `http://127.0.0.1:${address.port}`)
    await mainWindow.reload()

    await selectSidebarApp(mainWindow, 'Chat')
    const chatView = mainWindow.locator('[data-ui~="chat.view"]:visible')
    await expect(chatView).toBeVisible({ timeout: 60_000 })
    const assistantRow = chatView
      .locator('[data-ui~="chat.group-header"]:not(:has([data-ui~="chat.group-header"]))')
      .filter({ has: mainWindow.getByRole('button', { name: ASSISTANT_NAME, exact: true }) })
    await assistantRow.hover()
    await assistantRow.getByRole('button', { name: 'New Chat', exact: true }).click()
    await expect(chatView.getByRole('button', { name: 'Selected models', exact: true })).toContainText(MODEL_ID)
    const composer = chatView.locator('[data-ui~="chat.composer"]:visible')
    await composer
      .locator('[data-ui~="part:composer-input"] [contenteditable="true"]:visible')
      .fill('Search the web for Cherry Studio.')
    await composer.getByRole('button', { name: 'Send', exact: true }).click()
    const messages = chatView.getByRole('region', { name: 'Messages', exact: true })
    await expect(messages.getByText(ANSWER, { exact: true })).toBeVisible({ timeout: 60_000 })
    await expect(messages.getByTestId('completed-process-trigger')).toBeVisible({ timeout: 60_000 })

    const renderErrors: string[] = []
    const collectRenderError = (message: string) => {
      if (/insertBefore|NotFoundError/.test(message)) renderErrors.push(message)
    }
    mainWindow.on('console', (message) => {
      if (message.type() === 'error') collectRenderError(message.text())
    })
    mainWindow.on('pageerror', (error) => collectRenderError(`${error.name}: ${error.message}`))

    await mainWindow
      .locator('[data-ui~="app.tab-bar"]')
      .getByRole('button', { name: 'Open global search', exact: true })
      .click()
    const search = mainWindow.getByRole('dialog', { name: 'Open global search', exact: true })
    await search
      .getByRole('combobox', {
        name: 'Search conversations, tasks, assistants, agents, and knowledge...',
        exact: true
      })
      .fill(NEEDLE)
    const result = search.locator('#global-search-listbox').getByRole('option', { name: new RegExp(NEEDLE) })
    await expect(result).toBeVisible({ timeout: 60_000 })
    await result.click()

    const preview = search.getByRole('complementary')
    const renderError = mainWindow.getByText('This content block failed to render', { exact: true })
    const fileIcon = preview.getByText(REPORT_PATH, { exact: true }).locator('svg')
    // Wait for the icon swap or the fallback that replaces the answer if placement crashes.
    await expect(fileIcon.or(renderError).filter({ visible: true }).first()).toBeVisible()
    await expect(renderError).toHaveCount(0)
    const messageBody = preview
      .locator('[data-global-search-preview-message-body="true"]:visible')
      .filter({ has: mainWindow.getByText(ANSWER, { exact: true }) })
    const answer = messageBody.getByText(ANSWER, { exact: true })
    await expect(answer).toBeVisible()
    await expect(messageBody.getByTestId('completed-process-trigger')).toBeVisible()
    expect(renderErrors).toEqual([])

    await expect
      .poll(() =>
        answer.evaluate((element, needle) => {
          let hasMatch = false
          CSS.highlights.get('global-search-preview-matches')?.forEach((range) => {
            if (element.contains(range.startContainer) && String(range) === needle) hasMatch = true
          })
          return hasMatch
        }, NEEDLE)
      )
      .toBe(true)
    const screenshot = testInfo.outputPath('global-search-tool-call-preview.png')
    await preview.screenshot({ path: screenshot })
    await testInfo.attach('global-search-tool-call-preview', { path: screenshot, contentType: 'image/png' })
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
      server.closeAllConnections()
    })
  }
})
