import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { LatestTopicResponse } from '@shared/data/api/schemas/topics'
import { AssistantSchema } from '@shared/data/types/assistant'
import { type Message, MessageSchema } from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { hasOwnedAppActiveTasks } from '../../../../scripts/e2e/regression/debugBridge'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { readTopicMessages } from '../helpers/chat'
import { selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

const FIRST_PROMPT = 'hello, answer in one sentence'
const SECOND_PROMPT = 'hello again, answer in one sentence'
// The loopback model releases one chunk per call and never finishes on its own, so Stop lands mid-answer.
const STREAM_CHUNKS = [
  'Hello',
  ' from',
  ' the',
  ' loopback',
  ' mock',
  ' model.',
  ' This',
  ' reply',
  ' is',
  ' streamed',
  ' word',
  ' by',
  ' word',
  ' and',
  ' keeps',
  ' going',
  ' until',
  ' you',
  ' press',
  ' Stop.'
]
const DELIVERED_CHUNKS = 6
const SECOND_ANSWER = 'MP02 second answer'
const SECOND_TAIL = 'completed in one sentence.'
const FIRST_CHAR_BUDGET_MS = 5_000
const QUIET_WINDOW_MS = 10_000

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim()
const textOf = (message: Message) =>
  (message.data.parts ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')

/**
 * Serialized into the page. Reads the reply's markdown text only, so the live status line
 * rendered under a streaming reply never counts as answer characters. Returns false while the
 * text is shorter than requested; without an id it picks the first visible assistant reply.
 */
const replyTextDom = ({ id, minLength }: { id?: string; minLength: number }) => {
  const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-ui~="chat.message"][data-message-id]'))
  const readText = (row: HTMLElement) =>
    Array.from(row.querySelectorAll('[data-ui~="part:message-content"] .markdown'))
      .map((block) => block.textContent ?? '')
      .join('')
  const row = id
    ? rows.find((element) => element.dataset.messageId === id && element.checkVisibility())
    : rows.find(
        (element) => element.checkVisibility() && element.querySelector('.message-assistant') && readText(element)
      )
  if (!row) return false
  const text = readText(row)
  return text.length >= minLength ? { id: row.dataset.messageId ?? '', text } : false
}

async function readReplyText(page: Page, id: string): Promise<string> {
  const result = await page.evaluate(replyTextDom, { id, minLength: 0 })
  if (!result) throw new Error(`Reply ${id} is not rendered`)
  return result.text
}

async function waitForReplyText(
  page: Page,
  criterion: { id?: string; minLength: number },
  timeout: number
): Promise<{ id: string; text: string; at: number }> {
  const result = await page
    .waitForFunction(replyTextDom, criterion, { timeout, polling: 25 })
    .then((handle) => handle.jsonValue())
  if (!result) throw new Error('Reply text wait resolved without a reply')
  return { ...result, at: Date.now() }
}

// New chat, streamed reply, user stop, resend and restart persistence against a loopback model.
export async function mp02StreamingStopRestart(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const providerId = `mp02-${Date.now()}`
  const providerName = app.resourceName('Streaming mock')
  const assistantName = app.resourceName('Streaming assistant')
  const setupTopicName = app.resourceName('Streaming setup')
  const deliveredText = STREAM_CHUNKS.slice(0, DELIVERED_CHUNKS).join('')
  const fullText = STREAM_CHUNKS.join('')
  const secondFullText = `${SECOND_ANSWER} ${SECOND_TAIL}`
  const namingEnabled = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
  const server = await startMockChatServer()
  const increments: { sinceSendMs: number; chars: number; sent: number }[] = []
  const timings: Record<string, unknown> = { increments }
  let assistantId: string | undefined
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock OpenAI-compatible SSE deltas released one chunk at a time; real Electron composer, stop/abort, persistence and restart. Does not validate external model quality.'
  })
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const readStoredMessage = async (id: string) => {
    const response = await page.evaluate(
      (id) => window.api.dataApi.request({ id: `mp02-message-${Date.now()}`, method: 'GET', path: `/messages/${id}` }),
      id
    )
    expect(response.status).toBe(200)
    return MessageSchema.parse(response.data)
  }
  const readTopic = async (id: string) => {
    const response = await page.evaluate(
      (id) => window.api.dataApi.request({ id: 'mp02-topic', method: 'GET', path: `/topics/${id}` }),
      id
    )
    expect(response.status).toBe(200)
    return TopicSchema.parse(response.data)
  }
  const latestTopic = async (owner: string) => {
    const response = await page.evaluate(
      (assistantId) =>
        window.api.dataApi.request({
          id: 'mp02-latest-topic',
          method: 'GET',
          path: '/topics/latest',
          params: { assistantId }
        }),
      owner
    )
    expect(response.status).toBe(200)
    return TopicSchema.parse((response.data as LatestTopicResponse).topic)
  }
  const openAssistantGroup = async (chat: Locator) => {
    const group = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    await revealVirtualized(page, chat.locator('[data-virtual-scrolling]').first(), group)
    await expect(group).toBeVisible()
    await group.hover()
    const expand = group.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible().catch(() => false)) await expand.click()
    return group
  }

  try {
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    const seeded = await page.evaluate(
      async ({ providerId, providerName, baseUrl, modelId, assistantModelId, assistantName, setupTopicName }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp02-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: providerName,
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp02-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const model = await window.api.dataApi.request({
          id: 'mp02-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        const assistant = await window.api.dataApi.request({
          id: 'mp02-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name: assistantName, modelId: assistantModelId }
        })
        // A named setup topic lists the assistant; New Chat never reuses a named topic as its placeholder.
        const topic = await window.api.dataApi.request({
          id: 'mp02-setup-topic',
          method: 'POST',
          path: '/topics',
          body: { name: setupTopicName, assistantId: (assistant.data as { id: string }).id }
        })
        return {
          statuses: [provider.status, enabled.status, model.status, assistant.status, topic.status],
          assistant: assistant.data,
          setupTopicId: (topic.data as { id: string }).id
        }
      },
      {
        providerId,
        providerName,
        baseUrl: server.baseUrl,
        modelId: server.modelId,
        assistantModelId: createUniqueModelId(providerId, server.modelId),
        assistantName,
        setupTopicName
      }
    )
    expect(seeded.statuses).toEqual([201, 200, 201, 201, 201])
    const assistant = AssistantSchema.parse(seeded.assistant)
    assistantId = assistant.id

    await page.reload()
    await selectSidebarApp(page, 'Chat')
    const chat = page.locator('[data-ui~="chat.view"]:visible')
    await showConversationSidebar(chat)
    const editor = chat.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
    const sendButton = page.getByRole('button', { name: 'Send', exact: true })
    const pauseButton = page.locator('[data-ui~="chat.composer.action.pause"]')
    const messages = chat.locator('[data-ui~="chat.message"][data-message-id]:visible')
    const modelTrigger = page.getByRole('button', { name: 'Selected models', exact: true })

    // 1) New Chat from the sidebar header opens a fresh conversation that inherits the assistant model.
    const group = await openAssistantGroup(chat)
    await group.getByRole('button', { name: 'New Chat', exact: true }).click()
    await expect
      .poll(async () => (await latestTopic(assistant.id)).id, { message: 'New Chat must open a fresh conversation' })
      .not.toBe(seeded.setupTopicId)
    const topic = await latestTopic(assistant.id)
    await expect(modelTrigger).toContainText(server.modelId)
    await expect(modelTrigger.locator('span[title]').first()).toHaveAttribute(
      'title',
      `${server.modelId} | ${providerName}`
    )
    await expect(messages).toHaveCount(0)
    await expect(editor).toBeEditable()
    await screenshot('MP-02 new chat shows the configured model')

    // 2) Send the prompt; the request must be a streaming call to the selected model.
    await editor.fill(FIRST_PROMPT)
    const sendAt = Date.now()
    await sendButton.click()
    const firstRequest = await server.nextRequest()
    expect(firstRequest.body).toMatchObject({
      model: server.modelId,
      stream: true,
      messages: expect.arrayContaining([expect.objectContaining({ role: 'user', content: FIRST_PROMPT })])
    })

    // 3) Release chunks one at a time: the first character is timed, and every chunk must become
    // visible as its own intermediate state before the next one exists on the wire.
    firstRequest.sendText(STREAM_CHUNKS[0])
    const first = await waitForReplyText(page, { minLength: 1 }, 30_000)
    const replyId = first.id
    timings.firstCharMs = first.at - sendAt
    expect(
      timings.firstCharMs,
      `First character took ${timings.firstCharMs} ms; budget ${FIRST_CHAR_BUDGET_MS} ms`
    ).toBeLessThanOrEqual(FIRST_CHAR_BUDGET_MS)
    let sent = STREAM_CHUNKS[0]
    const caughtUp = await waitForReplyText(page, { id: replyId, minLength: sent.length }, 10_000)
    increments.push({ sinceSendMs: caughtUp.at - sendAt, chars: caughtUp.text.length, sent: sent.length })
    for (const chunk of STREAM_CHUNKS.slice(1, DELIVERED_CHUNKS)) {
      firstRequest.sendText(chunk)
      sent += chunk
      const seen = await waitForReplyText(page, { id: replyId, minLength: sent.length }, 10_000)
      increments.push({ sinceSendMs: seen.at - sendAt, chars: seen.text.length, sent: sent.length })
    }
    // Each observed state equals exactly what had been delivered so far, and the stream is still open.
    expect(increments.map(({ chars }) => chars)).toEqual(increments.map(({ sent }) => sent))
    expect(increments.length).toBe(DELIVERED_CHUNKS)
    expect(increments.at(-1)!.chars).toBeLessThan(fullText.length)
    await expect(pauseButton).toBeVisible()

    // 3b) Stop mid-answer: Pause cancels the upstream request and the composer returns to Send.
    let upstreamClosed = false
    void firstRequest.closed.then(() => {
      upstreamClosed = true
    })
    const pauseAt = Date.now()
    await pauseButton.click()
    await expect
      .poll(() => upstreamClosed, { timeout: 10_000, message: 'Pause must cancel the upstream HTTP request' })
      .toBe(true)
    await expect(pauseButton).toBeHidden()
    await expect(sendButton).toBeVisible()
    timings.stopToIdleMs = Date.now() - pauseAt
    await expect.poll(async () => (await readStoredMessage(replyId)).status, { timeout: 30_000 }).toBe('paused')
    const paused = await readStoredMessage(replyId)
    expect(textOf(paused)).toBe(deliveredText)
    expect(textOf(paused).length, 'Stop must keep the answer shorter than the model still had to say').toBeLessThan(
      fullText.length
    )
    await expect
      .poll(async () => normalize(await readReplyText(page, replyId)), { timeout: 10_000 })
      .toBe(deliveredText)
    await screenshot('MP-02 stopped reply keeps the delivered text')

    // 4) Nothing is appended for 10 s after Stop, and the app issues no replacement request.
    const idleProbe = server.nextRequest(QUIET_WINDOW_MS + 2_000).then(
      () => true,
      (error: Error) => {
        if (!error.message.includes('Timed out')) throw error
        return false
      }
    )
    const [, quiet] = await Promise.all([page.waitForTimeout(QUIET_WINDOW_MS), idleProbe])
    expect(quiet, 'A stopped reply must not be resumed or retried').toBe(false)
    expect(await readReplyText(page, replyId)).toBe(deliveredText)
    expect(textOf(await readStoredMessage(replyId))).toBe(deliveredText)
    expect((await readStoredMessage(replyId)).status).toBe('paused')
    await expect(pauseButton).toBeHidden()
    await expect(sendButton).toBeVisible()

    // 4b) Resend once: the composer accepts input again and the stopped text stays in the context.
    await editor.fill(SECOND_PROMPT)
    await expect(sendButton).toHaveAttribute('aria-disabled', 'false')
    const resendAt = Date.now()
    await sendButton.click()
    const secondRequest = await server.nextRequest()
    expect(secondRequest.body).toMatchObject({
      model: server.modelId,
      stream: true,
      messages: expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: FIRST_PROMPT }),
        expect.objectContaining({ role: 'assistant', content: deliveredText }),
        expect.objectContaining({ role: 'user', content: SECOND_PROMPT })
      ])
    })
    secondRequest.sendText(SECOND_ANSWER)
    const secondReply = chat
      .locator(`[data-ui~="chat.message"][data-message-id]:not([data-message-id="${replyId}"]):visible`)
      .filter({ has: page.locator('.message-assistant') })
      .last()
    await expect(secondReply).toContainText(SECOND_ANSWER)
    const secondReplyId = await secondReply.getAttribute('data-message-id')
    if (!secondReplyId) throw new Error('Second reply has no message ID')
    secondRequest.complete(` ${SECOND_TAIL}`)
    await expect(secondReply).toContainText(SECOND_TAIL)
    timings.secondReplyMs = Date.now() - resendAt
    await expect.poll(async () => (await readStoredMessage(secondReplyId)).status).toBe('success')
    await expect(pauseButton).toBeHidden()
    await expect(editor).toHaveText('')
    await expect(editor).toBeEditable()
    await editor.fill('draft')
    await expect(sendButton).toHaveAttribute('aria-disabled', 'false')
    await editor.fill('')

    // 4c) Persisted rows match the rendered conversation: same count, order and body text.
    const stored = await readTopicMessages(page, topic.id)
    expect(stored.map(({ role, status }) => [role, status])).toEqual([
      ['user', 'success'],
      ['assistant', 'paused'],
      ['user', 'success'],
      ['assistant', 'success']
    ])
    expect(new Set(stored.map(({ id }) => id)).size).toBe(4)
    expect([replyId, secondReplyId]).toEqual([stored[1].id, stored[3].id])
    expect(stored.map(textOf)).toEqual([FIRST_PROMPT, deliveredText, SECOND_PROMPT, secondFullText])
    expect(stored.map(({ searchableText }) => searchableText)).toEqual([
      FIRST_PROMPT,
      deliveredText,
      SECOND_PROMPT,
      secondFullText
    ])
    expect(await messages.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-message-id')))).toEqual(
      stored.map(({ id }) => id)
    )
    await expect(messages.nth(0)).toContainText(FIRST_PROMPT)
    await expect(messages.nth(1)).toContainText(deliveredText)
    await expect(messages.nth(2)).toContainText(SECOND_PROMPT)
    await expect(messages.nth(3)).toContainText(secondFullText)
    expect(normalize(await readReplyText(page, replyId))).toBe(deliveredText)
    expect(normalize(await readReplyText(page, secondReplyId))).toBe(secondFullText)
    await screenshot('MP-02 conversation before restart')

    // 5) Quit and relaunch: the conversation and its four rows come back exactly once.
    await expect
      .poll(() => hasOwnedAppActiveTasks(app.record), {
        timeout: 15_000,
        message: 'A stopped stream must release main-process activity before the restart'
      })
      .toBe(false)
    page = await app.restart()
    await selectSidebarApp(page, 'Chat')
    const restoredChat = page.locator('[data-ui~="chat.view"]:visible')
    await showConversationSidebar(restoredChat)
    await openAssistantGroup(restoredChat)
    const restoredRow = restoredChat.locator(`#resource-list-option-${topic.id}`)
    await revealVirtualized(page, restoredChat.locator('[data-virtual-scrolling]').first(), restoredRow)
    await expect(restoredRow).toHaveCount(1)
    const restoredMessages = restoredChat.locator('[data-ui~="chat.message"][data-message-id]:visible')
    // Locators created before the restart stay bound to the closed page; re-anchor on the new window.
    const restoredModelTrigger = page.getByRole('button', { name: 'Selected models', exact: true })
    testInfo.annotations.push({
      type: 'restore',
      description: `conversation already active on relaunch: ${(await restoredMessages.filter({ hasText: deliveredText }).count()) > 0}`
    })
    await restoredRow.click()
    await expect(restoredMessages.filter({ hasText: deliveredText })).toBeVisible({ timeout: 30_000 })
    await expect(restoredModelTrigger).toContainText(server.modelId)
    const afterRestart = await readTopicMessages(page, topic.id)
    const identity = (rows: Message[]) => rows.map(({ id, role, status, parentId }) => ({ id, role, status, parentId }))
    expect(identity(afterRestart)).toEqual(identity(stored))
    expect(afterRestart.map(textOf)).toEqual(stored.map(textOf))
    expect(afterRestart[1].parentId).toBe(afterRestart[0].id)
    expect(afterRestart[2].parentId).toBe(afterRestart[1].id)
    expect(afterRestart[3].parentId).toBe(afterRestart[2].id)
    expect(
      await restoredMessages.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-message-id')))
    ).toEqual(stored.map(({ id }) => id))
    expect(normalize(await readReplyText(page, replyId))).toBe(deliveredText)
    expect(normalize(await readReplyText(page, secondReplyId))).toBe(secondFullText)
    expect((await latestTopic(assistant.id)).id).toBe(topic.id)
    expect(await readTopic(topic.id)).toMatchObject({ id: topic.id, assistantId: assistant.id })
    await screenshot('MP-02 topic and messages restored after restart')
    testInfo.annotations.push({
      type: 'timing',
      description: [
        `first character ${((timings.firstCharMs as number) / 1000).toFixed(2)} s`,
        `composer idle ${((timings.stopToIdleMs as number) / 1000).toFixed(2)} s after Pause`,
        `resent reply ${((timings.secondReplyMs as number) / 1000).toFixed(2)} s`
      ].join('; ')
    })
  } finally {
    try {
      await testInfo.attach('MP-02 streaming timings', {
        body: JSON.stringify(timings, null, 2),
        contentType: 'application/json'
      })
    } catch {
      // Evidence failures must not mask the original failure.
    }
    await server.close()
    page = await app.mainWindow()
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
        await window.api.dataApi.request({ id: 'mp02-cleanup', method: 'DELETE', path: `/providers/${providerId}` })
      },
      { assistantId, providerId, namingEnabled }
    )
  }
}
