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

const CONTENT_DIAGNOSIS = en['error.diagnosis.content']
const BAD_REQUEST_DIAGNOSIS = en['error.diagnosis.bad_request']
const HTTP_400_ADVICE = en['error.http.400']
const GO_TO_SETTINGS = en['error.diagnosis.go_to_settings']
// Catch either instruction if the generic advice is split or rephrased.
const HTTP_400_INSTRUCTIONS = /\b(?:parameters?|reset(?:ting)?)\b/i
/** DashScope's recorded input-moderation sentence and structured code. */
const MODERATION_SENTENCE = 'Input text data may contain inappropriate content.'
const MODERATION_CODE = 'data_inspection_failed'
/** The parameter rejection from #28267, whose frame also carries a moderated previous attempt. */
const TIMEOUT_REJECTION = { code: 'invalid_parameter', message: 'Invalid parameter: timeout' }
// A plain JSON 400 whose own message says "timeout" is classified as a network failure in this build whatever else
// the body holds, so the plain JSON step names another parameter to keep the request diagnosis under test.
const TEMPERATURE_REJECTION = { code: 'invalid_parameter', message: 'Invalid parameter: temperature' }
const MODERATION_REJECTION = { code: MODERATION_CODE, type: MODERATION_CODE, message: MODERATION_SENTENCE }

/** The SSE frame a gateway forwards from the SDK error body, `data: ` prefix and trailing DONE included. */
const dataFrame = (payload: Record<string, unknown>) => `data: ${JSON.stringify(payload)}\r\n\r\ndata: [DONE]`
/** The gateway envelope: the framed body inside `message` / `error.message` under a generic `bad_request` code. */
const gatewayEnvelope = (frame: string) =>
  JSON.stringify({ message: frame, error: { message: frame, type: 'invalid_request_error', code: 'bad_request' } })

interface Rejection {
  /** Travels in the user prompt; the gateway routes every chat request by it. */
  marker: string
  /** `Content-Type` of the HTTP 400 answer; a frame is served as an event stream like a gateway would. */
  contentType: 'text/event-stream' | 'application/json'
  /** HTTP 400 body the loopback gateway answers. */
  body: string
  /** Category the main process saves with the failed message. */
  category: 'content' | 'bad_request'
  /** The provider's own text when the SDK keeps one; a frame body leaves only the status text, which is not asserted. */
  message?: string
}

const STEPS: readonly Rejection[] = [
  {
    marker: 'MP231_FRAME_PREVIOUS_ATTEMPT_CODE',
    contentType: 'text/event-stream',
    body: dataFrame({ error: TIMEOUT_REJECTION, previousAttempt: { code: MODERATION_CODE } }),
    category: 'bad_request'
  },
  {
    marker: 'MP231_FRAME_PREVIOUS_ATTEMPT_SENTENCE',
    contentType: 'text/event-stream',
    body: dataFrame({ error: TIMEOUT_REJECTION, previousAttempt: { message: MODERATION_SENTENCE } }),
    category: 'bad_request'
  },
  {
    marker: 'MP231_GATEWAY_ENVELOPE_PREVIOUS_ATTEMPT',
    contentType: 'application/json',
    body: gatewayEnvelope(
      dataFrame({ error: TIMEOUT_REJECTION, previousAttempt: { code: MODERATION_CODE, message: MODERATION_SENTENCE } })
    ),
    category: 'bad_request'
  },
  {
    marker: 'MP231_JSON_PREVIOUS_ATTEMPT',
    contentType: 'application/json',
    body: JSON.stringify({
      error: TEMPERATURE_REJECTION,
      previousAttempt: { code: MODERATION_CODE, message: MODERATION_SENTENCE }
    }),
    category: 'bad_request',
    message: TEMPERATURE_REJECTION.message
  },
  {
    // Control: the current error is the moderation rejection, so the frame still earns the content diagnosis.
    marker: 'MP231_FRAME_CURRENT_MODERATION',
    contentType: 'text/event-stream',
    body: dataFrame({ error: MODERATION_REJECTION, previousAttempt: TEMPERATURE_REJECTION }),
    category: 'content',
    message: MODERATION_SENTENCE
  }
]

