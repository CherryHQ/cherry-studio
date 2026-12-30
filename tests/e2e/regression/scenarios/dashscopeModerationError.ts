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
import { failResponse } from '../fixtures/responseError'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'
import { prepareScenario } from '../setup'

/** en-US `error.diagnosis.content`: the content-filter heading that replaces the HTTP 400 one. */
const CONTENT_DIAGNOSIS = 'Content blocked by safety system, please modify and retry'
/** en-US `error.diagnosis.bad_request`: the generic HTTP 400 heading. */
const BAD_REQUEST_DIAGNOSIS = 'Provider request failed (HTTP 400)'
/** en-US `error.http.400`: the request-parameter advice shown next to the HTTP 400 diagnosis. */
const HTTP_400_ADVICE = 'Request failed. Please check if the request parameters are correct.'
/** en-US `error.diagnosis.go_to_settings`: provider-settings recovery, offered for request failures only. */
const GO_TO_SETTINGS = 'Go to Settings'
/** DashScope's recorded input-moderation sentence and structured code. */
const MODERATION_SENTENCE = 'Input text data may contain inappropriate content.'
const MODERATION_CODE = 'data_inspection_failed'
/** An ordinary validation rejection that must keep the generic request diagnosis. */
const ORDINARY_REJECTION = 'Invalid parameter: temperature'

const moderationError = { message: MODERATION_SENTENCE, type: MODERATION_CODE, param: null, code: MODERATION_CODE }
/** DashScope's own HTTP 400 input-moderation response. */
const DASHSCOPE_BODY = { error: moderationError, request_id: 'mp226-input-rejected' }
/** The SSE frame an API gateway forwards from the SDK error body, `data: ` prefix and trailing DONE included. */
const DATA_FRAME = `data: ${JSON.stringify({ error: moderationError, id: 'chatcmpl-mp226' })}\r\n\r\ndata: [DONE]`
/** The gateway envelope: the framed body inside `message` / `error.message` under a generic `bad_request` code. */
const GATEWAY_BODY = {
  message: DATA_FRAME,
  error: { message: DATA_FRAME, type: 'invalid_request_error', code: 'bad_request' }
}
const ORDINARY_BODY = {
  error: { message: ORDINARY_REJECTION, type: 'invalid_request_error', param: 'temperature', code: 'invalid_parameter' }
}
/** The envelope a Work session persists for the gateway rejection: the body behind an HTTP 400 marker. */
const WORK_ENVELOPE = `400: ${JSON.stringify(GATEWAY_BODY)}`

interface Rejection {
  /** Travels in the user prompt; the gateway routes every chat request by it. */
  marker: string
  /** en-US heading the error card must show. */
  diagnosis: typeof CONTENT_DIAGNOSIS | typeof BAD_REQUEST_DIAGNOSIS
  /** HTTP 400 body the loopback gateway answers. */
  body: Record<string, unknown>
  /** Category the main process saves with the failed message. */
  category: 'content' | 'bad_request'
  /** The provider explanation the card shows. */
  explanation: string
}

const DASHSCOPE_REJECTION: Rejection = {
  marker: 'MP226_DASHSCOPE_INPUT_REJECTED',
  diagnosis: CONTENT_DIAGNOSIS,
  body: DASHSCOPE_BODY,
  category: 'content',
  explanation: MODERATION_SENTENCE
}
const GATEWAY_REJECTION: Rejection = {
  marker: 'MP226_GATEWAY_DATA_FRAME',
  diagnosis: CONTENT_DIAGNOSIS,
  body: GATEWAY_BODY,
  category: 'content',
  explanation: MODERATION_SENTENCE
}
const ORDINARY_REQUEST_REJECTION: Rejection = {
  marker: 'MP226_ORDINARY_BAD_REQUEST',
  diagnosis: BAD_REQUEST_DIAGNOSIS,
  body: ORDINARY_BODY,
  category: 'bad_request',
  explanation: ORDINARY_REJECTION
}
const REJECTIONS: readonly Rejection[] = [DASHSCOPE_REJECTION, GATEWAY_REJECTION, ORDINARY_REQUEST_REJECTION]

