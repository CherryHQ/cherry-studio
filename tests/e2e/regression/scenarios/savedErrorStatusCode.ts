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
import { dismissTransientDialogs } from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'
import { prepareScenario } from '../setup'

interface GatewayStep {
  /** Travels in the user prompt; the gateway routes every chat request by it. */
  marker: string
  /** Provider error text that deliberately omits the HTTP status number. */
  message: string
  /** Non-2xx HTTP response: the request fails before any stream frame exists. */
  httpStatus?: number
  /** `error.code` of the SSE error frame sent after the partial text. */
  streamCode?: number
}

const STEPS: readonly GatewayStep[] = [
  { marker: 'MP207_HTTP_RATE_LIMIT', httpStatus: 429, message: 'Too many requests' },
  { marker: 'MP207_STREAM_RATE_LIMIT', streamCode: 429, message: 'Too many requests' },
  { marker: 'MP207_STREAM_UNPROCESSABLE', streamCode: 422, message: 'Invalid request' },
  { marker: 'MP207_STREAM_NO_STATUS', message: 'Upstream halted before replying' }
]
const PARTIAL_TEXT = 'MP207_PARTIAL_TEXT'
const OUT_OF_RANGE_STATUS = 999
const OUT_OF_RANGE_MESSAGE = 'Saved status outside the HTTP range'
const STATUS_LABEL = 'Status Code:'
const MESSAGE_LABEL = 'Error Message:'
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
 * MP-207: the error detail dialog shows the HTTP status saved with a failed chat message exactly once,
 * for a rejected request and for an in-stream error after partial text, and renders no status row when
 * the saved status is missing or outside 100-599 (issue #27771, PR #28123).
 */
export async function savedErrorStatusCode(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const providerId = `regression-mp207-${Date.now()}`
  const modelId = 'mp207-saved-status'
  const providerName = app.resourceName('Saved status provider')
  const assistantName = app.resourceName('Saved status assistant')
  const topicName = app.resourceName('Saved status')
  const namingEnabled = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
  let assistantId: string | undefined
  const serverErrors: Error[] = []
  const served: string[] = []
  const unexpected: string[] = []
  // Every gateway request with its classification; attached as evidence so non-chat traffic stays inspectable.
  const requests: Record<string, unknown>[] = []
  const evidence: Record<string, unknown>[] = []
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback gateway answers with scripted provider errors (HTTP 429, SSE 429/422, SSE without a status code); real Electron UI, IPC and persisted data.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'A fractional saved statusCode cannot arrive from the transport and is not seeded; only the 100-599 range guard is exercised (999).'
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
            JSON.stringify({ object: 'list', data: [{ id: modelId, object: 'model', created: 0, owned_by: 'mp207' }] })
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
        res.end(JSON.stringify({ error: { message: `MP207 ${problem}`, type: 'invalid_request_error', code: null } }))
        return
      }
      // Route by the latest user turn only: earlier markers stay in the conversation history of later requests.
      const lastUserTurn = body.messages?.findLast((message) => message?.role === 'user')
      const step = STEPS.find(({ marker }) => JSON.stringify(lastUserTurn?.content ?? '').includes(marker))
      if (method !== 'POST' || url !== CHAT_ROUTE || !step) {
        record.kind = 'unexpected'
        unexpected.push(`${method} ${url} (${step?.marker ?? 'no step marker'})`)
        failResponse(res, 'MP207 unexpected request')
        return
      }
      record.kind = step.marker
      expect(body).toMatchObject({ model: modelId, stream: true })
      served.push(step.marker)
      const error = {
        message: step.message,
        type: step.httpStatus === 429 || step.streamCode === 429 ? 'rate_limit_exceeded' : 'invalid_request_error',
        code: step.streamCode ?? 'server_error'
      }
      if (step.httpStatus !== undefined) {
        res.writeHead(step.httpStatus, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      res.flushHeaders()
      const frame = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`)
      const chunk = (delta: object) =>
        frame({
          id: 'chatcmpl-mp207',
          object: 'chat.completion.chunk',
          created: 0,
          model: body.model,
          choices: [{ index: 0, delta, finish_reason: null }]
        })
      chunk({ role: 'assistant', content: '' })
      chunk({ content: PARTIAL_TEXT })
      frame({ error })
      res.end('data: [DONE]\n\n')
    })().catch((error) => {
      serverErrors.push(error)
      failResponse(res, 'MP207 fixture transport failed')
    })
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const address = gateway.address()
  if (!address || typeof address === 'string') throw new Error('MP207 gateway did not bind')

  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const readSavedMessage = async (messageId: string) => {
    const response = await page.evaluate(
      (id) => window.api.dataApi.request({ id: 'mp207-read-message', method: 'GET', path: `/messages/${id}` }),
      messageId
    )
    return MessageSchema.parse(response.data)
  }
  const composer = page.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
  // Mirrors submitChatMarker, but waits for the provider error card and its persisted data-error part.
  const sendForError = async (step: GatewayStep) => {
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
    await expect(reply).toContainText(step.message, { timeout: 60_000 })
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
  const openDetails = async (reply: Locator) => {
    await reply.getByText('Detail', { exact: true }).click()
    const overview = page.getByRole('dialog').last()
    await overview.getByRole('button', { name: 'View Details', exact: true }).click()
    const details = page.getByRole('dialog').last()
    await expect(details.getByText(MESSAGE_LABEL, { exact: true })).toBeVisible()
    return details
  }
  const expectFixtureHealthy = () => {
    expect(serverErrors).toEqual([])
    expect(unexpected).toEqual([])
  }

  try {
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    const provider = await page.evaluate(
      ({ providerId, providerName, baseUrl }) =>
        window.api.dataApi.request({
          id: 'mp207-provider',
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
          id: 'mp207-enable',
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
          id: 'mp207-model',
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
          id: 'mp207-assistant',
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
        window.api.dataApi.request({ id: 'mp207-topic', method: 'POST', path: '/topics', body: { name, assistantId } }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    const topicId = TopicSchema.parse(topic.data).id
    // A persisted status outside the HTTP range must not render a status row either.
    const seeded = await page.evaluate(
      ({ topicId, statusCode, message }) =>
        window.api.dataApi.request({
          id: 'mp207-seed-out-of-range',
          method: 'POST',
          path: `/topics/${topicId}/messages`,
          body: {
            role: 'assistant',
            status: 'error',
            data: { parts: [{ type: 'data-error', data: { name: null, message, stack: null, statusCode } }] }
          }
        }),
      { topicId, statusCode: OUT_OF_RANGE_STATUS, message: OUT_OF_RANGE_MESSAGE }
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

    for (const step of STEPS) {
      const { reply, saved } = await sendForError(step)
      expectFixtureHealthy()
      expect(served.at(-1)).toBe(step.marker)
      expect(saved.message).toBe(step.message)
      const expectedStatus = step.httpStatus ?? step.streamCode
      if (expectedStatus === undefined) expect(saved.statusCode).toBeUndefined()
      else expect(saved).toMatchObject({ statusCode: expectedStatus })
      if (step.httpStatus === undefined) await expect(reply).toContainText(PARTIAL_TEXT)
      const details = await openDetails(reply)
      if (expectedStatus === undefined) {
        await expect(details.getByText(/^Status Code/)).toHaveCount(0)
      } else {
        const label = details.getByText(STATUS_LABEL, { exact: true })
        await expect(label).toHaveCount(1)
        await expect(label.locator('..').getByText(String(expectedStatus), { exact: true })).toBeVisible()
        await expect(details.getByText(String(expectedStatus), { exact: true })).toHaveCount(1)
      }
      const name = `MP-207 ${step.marker}`
      await attachScreenshot(`${name} details`)
      evidence.push({
        marker: step.marker,
        transport: step.httpStatus === undefined ? 'SSE error frame after partial text' : `HTTP ${step.httpStatus}`,
        savedStatusCode: saved.statusCode ?? null,
        detailDialog: await details.innerText()
      })
      await testInfo.attach(`${name} evidence`, {
        body: JSON.stringify(evidence.at(-1), null, 2),
        contentType: 'application/json'
      })
      await dismissTransientDialogs(page)
      await expect(composer).toBeEditable()
    }
    expect(served).toEqual(STEPS.map(({ marker }) => marker))

    const chat = page.locator('[data-ui~="chat.view"]:visible').first()
    const seededMessage = chat.locator(`[data-ui~="chat.message"][data-message-id="${seededId}"]`)
    await revealVirtualized(page, chat.locator('[data-message-virtual-list-scroller]').first(), seededMessage)
    const details = await openDetails(seededMessage)
    await expect(details.getByText(OUT_OF_RANGE_MESSAGE, { exact: true })).toBeVisible()
    await expect(details.getByText(/^Status Code/)).toHaveCount(0)
    await expect(details.getByText(String(OUT_OF_RANGE_STATUS), { exact: true })).toHaveCount(0)
    await attachScreenshot('MP-207 out-of-range saved status details')
    await testInfo.attach('MP-207 out-of-range evidence', {
      body: JSON.stringify({ seededStatusCode: OUT_OF_RANGE_STATUS, detailDialog: await details.innerText() }, null, 2),
      contentType: 'application/json'
    })
    await dismissTransientDialogs(page)
    expectFixtureHealthy()
  } finally {
    gateway.closeAllConnections()
    await new Promise<void>((resolve) => gateway.close(() => resolve()))
    await testInfo.attach('MP-207 gateway requests', {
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
          id: 'mp207-delete-provider',
          method: 'DELETE',
          path: `/providers/${providerId}`
        })
      },
      { assistantId, providerId, namingEnabled }
    )
  }
}
