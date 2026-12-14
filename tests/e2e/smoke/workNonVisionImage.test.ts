import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'

import type { Page } from '@playwright/test'

import en from '../../../src/renderer/i18n/locales/en-us.json'
import { AgentEntitySchema } from '../../../src/shared/data/api/schemas/agents'
import { AgentSessionMessageEntitySchema } from '../../../src/shared/data/api/schemas/agentSessionMessages'
import { AgentSessionEntitySchema } from '../../../src/shared/data/api/schemas/agentSessions'
import { ThemeMode } from '../../../src/shared/data/preference/preferenceTypes'
import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

const textModel = 'mock-text'
const visionModel = 'mock-vision'
const reason = 'The model is not a VLM (Vision Language Model). Please use text-only prompts.'
const diagnosis = en['error.diagnosis.image_input_rejected']

type Message = { role: string; content: string | { type: string; text?: string; image_url?: { url: string } }[] }

async function startProvider() {
  const requests: { model: string; path?: string; image: boolean; status: number }[] = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const { model, messages } = JSON.parse(Buffer.concat(chunks).toString()) as { model: string; messages: Message[] }
    const text = messages
      .filter((m) => m.role === 'user')
      .map(({ content }) => (typeof content === 'string' ? content : content.map((p) => p.text).join('')))
      .join('\n')
    const path = /- "probe\.png": ([^\r\n]+)/.exec(text)?.[1]
    const image = messages.some(
      ({ role, content }) =>
        role === 'user' &&
        Array.isArray(content) &&
        content.some((p) => p.type === 'text') &&
        content.some((p) => p.type === 'image_url' && p.image_url?.url.startsWith('data:image/'))
    )
    const reject = image && text.includes('REJECT_PROBE')
    requests.push({ model, path, image, status: reject ? 400 : 200 })
    if (reject) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          code: 20041,
          message: reason,
          error: { code: 'bad_request', message: reason, type: 'invalid_request_error' }
        })
      )
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const id = 'chatcmpl-' + requests.length
    const emit = (delta: object, finish_reason: string | null = null) => {
      const chunk = {
        id,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason }]
      }
      res.write('data: ' + JSON.stringify(chunk) + '\n\n')
    }
    emit({ role: 'assistant' })
    if (path && !image && messages.at(-1)?.role === 'user') {
      emit({ content: 'Reading probe.png' })
      emit({
        tool_calls: [
          {
            index: 0,
            id: 'call-read',
            type: 'function',
            function: { name: 'read', arguments: JSON.stringify({ path }) }
          }
        ]
      })
      emit({}, 'tool_calls')
    } else {
      emit({ content: image ? 'IMAGE_OK' : text.includes('CONTROL_PROBE') ? 'CONTROL_OK' : 'REMOVED_OK' })
      emit({}, 'stop')
    }
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing provider address')
  return { server, requests, baseUrl: 'http://127.0.0.1:' + address.port + '/v1' }
}

async function configure(page: Page, providerId: string, baseUrl: string) {
  await page.evaluate(async (version) => {
    await window.api.preference.set('app.privacy.policy_version', version)
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
    await window.api.preference.set('app.language', 'en-US')
    // Only the scenario's turns may reach the scripted provider.
    await window.api.preference.set('chat.input.send_message_shortcut', ['Enter'])
    await window.api.preference.set('topic.naming.enabled', false)
    await window.api.preference.set('agent.input.suggestions.enabled', false)
  }, LATEST_PRIVACY_POLICY_VERSION)
  const statuses = await page.evaluate(
    async ({ providerId, baseUrl, textModel, visionModel }) => {
      const created = await window.api.dataApi.request({
        id: `${providerId}-create`,
        method: 'POST',
        path: '/providers',
        body: {
          providerId,
          name: providerId,
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: { 'openai-chat-completions': { baseUrl } },
          apiKeys: [{ id: 'mock-key', key: 'mock-key', isEnabled: true }]
        }
      })
      const enabled = await window.api.dataApi.request({
        id: `${providerId}-enable`,
        method: 'PATCH',
        path: `/providers/${providerId}`,
        body: { isEnabled: true }
      })
      const models = await window.api.dataApi.request({
        id: `${providerId}-model`,
        method: 'POST',
        path: '/models',
        body: [textModel, visionModel].map((modelId) => ({
          providerId,
          modelId,
          name: modelId,
          capabilities: modelId === visionModel ? ['image-recognition'] : [],
          endpointTypes: ['openai-chat-completions']
        }))
      })
      return [created.status, enabled.status, models.status]
    },
    { providerId, baseUrl, textModel, visionModel }
  )
  expect(statuses).toEqual([201, 200, 201])
}

