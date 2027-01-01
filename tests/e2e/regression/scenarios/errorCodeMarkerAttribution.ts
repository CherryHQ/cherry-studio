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

const BAD_REQUEST_DIAGNOSIS = en['error.diagnosis.bad_request']
const UNKNOWN_DIAGNOSIS = en['error.diagnosis.unknown']
const GO_TO_SETTINGS = en['error.diagnosis.go_to_settings']

interface Rejection {
  /** Travels in the user prompt; the gateway routes every chat request by it. */
  marker: string
  /** `error` object of the SSE frame; `code` stays null so the message text is the only status evidence. */
  error: { message: string; type: string }
  /** Whether the card attributes the rejection to HTTP 400. */
  http400: boolean
}

const REJECTIONS: readonly Rejection[] = [
  {
    marker: 'MP228_LEADING_ERROR_CODE',
    error: {
      message: 'Error code: 400 - At most 3 image(s) may be provided in one prompt.',
      type: 'invalid_request_error'
    },
    http400: true
  },
  {
    marker: 'MP228_MID_SENTENCE_CODE',
    error: {
      message: 'The supplied image URL returned Error code: 400 - MP228_MID_SENTENCE',
      type: 'invalid_request_error'
    },
    http400: false
  },
  {
    marker: 'MP228_DURATION_UNIT',
    error: { message: 'Error code: 400ms - MP228_DURATION_MARKER', type: 'invalid_request_error' },
    http400: false
  },
  {
    marker: 'MP228_EXIT_STATUS',
    error: { message: 'exited with code 429 - MP228_EXIT_MARKER', type: 'server_error' },
    http400: false
  },
  {
    marker: 'MP228_VENDOR_CODE',
    error: { message: 'Error code: 4000 - MP228_VENDOR_CODE_MARKER', type: 'invalid_request_error' },
    http400: false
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

/** Only a leading `Error code: 400` earns the HTTP 400 diagnosis and its recovery; other markers stay generic. */
async function expectAttribution(card: Locator, rejection: Rejection): Promise<void> {
  await expect(card).toContainText(rejection.error.message, { timeout: 60_000 })
  const settingsRecovery = card.getByRole('button', { name: GO_TO_SETTINGS, exact: true })
  const expectedDiagnosis = rejection.http400 ? BAD_REQUEST_DIAGNOSIS : UNKNOWN_DIAGNOSIS
  const rejectedDiagnosis = rejection.http400 ? UNKNOWN_DIAGNOSIS : BAD_REQUEST_DIAGNOSIS
  await expect(card.getByText(expectedDiagnosis, { exact: true })).toBeVisible()
  await expect(card.getByText(rejectedDiagnosis, { exact: true })).toHaveCount(0)
  if (rejection.http400) await expect(settingsRecovery).toBeVisible()
  else await expect(settingsRecovery).toHaveCount(0)
}

/**
 * MP-228: a provider that rejects a streamed turn with an error frame whose message text starts with
 * `Error code: 400 - …` but carries no structured status produces an error card attributed to HTTP 400:
 * the `error.diagnosis.bad_request` heading, a Go to Settings button and the provider text, without the
 * generic `error.diagnosis.unknown` heading. An embedded or non-HTTP `Error code:` number (mid-sentence,
 * `400ms`, `exited with code 429`, `4000`) keeps the generic diagnosis and no settings recovery (PR #27398).
 */
export async function errorCodeMarkerAttribution(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const providerId = `regression-mp228-${Date.now()}`
  const modelId = 'mp228-error-code-marker'
  const providerName = app.resourceName('Error code marker provider')
  const assistantName = app.resourceName('Error code marker assistant')
  const topicName = app.resourceName('Error code marker')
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
      'Loopback gateway answers each chat request with HTTP 200 and a scripted SSE error frame whose message ' +
      'text is the only HTTP status evidence; real Electron UI, transport, IPC and persisted message data.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'The generic error.http.400 request advice is not asserted: without a structured status the card has ' +
      'nothing to key that advice on, so only the diagnosis heading, recovery button and provider text are ' +
      'checked. Clicking Go to Settings is not exercised here. The structured error.code: 400 frame variant ' +
      'takes the serializeError path instead of the text recovery this case pins, and is not driven in Electron.'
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
            JSON.stringify({ object: 'list', data: [{ id: modelId, object: 'model', created: 0, owned_by: 'mp228' }] })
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
        res.end(JSON.stringify({ error: { message: `MP228 ${problem}`, type: 'invalid_request_error', code: null } }))
        return
      }
      // Route by the latest user turn only: earlier markers stay in the conversation history of later requests.
      const lastUserTurn = body.messages?.findLast((message) => message?.role === 'user')
      const step = REJECTIONS.find(({ marker }) => JSON.stringify(lastUserTurn?.content ?? '').includes(marker))
      if (method !== 'POST' || url !== CHAT_ROUTE || !step) {
        record.kind = 'unexpected'
        unexpected.push(`${method} ${url} (${step?.marker ?? 'no step marker'})`)
        failResponse(res, 'MP228 unexpected request')
        return
      }
      record.kind = step.marker
      expect(body).toMatchObject({ model: modelId, stream: true })
      served.push(step.marker)
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      res.flushHeaders()
      const frame = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`)
      frame({
        id: 'chatcmpl-mp228',
        object: 'chat.completion.chunk',
        created: 0,
        model: body.model,
        choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]
      })
      // No numeric `code`: the provider's own text is the only place an HTTP status can come from.
      frame({ error: { message: step.error.message, type: step.error.type, param: null, code: null } })
      res.end('data: [DONE]\n\n')
    })().catch((error) => {
      serverErrors.push(error)
      failResponse(res, 'MP228 fixture transport failed')
    })
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const address = gateway.address()
  if (!address || typeof address === 'string') throw new Error('MP228 gateway did not bind')

  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const readSavedMessage = async (messageId: string) => {
    const response = await page.evaluate(
      (id) => window.api.dataApi.request({ id: 'mp228-read-message', method: 'GET', path: `/messages/${id}` }),
      messageId
    )
    return MessageSchema.parse(response.data)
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
    await expectAttribution(reply, step)
    const messageId = await reply.getAttribute('data-message-id')
    if (!messageId) throw new Error('Assistant response has no message ID')
    const observation: { saved: ErrorPartData | null } = { saved: null }
    await expect
      .poll(
        async () => {
          const message = await readSavedMessage(messageId)
          observation.saved =
            message.status === 'error'
              ? (message.data.parts?.find((part) => part.type === 'data-error')?.data ?? null)
              : null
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
    // Topic auto-naming would issue a second request against the same failing provider; keep the case to the
    // scripted chat turns.
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    const provider = await page.evaluate(
      ({ providerId, providerName, baseUrl }) =>
        window.api.dataApi.request({
          id: 'mp228-provider',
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
          id: 'mp228-enable',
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
          id: 'mp228-model',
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
          id: 'mp228-assistant',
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
        window.api.dataApi.request({ id: 'mp228-topic', method: 'POST', path: '/topics', body: { name, assistantId } }),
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

    const evidence: Record<string, unknown>[] = []
    for (const step of REJECTIONS) {
      const { reply, saved } = await sendForError(step)
      expectFixtureHealthy()
      expect(served.at(-1)).toBe(step.marker)
      // The frame carried no numeric code, so the saved error has no structured status: the attribution checked
      // above can only come from the message text.
      expect(saved.message).toBe(step.error.message)
      expect(saved).not.toHaveProperty('statusCode')
      expect(saved).not.toHaveProperty('providerErrorCategory')
      const name = `MP-228 ${step.marker}`
      await attachScreenshot(`${name} error card`)
      evidence.push({
        marker: step.marker,
        expectedHttp400Attribution: step.http400,
        savedError: saved,
        errorCard: await reply.innerText()
      })
      await testInfo.attach(`${name} evidence`, {
        body: JSON.stringify(evidence.at(-1), null, 2),
        contentType: 'application/json'
      })
      await expect(composer).toBeEditable()
    }
    // Every scripted turn reached the gateway in order, and nothing else did.
    expect(served).toEqual(REJECTIONS.map(({ marker }) => marker))
  } finally {
    gateway.closeAllConnections()
    await new Promise<void>((resolve) => gateway.close(() => resolve()))
    await testInfo.attach('MP-228 gateway requests', {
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
          id: 'mp228-delete-provider',
          method: 'DELETE',
          path: `/providers/${providerId}`
        })
      },
      { assistantId, providerId, namingEnabled }
    )
  }
}
