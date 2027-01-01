import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { MessageSchema } from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { ErrorPartData } from '@shared/data/types/uiParts'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { failResponse } from '../fixtures/responseError'
import type { RegressionApp } from '../RegressionApp'
import { prepareScenario } from '../setup'

/** en-us wording; prepareScenario pins the app language. */
const HTTP_400_ADVICE = en['error.http.400']
const BAD_REQUEST_HEADING = en['error.diagnosis.bad_request']
const GO_TO_SETTINGS = en['error.diagnosis.go_to_settings']
/** Either instruction of `error.http.400` on its own, should the catalog sentence ever be split. */
const HTTP_400_INSTRUCTIONS = [/check if the request parameters are correct/i, /reset them to the default settings/i]

interface RejectionStep {
  /** Travels in the user prompt; the gateway routes every chat request by it. */
  marker: string
  /** `error.type` of the provider body. */
  type: string
  /** `error.message` of the provider body. */
  message: string
  /** Category the application derives from the HTTP 400 body. */
  category: 'quota' | 'bad_request'
  /** en-us heading of that category. */
  heading: string
  /** Whether the card carries the generic `error.http.400` troubleshooting advice. */
  httpAdvice: boolean
}

const STEPS: readonly RejectionStep[] = [
  {
    marker: 'MP225_QUOTA_400',
    type: 'insufficient_quota',
    message: 'Provider billing quota exhausted.',
    category: 'quota',
    heading: en['error.diagnosis.quota'],
    httpAdvice: false
  },
  {
    marker: 'MP225_BAD_REQUEST_400',
    type: 'invalid_request_error',
    message: 'Unsupported request parameter: MP225_BAD_REQUEST_DETAIL',
    category: 'bad_request',
    heading: BAD_REQUEST_HEADING,
    httpAdvice: true
  }
]
const CHAT_ROUTE = '/v1/chat/completions'
/** `GET /v1/models` with an optional trailing slash or query string. */
const MODELS_ROUTE = /^\/v1\/models\/?(?:[?#].*)?$/

interface ChatRequestBody {
  model?: string
  stream?: boolean
  messages?: { role?: string; content?: unknown }[]
}

/**
 * MP-225: a provider that rejects a chat request with HTTP 400 and a quota body
 * (`{"error":{"type":"insufficient_quota","code":400,...}}`) produces an error card that shows only the quota
 * diagnosis and its recovery action, without the generic HTTP 400 request troubleshooting
 * (`error.http.400`). A plain bad request with the same status keeps that advice (issue #27772, PR #27777).
 */
export async function quotaErrorWithoutHttp400Advice(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
  const providerId = `regression-mp225-${Date.now()}`
  const modelId = 'mp225-quota-400'
  const providerName = app.resourceName('Quota 400 provider')
  const assistantName = app.resourceName('Quota 400 assistant')
  const topicName = app.resourceName('Quota 400 chat')
  const namingEnabled = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
  let assistantId: string | undefined
  const serverErrors: Error[] = []
  const served: string[] = []
  const unexpected: string[] = []
  // Every gateway request with its classification; attached as evidence so non-chat traffic stays inspectable.
  const requests: Record<string, unknown>[] = []
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Loopback gateway rejects every chat request with HTTP 400 and a scripted provider body ' +
        '(insufficient_quota, then invalid_request_error); real Electron UI, transport, IPC and persisted message data.'
    },
    {
      type: 'uncovered',
      description:
        'The same quota body delivered as an SSE error frame after HTTP 200, and the pre-existing 429 quota ' +
        'exclusion, are not driven in Electron here; ErrorBlock.test.tsx covers the same guard for the serialized ' +
        'stream stage and for 429.'
    }
  )
  const gateway = createServer((req, res) => {
    void (async () => {
      const { method, url = '/' } = req
      const record: Record<string, unknown> = { method, url }
      requests.push(record)
      // Model-list and base-URL probes carry no body: route them before reading it so they never fail the case.
      if (method === 'GET' || method === 'HEAD') {
        record.kind = MODELS_ROUTE.test(url) ? 'model list' : 'probe'
        if (record.kind === 'model list') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({ object: 'list', data: [{ id: modelId, object: 'model', created: 0, owned_by: 'mp225' }] })
          )
        } else {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              error: { message: `Unknown request URL: ${url}`, type: 'invalid_request_error', code: null }
            })
          )
        }
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ChatRequestBody
      // Route by the latest user turn only: earlier markers stay in the conversation history of later requests.
      const lastUserTurn = body.messages?.findLast((message) => message.role === 'user')
      const step = STEPS.find(({ marker }) => JSON.stringify(lastUserTurn?.content ?? '').includes(marker))
      if (method !== 'POST' || url !== CHAT_ROUTE || !step) {
        record.kind = 'unexpected'
        unexpected.push(`${method} ${url} (${step?.marker ?? 'no step marker'})`)
        failResponse(res, 'MP225 unexpected request')
        return
      }
      record.kind = step.marker
      expect(body).toMatchObject({ model: modelId, stream: true })
      served.push(step.marker)
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { type: step.type, code: 400, message: step.message } }))
    })().catch((error) => {
      serverErrors.push(error)
      failResponse(res, 'MP225 fixture transport failed')
    })
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const address = gateway.address()
  if (!address || typeof address === 'string') throw new Error('MP225 gateway did not bind')

  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const readSavedError = async (messageId: string): Promise<ErrorPartData | null> => {
    const response = await page.evaluate(
      (id) => window.api.dataApi.request({ id: 'mp225-read-message', method: 'GET', path: `/messages/${id}` }),
      messageId
    )
    const message = MessageSchema.parse(response.data)
    return message.status === 'error'
      ? (message.data.parts?.find((part) => part.type === 'data-error')?.data ?? null)
      : null
  }
  const composer = page.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
  // Mirrors submitChatMarker, but waits for the provider error card instead of a successful reply.
  const sendForError = async (step: RejectionStep): Promise<Locator> => {
    const messages = page.locator('[data-ui~="chat.message"][data-message-id]:visible')
    const previousIds = await messages.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute('data-message-id'))
    )
    await composer.fill(`Reply briefly. ${step.marker}`)
    await page.getByRole('button', { name: 'Send', exact: true }).click({ noWaitAfter: true })
    const excludePrevious = previousIds.map((id) => `:not([data-message-id="${id}"])`).join('')
    const reply = page
      .locator(`[data-ui~="chat.message"][data-message-id]${excludePrevious}:visible`)
      .filter({ has: page.locator('.message-assistant') })
      .last()
    // Both card variants render the provider's own text, so it is the arrival signal for either step.
    await expect(reply).toContainText(step.message, { timeout: 60_000 })
    return reply
  }

  try {
    // Topic auto-naming would issue a second request against the same failing provider; keep the case to the two
    // scripted turns.
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    const provider = await page.evaluate(
      ({ providerId, providerName, baseUrl }) =>
        window.api.dataApi.request({
          id: 'mp225-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: providerName,
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        }),
      { providerId, providerName, baseUrl: `http://127.0.0.1:${address.port}/v1` }
    )
    expect(provider.status).toBe(201)
    const enabled = await page.evaluate(
      (providerId) =>
        window.api.dataApi.request({
          id: 'mp225-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        }),
      providerId
    )
    expect(enabled.status).toBe(200)
    const models = await page.evaluate(
      ({ providerId, modelId }) =>
        window.api.dataApi.request({
          id: 'mp225-model',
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
          id: 'mp225-assistant',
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
        window.api.dataApi.request({ id: 'mp225-topic', method: 'POST', path: '/topics', body: { name, assistantId } }),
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
    await expect(composer).toBeEditable()

    for (const step of STEPS) {
      const reply = await sendForError(step)
      const messageId = await reply.getAttribute('data-message-id')
      if (!messageId) throw new Error('Assistant response has no message ID')
      // The advice is keyed on the saved status: proving the rejection arrived as HTTP 400 rules out a 402 or 429
      // quota error, which would pass the wording checks for a different reason.
      await expect
        .poll(() => readSavedError(messageId), { timeout: 30_000 })
        .toMatchObject({ statusCode: 400, providerErrorCategory: step.category, message: step.message })
      const saved = await readSavedError(messageId)
      await expect(reply.getByText(step.heading, { exact: true })).toBeVisible()
      await expect(reply.getByRole('button', { name: GO_TO_SETTINGS, exact: true })).toBeVisible()
      if (step.httpAdvice) {
        await expect(reply).toContainText(HTTP_400_ADVICE)
      } else {
        await expect(reply).not.toContainText(HTTP_400_ADVICE)
        for (const instruction of HTTP_400_INSTRUCTIONS) await expect(reply).not.toContainText(instruction)
        await expect(reply).not.toContainText(BAD_REQUEST_HEADING)
      }
      await expect(composer).toBeEditable()
      const name = `MP-225 ${step.marker}`
      await attachScreenshot(`${name} error card`)
      await testInfo.attach(`${name} evidence`, {
        body: JSON.stringify({ saved, reply: await reply.innerText() }, null, 2),
        contentType: 'application/json'
      })
    }
    // Both scripted turns reached the gateway in order, and nothing else did.
    expect([...new Set(served)]).toEqual(STEPS.map(({ marker }) => marker))
    expect(unexpected).toEqual([])
    expect(serverErrors).toEqual([])
  } finally {
    gateway.closeAllConnections()
    await new Promise<void>((resolve) => gateway.close(() => resolve()))
    await testInfo.attach('MP-225 gateway requests', {
      body: JSON.stringify({ served, unexpected, requests }, null, 2),
      contentType: 'application/json'
    })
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
          id: 'mp225-delete-provider',
          method: 'DELETE',
          path: `/providers/${providerId}`
        })
      },
      { assistantId, providerId, namingEnabled }
    )
  }
}
