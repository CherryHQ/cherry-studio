import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { setTimeout } from 'node:timers/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { MessageSchema } from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { ErrorPartData } from '@shared/data/types/uiParts'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import type { RegressionApp } from '../RegressionApp'
import { prepareScenario } from '../setup'

/** Generic fallback that must not replace the explanation. */
const GENERIC_ERROR = /something went wrong/i
/** U+9519 is outside Latin-1, so the SDK rejects the Authorization header before it calls fetch. */
const INVALID_HEADER_KEY = '错-key'
const PROMPT = 'Reply briefly. MP220_INVALID_HEADER'

/**
 * MP-220: a provider API key holding a character outside U+0000–U+00FF makes the chat show a readable explanation
 * that names the header range and points at the API key and custom request headers, instead of a generic error or
 * only the raw ByteString conversion exception (issue #27944, PR #28417).
 *
 * The SDK builds the request `Headers` before it calls fetch, so the failure is local: the loopback mock provider
 * must not receive any request.
 */
export async function providerRequestHeaderError(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const providerId = `regression-mp220-${Date.now()}`
  const providerName = app.resourceName('Invalid header provider')
  const assistantName = app.resourceName('Invalid header assistant')
  const topicName = app.resourceName('Invalid header chat')
  const namingEnabled = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
  const receivedRequests: string[] = []
  const server = createServer((request, response) => {
    receivedRequests.push(`${request.method} ${request.url}`)
    response.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Loopback provider did not bind a TCP port')
  const baseUrl = `http://127.0.0.1:${address.port}/v1`
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Loopback mock chat server backs the provider but receives no request: the SDK rejects the API key header ' +
        'locally. Real Electron UI, IPC, persisted message data and i18n rendering.'
    },
    {
      type: 'uncovered',
      description:
        'The custom request header variant (a non-Latin-1 value in provider extra headers with a valid API key) is ' +
        'not driven in Electron here; the provider boundary maps both to the same i18n key and that variant is ' +
        'covered by providerErrorBoundary.test.ts.'
    }
  )
  let assistantId: string | undefined
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  try {
    // Topic auto-naming would issue a second request with the same key; keep the case to the single chat turn.
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    const provider = await page.evaluate(
      ({ providerId, providerName, baseUrl, key }) =>
        window.api.dataApi.request({
          id: 'mp220-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: providerName,
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mp220-key', key, isEnabled: true }]
          }
        }),
      { providerId, providerName, baseUrl, key: INVALID_HEADER_KEY }
    )
    expect(provider.status).toBe(201)
    const enabled = await page.evaluate(
      (providerId) =>
        window.api.dataApi.request({
          id: 'mp220-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        }),
      providerId
    )
    expect(enabled.status).toBe(200)
    const modelId = 'mock-chat'
    const models = await page.evaluate(
      ({ providerId, modelId }) =>
        window.api.dataApi.request({
          id: 'mp220-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        }),
      { providerId, modelId }
    )
    expect(models.status).toBe(201)
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp220-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name, modelId }
        }),
      { name: assistantName, modelId: createUniqueModelId(providerId, modelId) }
    )
    expect(assistant.status).toBe(201)
    assistantId = AssistantSchema.parse(assistant.data).id
    const topic = await page.evaluate(
      ({ name, assistantId }) =>
        window.api.dataApi.request({ id: 'mp220-topic', method: 'POST', path: '/topics', body: { name, assistantId } }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    const topicId = TopicSchema.parse(topic.data).id

    await page.reload()
    await prepareScenario(page)
    const opened = (await page.evaluate(
      ({ conversationId, title }) =>
        window.api.ipcApi.request('navigation.focus_or_open_conversation', {
          target: { conversationType: 'assistant', conversationId },
          title
        }),
      { conversationId: topicId, title: assistantName }
    )) as IpcResult<void>
    expect(opened.ok).toBe(true)
    await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(modelId)
    const composer = page.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
    await expect(composer).toBeEditable()

    const messages = page.locator('[data-ui~="chat.message"][data-message-id]:visible')
    const previousIds = await messages.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute('data-message-id'))
    )
    await composer.fill(PROMPT)
    await page.getByRole('button', { name: 'Send', exact: true }).click({ noWaitAfter: true })
    const excludePrevious = previousIds.map((id) => `:not([data-message-id="${id}"])`).join('')
    const reply = page
      .locator(`[data-ui~="chat.message"][data-message-id]${excludePrevious}:visible`)
      .filter({ has: page.locator('.message-assistant') })
      .last()
    await expect(reply).toContainText(/outside (?:the range )?U\+0000\s*[-–—]\s*U\+00FF/i, { timeout: 60_000 })
    await expect(reply).toContainText(/API key/i)
    await expect(reply).toContainText(/custom request headers/i)
    await expect(reply).not.toContainText(GENERIC_ERROR)
    const messageId = await reply.getAttribute('data-message-id')
    if (!messageId) throw new Error('Assistant response has no message ID')

    const readSavedError = async (): Promise<ErrorPartData | null> => {
      const response = await page.evaluate(
        (id) => window.api.dataApi.request({ id: 'mp220-read-message', method: 'GET', path: `/messages/${id}` }),
        messageId
      )
      const message = MessageSchema.parse(response.data)
      return message.status === 'error'
        ? (message.data.parts?.find((part) => part.type === 'data-error')?.data ?? null)
        : null
    }
    await expect
      .poll(readSavedError, { timeout: 30_000 })
      .toMatchObject({ name: 'ProviderRequestHeadersError', i18nKey: 'provider_request_headers_invalid' })
    const saved = await readSavedError()
    // The raw transport exception stays available as detail; it is just no longer the only text shown.
    expect(saved?.message).toMatch(/^Cannot convert argument to a ByteString because the character at index \d+/)
    // The header is rejected while the SDK builds it, so nothing reaches the loopback provider.
    await setTimeout(1_000)
    expect(receivedRequests, 'No HTTP request should reach the loopback provider').toEqual([])
    await expect(composer).toBeEditable()
    await attachScreenshot('MP-220 readable request header error')
    await testInfo.attach('MP-220 saved error and rendered reply', {
      body: JSON.stringify({ saved, reply: await reply.innerText() }, null, 2),
      contentType: 'application/json'
    })
  } finally {
    try {
      await page.evaluate(
        async ({ assistantId, providerId, namingEnabled }) => {
          await window.api.preference.set('topic.naming.enabled', namingEnabled)
          if (assistantId) {
            const permanentlyDeletedAssistant = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
              assistantId,
              deleteTopics: true
            })) as IpcResult<{ deleted: boolean }>
            if (!permanentlyDeletedAssistant.ok || !permanentlyDeletedAssistant.data.deleted)
              throw new Error('cleanup left the case assistant in the trash')
          }
          await window.api.dataApi.request({
            id: 'mp220-delete-provider',
            method: 'DELETE',
            path: `/providers/${providerId}`
          })
        },
        { assistantId, providerId, namingEnabled }
      )
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
        server.closeAllConnections()
      })
    }
  }
}
