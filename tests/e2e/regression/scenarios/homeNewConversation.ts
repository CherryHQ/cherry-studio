import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { type Message } from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'
import { type Topic, TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { readTopicMessages } from '../helpers/chat'
import { selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

/** Case-library budget for the first reply character, measured from the send keystroke. */
const FIRST_CHARACTER_BUDGET_MS = 5_000

const textOf = (message: Message) =>
  (message.data.parts ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')

/** Error toasts and error banners announce themselves with role="alert"; success toasts do not. */
async function observeAlerts(page: Page) {
  return page.evaluateHandle(() => {
    const seen = new Set<Element>()
    const collect = (node: Node) => {
      if (!(node instanceof Element)) return
      if (node.matches('[role="alert"]')) seen.add(node)
      for (const alert of node.querySelectorAll('[role="alert"]')) seen.add(alert)
    }
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === 'attributes') collect(mutation.target)
        else mutation.addedNodes.forEach(collect)
      }
    })
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['role'] })
    return {
      texts: () => [...seen].map((node) => node.textContent?.trim() ?? ''),
      stop: () => observer.disconnect()
    }
  })
}

/**
 * MP-20: start a conversation from the new-conversation screen (greeting plus empty composer),
 * send with the default Enter shortcut, then return to that screen and reopen the conversation
 * from the conversation list.
 */