/** The card shows the rejection's diagnosis with the provider text; only request failures offer recovery. */
async function expectDiagnosis(card: Locator, rejection: Rejection): Promise<void> {
  const diagnosis = rejection.category === 'content' ? CONTENT_DIAGNOSIS : BAD_REQUEST_DIAGNOSIS
  await expect(card).toContainText(diagnosis, { timeout: 60_000 })
  if (rejection.message) await expect(card).toContainText(rejection.message)
  // Match the full localized name so only the settings recovery button is selected.
  const settingsRecovery = card.getByRole('button', { name: GO_TO_SETTINGS, exact: true })
  if (rejection.category === 'content') {
    await expect(card).not.toContainText(BAD_REQUEST_DIAGNOSIS)
    await expect(card).not.toContainText(HTTP_400_ADVICE)
    await expect(card).not.toContainText(HTTP_400_INSTRUCTIONS)
    await expect(settingsRecovery).toHaveCount(0)
    return
  }
  await expect(card).not.toContainText(CONTENT_DIAGNOSIS)
  await expect(card).toContainText(HTTP_400_ADVICE)
  await expect(settingsRecovery).toBeVisible()
}

const CHAT_ROUTE = '/v1/chat/completions'
/** `GET /v1/models` with an optional trailing slash or query string. */
const MODELS_ROUTE = /^\/v1\/models\/?(?:[?#].*)?$/

interface ChatRequestBody {
  model?: string
  stream?: boolean
  messages?: { role?: string; content?: unknown }[]
}

/** Parsed chat request body; `problem` describes an empty or unparsable body instead of throwing. */
function readChatBody(raw: string): { body: ChatRequestBody; problem?: string } {
  if (!raw.trim()) return { body: {}, problem: 'empty body' }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      return { body: {}, problem: 'non-object body' }
    return { body: parsed as ChatRequestBody }
  } catch {
    return { body: {}, problem: 'non-JSON body' }
  }
}

/**
 * MP-231: an HTTP 400 whose current error is an ordinary parameter validation rejection shows the bad-request
 * diagnosis with the HTTP 400 advice and settings recovery even when the body (a `data: ` SSE frame, a gateway
 * envelope nesting that frame, or plain JSON) also carries a previous attempt's moderation code or sentence, and a
 * frame whose current error is the DashScope moderation rejection still shows the content-filter diagnosis
 * without them (PR #28375).
 */
export async function previousAttemptModerationError(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
  const providerId = `regression-mp231-${Date.now()}`
  const modelId = 'mp231-previous-attempt'
  const providerName = app.resourceName('Previous attempt provider')
  const assistantName = app.resourceName('Previous attempt assistant')
  const topicName = app.resourceName('Previous attempt rejection')
  const namingEnabled = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
  let assistantId: string | undefined
  const serverErrors: Error[] = []
  const served: string[] = []
  const unexpected: string[] = []
  // Every gateway request with its classification; attached as evidence so non-chat traffic stays inspectable.
  const requests: Record<string, unknown>[] = []
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback gateway answers each chat request with a scripted HTTP 400 body (a data:-prefixed SSE frame, a ' +
      'gateway envelope nesting that frame, and plain JSON) whose current error is a parameter validation ' +
      'rejection or the DashScope moderation rejection and whose previousAttempt field carries the other kind; ' +
      'real Electron UI, transport, IPC and persisted message data.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'A plain JSON 400 whose own validation message contains the word timeout is classified as a network failure ' +
      'in this build regardless of any previous attempt; that classifier behavior is outside this case, so the ' +
      'plain JSON step names the temperature parameter. zh-CN wording is not checked because the scenario ' +
      'language is pinned to en-US.'
  })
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
            JSON.stringify({ object: 'list', data: [{ id: modelId, object: 'model', created: 0, owned_by: 'mp231' }] })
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
      const raw = Buffer.concat(chunks).toString()
      record.bodyBytes = Buffer.byteLength(raw)
      const { body, problem } = readChatBody(raw)
      if (problem) {
        // Answer like a real gateway instead of throwing inside the fixture; a step request always carries its marker.
        record.kind = problem
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: `MP231 ${problem}`, type: 'invalid_request_error', code: null } }))
        return
      }
      // Route by the latest user turn only: earlier markers stay in the conversation history of later requests.
      const lastUserTurn = body.messages?.findLast((message) => message?.role === 'user')
      const step = STEPS.find(({ marker }) => JSON.stringify(lastUserTurn?.content ?? '').includes(marker))
      if (method !== 'POST' || url !== CHAT_ROUTE || !step) {
        record.kind = 'unexpected'
        unexpected.push(`${method} ${url} (${step?.marker ?? 'no step marker'})`)
        failResponse(res, 'MP231 unexpected request')
        return
      }
      record.kind = step.marker
      expect(body).toMatchObject({ model: modelId, stream: true })
      served.push(step.marker)
      res.writeHead(400, 'Bad Request', { 'Content-Type': step.contentType })
      res.end(step.body)
    })().catch((error) => {
      serverErrors.push(error)
      failResponse(res, 'MP231 fixture transport failed')
    })
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const address = gateway.address()
  if (!address || typeof address === 'string') throw new Error('MP231 gateway did not bind')

  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const readSavedError = async (messageId: string): Promise<ErrorPartData | null> => {
    const response = await page.evaluate(
      (id) => window.api.dataApi.request({ id: 'mp231-read-message', method: 'GET', path: `/messages/${id}` }),
      messageId
    )
    const message = MessageSchema.parse(response.data)
    return message.status === 'error'
      ? (message.data.parts?.find((part) => part.type === 'data-error')?.data ?? null)
      : null
  }
  const composer = page.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
  // Mirrors submitChatMarker, but waits for the provider error card and its persisted data-error part.
  const sendForError = async (step: Rejection) => {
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
    await expectDiagnosis(reply, step)
    const messageId = await reply.getAttribute('data-message-id')
    if (!messageId) throw new Error('Assistant response has no message ID')
    // The advice is keyed on the saved category: proving the rejection arrived as HTTP 400 with that category rules
    // out a card that shows the same wording for another reason.
    const observation: { saved: ErrorPartData | null } = { saved: null }
    await expect
      .poll(
        async () => {
          observation.saved = await readSavedError(messageId)
          return observation.saved !== null
        },
        { timeout: 30_000 }
      )
      .toBe(true)
    if (!observation.saved) throw new Error(`Message ${messageId} saved no data-error part`)
    return { reply, saved: observation.saved }
  }
  const expectFixtureHealthy = () => {
    expect(serverErrors).toEqual([])
    expect(unexpected).toEqual([])
  }

  try {
    // Topic auto-naming would issue a second request; keep the case to the scripted chat turns.
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    const provider = await page.evaluate(
      ({ providerId, providerName, baseUrl }) =>
        window.api.dataApi.request({
          id: 'mp231-provider',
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
          id: 'mp231-enable',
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
          id: 'mp231-model',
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
          id: 'mp231-assistant',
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
        window.api.dataApi.request({ id: 'mp231-topic', method: 'POST', path: '/topics', body: { name, assistantId } }),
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
      const { reply, saved } = await sendForError(step)
      expectFixtureHealthy()
      expect(served.at(-1)).toBe(step.marker)
      expect(saved).toMatchObject({
        name: 'AI_APICallError',
        statusCode: 400,
        providerErrorCategory: step.category,
        ...(step.message ? { message: step.message } : {})
      })
      const name = `MP-231 ${step.marker}`
      await attachScreenshot(`${name} error card`)
      await testInfo.attach(`${name} evidence`, {
        body: JSON.stringify(
          {
            transport: 'HTTP 400',
            contentType: step.contentType,
            body: step.body,
            savedError: saved,
            errorCard: await reply.innerText()
          },
          null,
          2
        ),
        contentType: 'application/json'
      })
      await expect(composer).toBeEditable()
    }
    // Every scripted turn reached the gateway in order, and nothing else did.
    expect(served).toEqual(STEPS.map(({ marker }) => marker))
    expectFixtureHealthy()
  } finally {
    gateway.closeAllConnections()
    await new Promise<void>((resolve) => gateway.close(() => resolve()))
    await testInfo.attach('MP-231 gateway requests', {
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
          id: 'mp231-delete-provider',
          method: 'DELETE',
          path: `/providers/${providerId}`
        })
      },
      { assistantId, providerId, namingEnabled }
    )
  }
}