/** The card shows the rejection's diagnosis with the provider explanation; only request failures offer recovery. */
async function expectDiagnosis(card: Locator, rejection: Rejection): Promise<void> {
  await expect(card).toContainText(rejection.diagnosis, { timeout: 60_000 })
  await expect(card).toContainText(rejection.explanation)
  if (rejection.category === 'content') {
    await expect(card).not.toContainText(BAD_REQUEST_DIAGNOSIS)
    await expect(card).not.toContainText(HTTP_400_ADVICE)
    await expect(card.getByRole('button', { name: GO_TO_SETTINGS, exact: true })).toHaveCount(0)
    return
  }
  await expect(card).not.toContainText(CONTENT_DIAGNOSIS)
  await expect(card).toContainText(HTTP_400_ADVICE)
  await expect(card.getByRole('button', { name: GO_TO_SETTINGS, exact: true })).toBeVisible()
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
 * MP-226: a DashScope input-moderation rejection (HTTP 400 with `code` / `type` `data_inspection_failed` or the
 * "Input text data may contain inappropriate content." sentence, also when a gateway forwards the SDK body behind a
 * `data: ` prefix) shows the content-filter diagnosis with the provider explanation and neither the HTTP 400 request
 * advice nor settings recovery, while an ordinary validation 400 keeps them (PR #27768).
 */
export async function dashscopeModerationError(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const providerId = `regression-mp226-${Date.now()}`
  const modelId = 'mp226-moderation'
  const providerName = app.resourceName('Moderation provider')
  const assistantName = app.resourceName('Moderation assistant')
  const topicName = app.resourceName('Moderation rejection')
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
      'Loopback gateway answers each chat request with a scripted HTTP 400 provider rejection (DashScope input ' +
      'moderation, a data:-framed gateway envelope and an ordinary validation error); real Electron UI, transport, ' +
      'IPC and persisted message data.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'The Work-session runtime that forwards the SDK error body behind a data: prefix is not driven in Electron ' +
      'here; its persisted message envelope is seeded into the topic and only the rendered error card is verified. ' +
      'zh-CN wording is not checked because the scenario language is pinned to en-US.'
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
            JSON.stringify({ object: 'list', data: [{ id: modelId, object: 'model', created: 0, owned_by: 'mp226' }] })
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
        res.end(JSON.stringify({ error: { message: `MP226 ${problem}`, type: 'invalid_request_error', code: null } }))
        return
      }
      // Route by the latest user turn only: earlier markers stay in the conversation history of later requests.
      const lastUserTurn = body.messages?.findLast((message) => message?.role === 'user')
      const step = REJECTIONS.find(({ marker }) => JSON.stringify(lastUserTurn?.content ?? '').includes(marker))
      if (method !== 'POST' || url !== CHAT_ROUTE || !step) {
        record.kind = 'unexpected'
        unexpected.push(`${method} ${url} (${step?.marker ?? 'no step marker'})`)
        failResponse(res, 'MP226 unexpected request')
        return
      }
      record.kind = step.marker
      expect(body).toMatchObject({ model: modelId, stream: true })
      served.push(step.marker)
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(step.body))
    })().catch((error) => {
      serverErrors.push(error)
      failResponse(res, 'MP226 fixture transport failed')
    })
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const address = gateway.address()
  if (!address || typeof address === 'string') throw new Error('MP226 gateway did not bind')

  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const readSavedMessage = async (messageId: string) => {
    const response = await page.evaluate(
      (id) => window.api.dataApi.request({ id: 'mp226-read-message', method: 'GET', path: `/messages/${id}` }),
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
    await expectDiagnosis(reply, step)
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
    // Topic auto-naming would issue a second request; keep the case to the scripted chat turns.
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    const provider = await page.evaluate(
      ({ providerId, providerName, baseUrl }) =>
        window.api.dataApi.request({
          id: 'mp226-provider',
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
          id: 'mp226-enable',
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
          id: 'mp226-model',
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
          id: 'mp226-assistant',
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
        window.api.dataApi.request({ id: 'mp226-topic', method: 'POST', path: '/topics', body: { name, assistantId } }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    const topicId = TopicSchema.parse(topic.data).id
    // The Work session records the gateway rejection as a plain error whose message is the body behind `400: `.
    const seeded = await page.evaluate(
      ({ topicId, message }) =>
        window.api.dataApi.request({
          id: 'mp226-seed-work-envelope',
          method: 'POST',
          path: `/topics/${topicId}/messages`,
          body: {
            role: 'assistant',
            status: 'error',
            data: { parts: [{ type: 'data-error', data: { name: 'Error', message, stack: null } }] }
          }
        }),
      { topicId, message: WORK_ENVELOPE }
    )
    expect(seeded.status).toBe(201)
    const seededId = MessageSchema.parse(seeded.data).id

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

    const chat = page.locator('[data-ui~="chat.view"]:visible').first()
    const seededMessage = chat.locator(`[data-ui~="chat.message"][data-message-id="${seededId}"]`)
    await revealVirtualized(page, chat.locator('[data-message-virtual-list-scroller]').first(), seededMessage)
    // The Work envelope carries the same gateway frame as the second chat turn, so it earns the same card.
    await expectDiagnosis(seededMessage, GATEWAY_REJECTION)
    await attachScreenshot('MP-226 seeded Work envelope')

    const evidence: Record<string, unknown>[] = []
    for (const step of REJECTIONS) {
      const { reply, saved } = await sendForError(step)
      expectFixtureHealthy()
      expect(served.at(-1)).toBe(step.marker)
      expect(saved).toMatchObject({
        name: 'AI_APICallError',
        statusCode: 400,
        providerErrorCategory: step.category,
        message: step.explanation
      })
      const name = `MP-226 ${step.marker}`
      await attachScreenshot(`${name} error card`)
      evidence.push({
        marker: step.marker,
        transport: 'HTTP 400',
        savedError: saved,
        errorCard: await reply.innerText()
      })
      await testInfo.attach(`${name} evidence`, {
        body: JSON.stringify(evidence.at(-1), null, 2),
        contentType: 'application/json'
      })
      await expect(composer).toBeEditable()
    }
    expect(served).toEqual(REJECTIONS.map(({ marker }) => marker))
  } finally {
    gateway.closeAllConnections()
    await new Promise<void>((resolve) => gateway.close(() => resolve()))
    await testInfo.attach('MP-226 gateway requests', {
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
          id: 'mp226-delete-provider',
          method: 'DELETE',
          path: `/providers/${providerId}`
        })
      },
      { assistantId, providerId, namingEnabled }
    )
  }
}