export async function homeNewConversation(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat replies; real Electron UI, IPC and persisted data. Does not validate external model quality.'
  })
  const providerId = `regression-home-conversation-${Date.now()}`
  const assistantName = app.resourceName('Home conversation assistant')
  const prompt = app.resourceName('hello')
  const firstChunk = 'Hello'
  const reply = `${firstChunk} from the new conversation.`
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    displayMode: await window.api.preference.get('topic.tab.display_mode'),
    sendShortcut: await window.api.preference.get('chat.input.send_message_shortcut')
  }))
  let assistantId: string | undefined
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const chat = () => page.locator('[data-ui~="chat.view"]:visible').first()
  const scroller = () => chat().locator('[data-ui~="chat.topic-list"]:visible [role="listbox"]').first()
  const messages = () => chat().locator('[data-ui~="chat.message"][data-message-id]:visible')
  const editor = () => chat().locator('[data-ui~="chat.composer"]:visible [contenteditable="true"]').first()
  const greeting = () => chat().getByTestId('conversation-greeting')
  const listOption = (topicId: string) => chat().locator(`[id="resource-list-option-${encodeURIComponent(topicId)}"]`)
  const groupHeader = () =>
    chat()
      .locator('[data-ui~="chat.group-header"]')
      .filter({ has: page.getByText(assistantName, { exact: true }) })
      .first()
  const latestTopic = async (): Promise<Topic | undefined> => {
    const response = await page.evaluate(
      (assistantId) =>
        window.api.dataApi.request({
          id: 'mp20-latest',
          method: 'GET',
          path: '/topics/latest',
          params: { assistantId }
        }),
      assistantId
    )
    expect(response.status).toBe(200)
    const topic = (response.data as { topic?: unknown } | undefined)?.topic
    return topic ? TopicSchema.parse(topic) : undefined
  }
  const storedTopic = async (topicId: string) => {
    const response = await page.evaluate(
      (topicId) => window.api.dataApi.request({ id: 'mp20-topic', method: 'GET', path: `/topics/${topicId}` }),
      topicId
    )
    expect(response.status).toBe(200)
    return TopicSchema.parse(response.data)
  }
  /** The conversation identity lives in the tab URL, mirrored into the persisted tab list. */
  const activeTabUrls = () =>
    page.evaluate(() => {
      const cache = JSON.parse(localStorage.getItem('cs_cache_persist') ?? '{}') as {
        'ui.tab.normal_tabs'?: { url: string; isDormant?: boolean }[]
      }
      return (cache['ui.tab.normal_tabs'] ?? []).filter((tab) => !tab.isDormant).map((tab) => tab.url)
    })
  /** Opens the case assistant's new-conversation screen the way a user does and returns its empty conversation. */
  const openNewConversation = async (): Promise<Topic> => {
    const header = groupHeader()
    await revealVirtualized(page, scroller(), header)
    await header.hover()
    const expand = header.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible().catch(() => false)) await expand.click()
    const previous = await latestTopic()
    await header.getByRole('button', { name: 'New Chat', exact: true }).click()
    await expect
      .poll(async () => {
        const latest = await latestTopic()
        return latest && latest.id !== previous?.id && latest.name === '' ? latest.id : null
      })
      .not.toBeNull()
    const active = await latestTopic()
    if (!active) throw new Error('New Chat did not create a conversation')
    await expect(listOption(active.id)).toHaveAttribute('data-selected', 'true')
    await expect(greeting()).toContainText('What should we talk about today?')
    await expect(editor()).toBeVisible()
    await expect(editor()).toHaveText('')
    await expect(messages()).toHaveCount(0)
    return active
  }

  try {
    // Title generation would send a second model request; the default Enter shortcut is the case input.
    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'topic.naming.enabled': false,
        'topic.tab.display_mode': 'assistant',
        'chat.input.send_message_shortcut': ['Enter']
      })
    )
    const provider = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'Home conversation mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        }),
      { providerId, baseUrl: server.baseUrl }
    )
    expect(provider.status).toBe(201)
    const enabled = await page.evaluate(
      (providerId) =>
        window.api.dataApi.request({
          id: `${providerId}-enable`,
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
          id: `${providerId}-model`,
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        }),
      { providerId, modelId: server.modelId }
    )
    expect(models.status).toBe(201)
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp20-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name, modelId }
        }),
      { name: assistantName, modelId: createUniqueModelId(providerId, server.modelId) }
    )
    expect(assistant.status).toBe(201)
    assistantId = AssistantSchema.parse(assistant.data).id

    await page.reload()
    await selectSidebarApp(page, 'Chat')
    await showConversationSidebar(chat())
    await expect.poll(() => page.evaluate(() => window.api.preference.get('topic.tab.display_mode'))).toBe('assistant')
    const alerts = await observeAlerts(page)

    // The new-conversation screen shows the greeting and an empty composer over an empty stored conversation.
    const home = await openNewConversation()
    const empty = await storedTopic(home.id)
    expect(empty).toMatchObject({ id: home.id, name: '', assistantId })
    expect(empty.activeNodeId).toBeUndefined()
    expect(await readTopicMessages(page, home.id)).toEqual([])
    await screenshot('MP-20 new conversation screen')

    await editor().fill(prompt)
    const sentAt = performance.now()
    await editor().press('Enter')
    const request = await server.nextRequest()
    expect(request.body.model).toBe(server.modelId)
    expect(request.body.stream).toBe(true)
    expect(
      (request.body.messages as { role: string; content: unknown }[]).filter((message) => message.role !== 'system')
    ).toEqual([{ role: 'user', content: prompt }])
    request.sendText(firstChunk)
    const response = messages()
      .filter({ has: page.locator('.message-assistant') })
      .last()
    await expect(response.getByText(firstChunk, { exact: false })).toBeVisible({
      timeout: FIRST_CHARACTER_BUDGET_MS
    })
    const firstCharacterMs = Math.round(performance.now() - sentAt)
    request.complete(reply.slice(firstChunk.length))
    await expect(response.getByText(reply, { exact: true })).toBeVisible()
    await expect
      .poll(async () => (await readTopicMessages(page, home.id)).map(({ role, status }) => `${role}:${status}`))
      .toEqual(['user:success', 'assistant:success'])
    await testInfo.attach('MP-20 first reply character timing', {
      body: JSON.stringify({ firstCharacterMs, budgetMs: FIRST_CHARACTER_BUDGET_MS }, null, 2),
      contentType: 'application/json'
    })
    expect(firstCharacterMs, 'First reply character must appear within 5 seconds of sending').toBeLessThanOrEqual(
      FIRST_CHARACTER_BUDGET_MS
    )

    // The conversation takes over: the greeting is gone, both turns render, and the tab, the
    // conversation list and the stored topic all point at the same conversation.
    await expect(greeting()).toBeHidden()
    await expect(messages()).toHaveCount(2)
    await expect(messages().first().getByText(prompt, { exact: true })).toBeVisible()
    await expect(editor()).toHaveText('')
    await expect(listOption(home.id)).toHaveAttribute('data-selected', 'true')
    await expect.poll(async () => (await activeTabUrls()).some((url) => url.includes(`topicId=${home.id}`))).toBe(true)
    const sent = await readTopicMessages(page, home.id)
    expect(sent.map(({ role }) => role)).toEqual(['user', 'assistant'])
    expect(sent.map(textOf)).toEqual([prompt, reply])
    const conversation = await storedTopic(home.id)
    expect(conversation).toMatchObject({ id: home.id, name: prompt, assistantId })
    expect(conversation.activeNodeId).toBeTruthy()
    expect(Date.parse(conversation.lastActivityAt)).toBeGreaterThan(Date.parse(empty.createdAt))
    expect((await latestTopic())?.id).toBe(home.id)
    const listRow = chat().getByTestId('topic-list-row').filter({ hasText: prompt })
    await revealVirtualized(page, scroller(), listRow)
    await expect(listRow).toHaveCount(1)
    await screenshot('MP-20 conversation after sending from the new conversation screen')

    // Back on the new-conversation screen the sent conversation is listed; opening it shows the same turns.
    const again = await openNewConversation()
    expect(again.id).not.toBe(home.id)
    await revealVirtualized(page, scroller(), listRow)
    await expect(listRow).toBeVisible()
    await screenshot('MP-20 conversation listed on the new conversation screen')
    await listRow.click()
    await expect(listOption(home.id)).toHaveAttribute('data-selected', 'true')
    await expect(greeting()).toBeHidden()
    await expect(messages()).toHaveCount(2)
    await expect(messages().first().getByText(prompt, { exact: true })).toBeVisible()
    await expect(messages().last().getByText(reply, { exact: true })).toBeVisible()
    await expect.poll(async () => (await activeTabUrls()).some((url) => url.includes(`topicId=${home.id}`))).toBe(true)
    expect((await readTopicMessages(page, home.id)).map(({ id }) => id)).toEqual(sent.map(({ id }) => id))
    await screenshot('MP-20 reopened conversation')

    const alertTexts = await alerts.evaluate((handle) => handle.texts())
    await alerts.evaluate((handle) => handle.stop())
    expect(alertTexts, 'No error toast or banner may appear during the flow').toEqual([])
  } finally {
    await server.close()
    await page.evaluate(
      async ({ assistantId, providerId, preferences }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': preferences.namingEnabled,
          'topic.tab.display_mode': preferences.displayMode,
          'chat.input.send_message_shortcut': preferences.sendShortcut
        })
        if (assistantId) {
          const removed = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
            assistantId,
            deleteTopics: true
          })) as IpcResult<{ deleted: boolean }>
          if (!removed.ok || !removed.data.deleted) throw new Error('cleanup left the case assistant in the trash')
        }
        await window.api.dataApi.request({
          id: `${providerId}-delete`,
          method: 'DELETE',
          path: `/providers/${providerId}`
        })
      },
      { assistantId, providerId, preferences }
    )
  }
}