async function startSession(page: Page, providerId: string, modelId: string) {
  const suffix = randomUUID().slice(0, 8)
  const agentName = 'Image agent ' + suffix
  const sessionName = 'Image session ' + suffix
  const created = await page.evaluate(
    ({ name, model }) =>
      window.api.ipcApi.request('ai.agent.create', {
        type: 'pi-durable',
        name,
        model,
        instructions: 'Answer briefly.'
      }),
    { name: agentName, model: createUniqueModelId(providerId, modelId) }
  )
  expect(created).toMatchObject({ ok: true })
  const agent = AgentEntitySchema.parse((created as { data: unknown }).data)
  const response = await page.evaluate(
    ({ agentId, name }) =>
      window.api.dataApi.request({
        id: name,
        method: 'POST',
        path: '/agent-sessions',
        body: { agentId, name, workspace: { type: 'system' } }
      }),
    { agentId: agent.id, name: sessionName }
  )
  expect(response.status).toBe(201)
  const sessionId = AgentSessionEntitySchema.parse(response.data).id
  await page.reload()
  await selectSidebarApp(page, 'Chat')
  await selectSidebarApp(page, 'Work')
  const view = uiLocator(page, 'agent.view').filter({ visible: true }).first()
  const header = view.getByText(agentName, { exact: true }).first()
  await header.click()
  const conversation = view.getByText(sessionName, { exact: true }).first()
  if (!(await conversation.isVisible())) {
    await header.hover()
    await view
      .getByRole('button', { name: agentName, exact: true })
      .first()
      .locator('..')
      .getByRole('button', { name: 'Expand', exact: true })
      .click()
  }
  await conversation.click()
  const composer = uiLocator(view, 'chat.composer').filter({ visible: true }).first()
  const editor = composer.locator('[data-ui~="part:composer-input"] [contenteditable="true"]').first()
  await expect(editor).toBeEditable()
  const send = uiLocator(composer, 'chat.composer.action.send')
  const messages = uiLocator(view, 'chat.message')
  return {
    sessionId,
    composer,
    editor,
    send,
    messages,
    async success(answer: string) {
      await expect(messages.filter({ hasText: answer })).toBeVisible()
      await expect
        .poll(async () => (await rows(page, sessionId)).at(-1))
        .toMatchObject({ role: 'assistant', status: 'success', text: expect.stringContaining(answer) })
    }
  }
}

async function rows(page: Page, sessionId: string) {
  const result = await page.evaluate(
    (id) => window.api.dataApi.request({ id: `rows-${id}`, method: 'GET', path: `/agent-sessions/${id}/messages` }),
    sessionId
  )
  expect(result.status).toBe(200)
  // The endpoint pages newest first.
  return (result.data as { items: unknown[] }).items.toReversed().map((item) => {
    const row = AgentSessionMessageEntitySchema.parse(item)
    return {
      role: row.role,
      status: row.status,
      text: JSON.stringify(row.data.parts ?? []),
      parts: row.data.parts ?? []
    }
  })
}

test('Work blocks unsupported image drafts and explains upstream image rejection', async ({
  mainWindow: page,
  electronApp
}, testInfo) => {
  test.setTimeout(180_000)
  const providerId = 'mock-silicon-' + randomUUID().slice(0, 8)
  const png = testInfo.outputPath('probe.png')
  await writeFile(
    png,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    )
  )
  await testInfo.attach('probe', { path: png, contentType: 'image/png' })
  await electronApp.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] })
  }, png)
  const capture = async (name: string) => {
    const path = testInfo.outputPath(name + '.png')
    await page.screenshot({ path })
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const allow = page.getByRole('button', { name: 'Allow', exact: true })
  await page.addLocatorHandler(allow, async () => {
    await allow.click()
  })
  const upload = async ({ composer, editor }: Awaited<ReturnType<typeof startSession>>, prompt: string) => {
    await editor.fill(prompt)
    const launcher = composer.getByRole('button', { name: 'Upload attachment', exact: true })
    if (await launcher.isVisible()) await launcher.click()
    else {
      await composer.getByRole('button', { name: 'Input Quick Panel', exact: true }).click()
      await page.getByRole('button', { name: /^Upload attachment\b/ }).click()
    }
    const file = editor.getByText('probe.png', { exact: true })
    await expect(file).toBeVisible()
    const panel = page.getByTestId('quick-panel').filter({ visible: true })
    if (await panel.isVisible()) {
      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden()
      await expect(file).toBeVisible()
      await expect(editor).toContainText(prompt)
    }
  }
  const { server, requests, baseUrl } = await startProvider()
  try {
    await configure(page, providerId, baseUrl)
    await page.evaluate((theme) => window.api.preference.set('ui.theme_mode', theme), ThemeMode.light)
    const chat = await startSession(page, providerId, textModel)
    const notice = uiLocator(page, 'agent.composer.non-vision-image-notice')
    const chip = chat.editor.locator('[data-file-token-variant]')
    await test.step('Block Enter before submission and remove the image without losing text', async () => {
      await upload(chat, 'REMOVE_PROBE')
      await expect(notice).toBeVisible()
      await expect(notice).toContainText(en['agent.input.non_vision_image.blocked'])
      await expect(chat.send).toHaveAttribute('aria-disabled', 'true')
      await expect(chip).toHaveCount(1)
      await expect(page.locator('body')).toHaveClass(/\blight\b/)
      await capture('blocked-light')
      await chat.editor.press('Enter')
      await expect(chat.editor).toContainText('REMOVE_PROBE')
      await expect(chip).toHaveCount(1)
      await expect(chat.messages).toHaveCount(0)
      expect(await rows(page, chat.sessionId)).toEqual([])
      expect(requests).toHaveLength(0)
      await notice.getByRole('button', { name: 'Remove image' }).click()
      await expect(notice).toBeHidden()
      await expect(chip).toHaveCount(0)
      await expect(chat.editor).toHaveText('REMOVE_PROBE')
      await chat.send.click()
      await chat.success('REMOVED_OK')
      expect(requests).toEqual([{ model: textModel, image: false, status: 200 }])
    })
    await test.step('Switch the existing session to vision and read the retained PNG', async () => {
      await upload(chat, 'VISION_PROBE')
      await expect(notice).toBeVisible()
      await page.evaluate((theme) => window.api.preference.set('ui.theme_mode', theme), ThemeMode.dark)
      const win = await electronApp.browserWindow(page)
      const size = await win.evaluate((w) => w.getSize())
      await win.evaluate((w) => w.setSize(900, 760))
      await expect(page.locator('body')).toHaveClass(/\bdark\b/)
      const notifications = page.getByRole('region', { name: 'notifications' })
      await expect(notifications).toBeHidden({ timeout: 15_000 })
      await capture('blocked-dark-narrow')
      await win.evaluate((w, [width, height]) => w.setSize(width, height), size)
      await notice.getByRole('button', { name: 'Switch model' }).click()
      await page.getByRole('option').filter({ hasText: visionModel }).click()
      const confirm = page
        .locator('[role="alertdialog"], [role="dialog"]')
        .getByRole('button', { name: 'Switch model', exact: true })
      await expect.poll(async () => (await confirm.isVisible()) || !(await notice.isVisible())).toBe(true)
      if (await confirm.isVisible()) await confirm.click()
      await expect(notice).toBeHidden()
      await expect(chip).toHaveCount(1)
      await chat.send.click()
      await chat.success('IMAGE_OK')
      expect(requests.slice(1)).toMatchObject([
        { model: visionModel, path: expect.any(String), image: false, status: 200 },
        { model: visionModel, image: true, status: 200 }
      ])
      await expect(notifications).toBeHidden({ timeout: 15_000 })
      await capture('vision-success')
    })
    await test.step('Reject a fresh tool image with HTTP 400 and open the actual provider settings', async () => {
      const rejected = await startSession(page, providerId, visionModel)
      await upload(rejected, 'REJECT_PROBE')
      await rejected.send.click()
      await expect(page.getByText(diagnosis, { exact: false }).filter({ visible: true }).first()).toBeVisible({
        timeout: 30000
      })
      await capture('image-rejection-immediate')
      expect(requests.slice(3)).toMatchObject([
        { model: visionModel, path: expect.any(String), image: false, status: 200 },
        { model: visionModel, image: true, status: 400 }
      ])
      const reply = rejected.messages.last()
      const toggle = reply.getByTestId('completed-process-trigger').last()
      const heading = reply.getByText(diagnosis, { exact: false })
      await expect(toggle.or(heading).filter({ visible: true }).first()).toBeVisible()
      if (!(await heading.isVisible())) await toggle.click()
      await expect(heading).toBeVisible()
      const explanation = reply.getByText(reason, { exact: true })
      const settings = reply.getByRole('button', { name: 'Go to Settings' })
      await expect(explanation).toBeVisible()
      await expect(reply).not.toContainText('"code":20041')
      await expect(reply).not.toContainText(en['error.http.400'])
      await expect
        .poll(async () => (await rows(page, rejected.sessionId)).at(-1))
        .toMatchObject({
          role: 'assistant',
          status: 'error',
          parts: expect.arrayContaining([
            expect.objectContaining({
              type: 'data-error',
              data: expect.objectContaining({ message: expect.stringContaining(reason) })
            })
          ])
        })
      await reply.getByTestId('tool-history-content').evaluateAll(async (sections) => {
        await Promise.all(sections.flatMap((section) => section.getAnimations().map((animation) => animation.finished)))
      })
      await expect(heading).toBeInViewport({ ratio: 1 })
      await expect(explanation).toBeInViewport({ ratio: 1 })
      await expect(settings).toBeVisible()
      await expect(settings).toBeInViewport({ ratio: 1 })
      await capture('image-rejection-expanded')
      // The main window routes tabs in memory, so observe the route and verify the destination.
      const [route] = await Promise.all([
        page.evaluate(
          () =>
            new Promise<string>((resolve) => {
              window.addEventListener(
                'cherry:open-main-route',
                (event) => resolve((event as CustomEvent<{ path: string }>).detail.path),
                { once: true }
              )
            })
        ),
        settings.click()
      ])
      expect(route).toBe('/settings/provider?id=' + providerId)
      await expect(page.getByRole('heading', { name: providerId, exact: true })).toBeVisible()
    })
    await test.step('Send plain text in a new session on the same provider and model', async () => {
      const control = await startSession(page, providerId, visionModel)
      await control.editor.fill('CONTROL_PROBE')
      await control.send.click()
      await control.success('CONTROL_OK')
      expect(requests.slice(5)).toEqual([{ model: visionModel, image: false, status: 200 }])
      await capture('text-control')
    })
  } finally {
    server.close()
    server.closeAllConnections()
  }
})
