import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentEntity } from '@shared/data/types/agent'
import { AssistantSchema } from '@shared/data/types/assistant'
import type { KnowledgeBase } from '@shared/data/types/knowledge'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { sendChatMarker } from '../helpers/chat'
import { selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

type MountedRow =
  | { index: number; kind: 'header'; label: string; count: string }
  | { index: number; kind: 'conversation'; title: string; count: string }
  | { index: number; kind: 'option'; id: string; text: string }

type SearchRow =
  | { kind: 'header'; label: string; count: string }
  | { kind: 'conversation'; title: string; count: string }
  | { kind: 'option'; id: string; text: string }

/**
 * Reads the mounted rows of the grouped result list in order: a type header per group, then the
 * result rows of that type. The list is virtualized, so rows are collected from the top and the
 * bottom scroll positions and merged by their absolute row index. The scroll position found on
 * entry is restored afterwards because the virtualizer unmounts rows outside the rendered window.
 */
async function readSearchRows(listbox: Locator): Promise<SearchRow[]> {
  const snapshot = () =>
    listbox.evaluate((root) => {
      const spaced = (node: Element): string => {
        const children = Array.from(node.children)
        const text = children.length === 0 ? (node.textContent ?? '') : children.map(spaced).filter(Boolean).join(' ')
        return text.replace(/\s+/g, ' ').trim()
      }
      return Array.from(root.querySelectorAll<HTMLElement>('[data-index]')).map((row): MountedRow => {
        const index = Number(row.dataset.index)
        // Result rows mount their option directly; footers wrap it in a sizing container.
        const option = row.querySelector<HTMLElement>('[role="option"]')
        const header = option ? null : row.querySelector<HTMLElement>('[role="presentation"]')
        if (header) {
          const parts = Array.from(header.children)
          const isTypeHeader = parts.length === 3 && parts[1].textContent?.trim() === '·'
          if (isTypeHeader) return { index, kind: 'header', label: spaced(parts[0]), count: spaced(parts[2]) }
          return {
            index,
            kind: 'conversation',
            title: spaced(parts[1] ?? header),
            count:
              spaced(parts[2] ?? header)
                .split(' · ')
                .pop() ?? ''
          }
        }
        if (option) {
          return {
            index,
            kind: 'option',
            id: decodeURIComponent(option.id.replace(/^global-search-option-/, '')),
            text: (option.innerText ?? '').replace(/\s+/g, ' ').trim()
          }
        }
        throw new Error(`Unexpected global search row at index ${index}`)
      })
    })
  // Resolves to the scroll offset the list had before the move, so the caller's position can be restored.
  const setScrollTop = (target: 'top' | 'bottom' | number) =>
    listbox.evaluate((element, target) => {
      let scroller: Element | null = element
      for (let depth = 0; scroller && depth < 4; depth++) {
        if (scroller.scrollHeight > scroller.clientHeight) break
        scroller = scroller.parentElement
      }
      const previous = scroller?.scrollTop ?? 0
      if (scroller) scroller.scrollTop = target === 'top' ? 0 : target === 'bottom' ? scroller.scrollHeight : target
      return new Promise<number>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(previous)))
      )
    }, target)

  const originalScrollTop = await setScrollTop('top')
  const top = await snapshot()
  await setScrollTop('bottom')
  const bottom = await snapshot()
  await setScrollTop(originalScrollTop)
  const rows = new Map<number, MountedRow>()
  for (const row of [...top, ...bottom]) rows.set(row.index, row)
  return Array.from(rows.values())
    .sort((a, b) => a.index - b.index)
    .map((row): SearchRow => {
      if (row.kind === 'header') return { kind: 'header', label: row.label, count: row.count }
      if (row.kind === 'conversation') return { kind: 'conversation', title: row.title, count: row.count }
      return { kind: 'option', id: row.id, text: row.text }
    })
}

export async function mp129GlobalSearchGroups(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const preferences = await page.evaluate(async () => ({
    shortcut: await window.api.preference.get('shortcut.app.search'),
    namingEnabled: await window.api.preference.get('topic.naming.enabled')
  }))
  const strip = page.getByTestId('app-shell-tab-strip')
  const tabs = strip.locator('[data-tab-id]')
  const tabsBefore = new Set(
    await tabs.evaluateAll((elements) => elements.map((element) => element.getAttribute('data-tab-id') ?? ''))
  )
  const activeTab = strip.locator('[data-tab-id][data-active]')
  const handleGatewayPrompt = () =>
    page.addLocatorHandler(page.getByRole('dialog').filter({ hasText: 'Enable the API Gateway?' }), async (dialog) => {
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    })

  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat replies; real Electron UI, IPC, global search and persisted data. Does not validate external model quality.'
  })
  const server = await startMockChatServer()
  const providerId = `regression-mp129-${Date.now()}`
  // Entity search is a case-insensitive LIKE match. Message content search is trigram FTS5, so the
  // message keyword stays a single token of three or more characters.
  const sharedQuery = 'MP129 Aurora'
  const messageKeyword = 'mp129lantern'
  const assistantName = app.resourceName('MP129 Aurora assistant')
  const topicName = app.resourceName('MP129 Aurora conversation')
  const sessionName = app.resourceName('MP129 Aurora task')
  const knowledgeBaseName = app.resourceName('MP129 Aurora knowledge')
  let assistantId: string | undefined
  let sessionId: string | undefined
  let baseId: string | undefined

  const closeExtraTabs = async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const ids = await tabs.evaluateAll((elements) =>
        elements.map((element) => element.getAttribute('data-tab-id') ?? '')
      )
      const extra = ids.find((id) => !tabsBefore.has(id))
      if (!extra) return
      const tab = strip.locator(`[data-tab-id="${extra}"]`)
      await tab.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Close Tab', exact: true }).click()
      await expect(tab).toHaveCount(0)
    }
    throw new Error('Tabs opened by this case are still present')
  }

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'topic.naming.enabled': false,
        'shortcut.app.search': { binding: ['CommandOrControl', 'Shift', 'F'], enabled: true }
      })
    )
    const seeded = await page.evaluate(
      async ({ providerId, baseUrl, chatModelId, embeddingModelId }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp129-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP129 global search mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: {
              'openai-chat-completions': { baseUrl },
              'openai-embeddings': { baseUrl }
            },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp129-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const models = await window.api.dataApi.request({
          id: 'mp129-models',
          method: 'POST',
          path: '/models',
          body: [
            { providerId, modelId: chatModelId, endpointTypes: ['openai-chat-completions'] },
            { providerId, modelId: embeddingModelId, capabilities: ['embedding'], endpointTypes: ['openai-embeddings'] }
          ]
        })
        return { provider, enabled, models }
      },
      { providerId, baseUrl: server.baseUrl, chatModelId: server.modelId, embeddingModelId: 'text-embedding-mp129' }
    )
    expect([seeded.provider.status, seeded.enabled.status, seeded.models.status]).toEqual([201, 200, 201])

    // One object per searchable type, all sharing the query so a single search lists every group.
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp129-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name, modelId }
        }),
      { name: assistantName, modelId: createUniqueModelId(providerId, server.modelId) }
    )
    expect(assistant.status).toBe(201)
    assistantId = AssistantSchema.parse(assistant.data).id
    const topic = await page.evaluate(
      ({ name, assistantId }) =>
        window.api.dataApi.request({ id: 'mp129-topic', method: 'POST', path: '/topics', body: { name, assistantId } }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    const topicId = TopicSchema.parse(topic.data).id
    const agents = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'mp129-agents', method: 'GET', path: '/agents' })
    )
    expect(agents.status).toBe(200)
    const agent = (agents.data as { items: AgentEntity[] }).items.find(
      (item) => item.configuration?.builtin_role === 'assistant'
    )
    expect(agent, 'Built-in assistant agent must exist').toBeDefined()
    const session = await page.evaluate(
      ({ agentId, name }) =>
        window.api.dataApi.request({
          id: 'mp129-session',
          method: 'POST',
          path: '/agent-sessions',
          body: { agentId, name, workspace: { type: 'system' } }
        }),
      { agentId: agent!.id, name: sessionName }
    )
    expect(session.status).toBe(201)
    sessionId = (session.data as AgentSessionEntity).id
    const base = (await page.evaluate(
      ({ name, embeddingModelId }) =>
        window.api.ipcApi.request('knowledge.create_base', {
          base: { name, embeddingModelId, dimensions: 4 }
        }),
      { name: knowledgeBaseName, embeddingModelId: createUniqueModelId(providerId, 'text-embedding-mp129') }
    )) as IpcResult<KnowledgeBase>
    if (!base.ok) throw new Error(`knowledge.create_base failed: ${JSON.stringify(base.error)}`)
    baseId = base.data.id

    await page.reload()
    await selectSidebarApp(page, 'Chat')
    const chat = page.locator('[data-ui~="chat.view"]:visible')
    await expect(chat).toBeVisible({ timeout: 30_000 })
    await showConversationSidebar(chat)
    const group = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    await revealVirtualized(page, chat.locator('[data-virtual-scrolling]').first(), group)
    await group.hover()
    const expand = group.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible().catch(() => false)) await expand.click()
    const topicRow = chat.getByTestId('topic-list-row').filter({ hasText: topicName })
    await expect(topicRow).toBeVisible({ timeout: 30_000 })
    await topicRow.click()
    await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(server.modelId)

    // Mock supplies deterministic content; search, grouping, counts and jumps run in the real application.
    const filler = (index: number) =>
      Array.from(
        { length: 6 },
        (_, paragraph) =>
          `Filler paragraph ${index}.${paragraph}: enough conversation content to push the first reply above the message list viewport.`
      ).join('\n\n')
    const answerIds: string[] = []
    for (let index = 0; index < 8; index++) {
      const answer =
        index === 0
          ? `MP129 Aurora ${messageKeyword} registry entry.\n\n${filler(index)}`
          : `MP129 filler reply ${index}.\n\n${filler(index)}`
      const [id] = await Promise.all([
        sendChatMarker(page, `MP129 question ${index}`, answer),
        (async () => {
          const request = await server.nextRequest()
          expect(request.body.model).toBe(server.modelId)
          request.complete(answer)
        })()
      ])
      answerIds.push(id)
    }
    const targetMessageId = answerIds[0]
    const target = () => chat.locator(`[data-ui~="chat.message"][data-message-id="${targetMessageId}"]`)
    const scroller = chat.locator('[data-message-virtual-list-scroller]:visible')
    await expect(scroller).toHaveCount(1)
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(500)
    const scrollTopAtBottom = await scroller.evaluate((element) => element.scrollTop)
    await expect(target()).not.toBeInViewport()

    const search = page.getByRole('dialog', { name: 'Open global search', exact: true })
    const input = search.getByRole('combobox')
    const listbox = search.getByRole('listbox')
    const option = (itemId: string) => search.locator(`[id="global-search-option-${encodeURIComponent(itemId)}"]`)
    const openSearch = async () => {
      await page.keyboard.press('ControlOrMeta+Shift+F')
      await expect(search).toBeVisible()
      await expect(input).toBeFocused()
    }

    await openSearch()
    await input.fill(assistantName)
    await expect(option(`assistant:${assistantId}`)).toBeVisible()
    expect(await readSearchRows(listbox)).toEqual([
      { kind: 'header', label: 'Assistant', count: '1' },
      { kind: 'option', id: `assistant:${assistantId}`, text: expect.stringContaining(assistantName) }
    ])
    await expect(option(`assistant:${assistantId}`)).toContainText('Assistant')
    await attachScreenshot('MP-129 assistant result grouped under Assistant')

    await input.fill(knowledgeBaseName)
    await expect(option(`knowledge-base:${baseId}`)).toBeVisible()
    expect(await readSearchRows(listbox)).toEqual([
      { kind: 'header', label: 'Knowledge', count: '1' },
      { kind: 'option', id: `knowledge-base:${baseId}`, text: expect.stringContaining(knowledgeBaseName) }
    ])

    await input.fill(sharedQuery)
    await expect(option(`message-preview:topic:${topicId}:${targetMessageId}`)).toBeVisible()
    expect(await readSearchRows(listbox)).toEqual([
      { kind: 'header', label: 'Conversation', count: '1' },
      { kind: 'option', id: `topic:${topicId}`, text: expect.stringContaining(topicName) },
      { kind: 'header', label: 'Task', count: '1' },
      { kind: 'option', id: `session:${sessionId}`, text: expect.stringContaining(sessionName) },
      { kind: 'header', label: 'Messages', count: '1' },
      { kind: 'conversation', title: topicName, count: '1' },
      {
        kind: 'option',
        id: `message-preview:topic:${topicId}:${targetMessageId}`,
        text: expect.stringMatching(/^Assistant: .*mp129lantern/)
      },
      { kind: 'option', id: 'footer:message:open-message-search', text: 'View more in Messages' },
      { kind: 'header', label: 'Assistant', count: '1' },
      { kind: 'option', id: `assistant:${assistantId}`, text: expect.stringContaining(assistantName) },
      { kind: 'header', label: 'Knowledge', count: '1' },
      { kind: 'option', id: `knowledge-base:${baseId}`, text: expect.stringContaining(knowledgeBaseName) }
    ])
    await attachScreenshot('MP-129 grouped results across types with counts')
    await option(`topic:${topicId}`).click()
    await expect(search).toBeHidden()
    // The jumped-to row may sit outside the rendered window of the virtualized topic list.
    await revealVirtualized(
      page,
      chat.locator('[data-virtual-scrolling]').first(),
      chat.locator(`#resource-list-option-${topicId}`)
    )
    await expect(chat.locator(`#resource-list-option-${topicId}`)).toHaveAttribute('aria-selected', 'true')
    await expect(activeTab).toHaveAttribute('aria-label', topicName)

    await openSearch()
    await input.fill(sharedQuery)
    await handleGatewayPrompt()
    await option(`session:${sessionId}`).click()
    await expect(search).toBeHidden()
    const work = page.locator('[data-ui~="agent.view"]:visible')
    await expect(work).toBeVisible()
    // The jumped-to session may sit outside the rendered window of the virtualized Work list.
    await revealVirtualized(
      page,
      work.locator('[data-virtual-scrolling]').first(),
      work.locator(`#resource-list-option-${sessionId}`)
    )
    await expect(work.locator(`#resource-list-option-${sessionId}`)).toHaveAttribute('aria-selected', 'true')
    await expect(activeTab).toHaveAttribute('aria-label', sessionName)
    await attachScreenshot('MP-129 task result jump')

    await openSearch()
    await input.fill(sharedQuery)
    await option(`knowledge-base:${baseId}`).click()
    await expect(search).toBeHidden()
    const knowledge = page.locator('[data-ui~="knowledge.view"]:visible')
    await expect(knowledge).toBeVisible()
    const baseRow = page
      .locator('[data-ui~="knowledge.navigation"]:visible')
      .getByRole('button', { name: knowledgeBaseName, exact: true })
    await expect(baseRow).toBeVisible()
    await expect(baseRow.locator('..')).toHaveClass(/bg-muted/)
    await expect(
      page.locator('[data-ui~="knowledge.content"]:visible').getByText(knowledgeBaseName, { exact: true })
    ).toBeVisible()
    await attachScreenshot('MP-129 knowledge result jump')

    await openSearch()
    await input.fill(messageKeyword)
    await expect(option(`message-preview:topic:${topicId}:${targetMessageId}`)).toBeVisible()
    const messagesScope = search.getByRole('radio', { name: 'Messages', exact: true })
    await messagesScope.click()
    await expect(messagesScope).toHaveAttribute('aria-checked', 'true')
    const messageRow = option(`topic:${topicId}:${targetMessageId}`)
    await expect(messageRow).toBeVisible()
    expect(await readSearchRows(listbox)).toEqual([
      { kind: 'conversation', title: topicName, count: '1' },
      {
        kind: 'option',
        id: `topic:${topicId}:${targetMessageId}`,
        text: expect.stringMatching(/^Assistant: .*mp129lantern/)
      }
    ])
    await attachScreenshot('MP-129 message scope results grouped by conversation')

    await messageRow.click()
    const preview = search.locator('aside')
    await expect(preview).toBeVisible()
    await expect(preview).toContainText(topicName)
    await expect(preview.locator('mark[data-global-search-preview-highlight="true"]').first()).toHaveText(
      messageKeyword
    )
    await attachScreenshot('MP-129 message preview highlights the match')
    await preview.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(preview).toBeHidden()
    await expect(messageRow).toBeVisible()

    await messageRow.hover()
    const jump = messageRow.getByRole('button', { name: 'Jump to message', exact: true })
    await expect(jump).toBeVisible()
    await jump.click()
    await expect(search).toBeHidden()
    await expect(activeTab).toHaveAttribute('aria-label', topicName)
    await expect(target()).toContainText(messageKeyword)
    await expect(target()).toBeInViewport()
    // The highlight class is only added by the locate path and is removed when its animation ends.
    await expect(target().locator('.message')).toHaveClass(/animation-locate-highlight/)
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeLessThan(scrollTopAtBottom - 500)
    await expect(chat.locator(`#resource-list-option-${topicId}`)).toHaveAttribute('aria-selected', 'true')
    await attachScreenshot('MP-129 located message highlighted after jump')

    await openSearch()
    await input.fill('mp129-no-such-entry-9081726354')
    await expect(search.getByText('No results', { exact: true })).toBeVisible()
    await expect(listbox).toHaveCount(0)
    await messagesScope.click()
    await expect(messagesScope).toHaveAttribute('aria-checked', 'true')
    await expect(search.getByText('No results', { exact: true })).toBeVisible()
    await expect(listbox).toHaveCount(0)
    await attachScreenshot('MP-129 empty state in both scopes')

    // Clearing the query also leaves the message scope, so the typed search lists entity groups again.
    // Typing slower than the search debounce fires a search per keystroke; the input must keep
    // every character and stay focused while those searches run.
    await search.getByRole('button', { name: 'Clear search', exact: true }).click()
    await expect(input).toHaveValue('')
    await input.pressSequentially('MP129 Aurora conv', { delay: 250 })
    await expect(input).toHaveValue('MP129 Aurora conv')
    await expect(input).toBeFocused()
    await expect(option(`assistant:${assistantId}`)).toHaveCount(0)
    expect(await readSearchRows(listbox)).toEqual([
      { kind: 'header', label: 'Conversation', count: '1' },
      { kind: 'option', id: `topic:${topicId}`, text: expect.stringContaining(topicName) }
    ])
    await page.keyboard.press('Escape')
    await expect(search).toBeHidden()
  } finally {
    await server.close()
    await page.evaluate(
      async ({ preferences, assistantId, sessionId, baseId, providerId }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': preferences.namingEnabled,
          'shortcut.app.search': preferences.shortcut
        })
        if (sessionId) {
          const deleted = (await window.api.ipcApi.request('ai.agent.session.delete_permanently', {
            sessionIds: [sessionId]
          })) as IpcResult<{ deletedIds: string[] }>
          if (!deleted.ok || !deleted.data.deletedIds.includes(sessionId)) {
            throw new Error('cleanup left the case task session active')
          }
        }
        if (baseId) {
          const deleted = (await window.api.ipcApi.request('knowledge.delete_base', { baseId })) as IpcResult<void>
          if (!deleted.ok) throw new Error('cleanup failed to delete the case knowledge base')
        }
        if (assistantId) {
          const deleted = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
            assistantId,
            deleteTopics: true
          })) as IpcResult<{ deleted: boolean }>
          if (!deleted.ok || !deleted.data.deleted) {
            throw new Error('cleanup failed to purge the case assistant and conversation')
          }
        }
        if (providerId) {
          const deleted = await window.api.dataApi.request({
            id: 'mp129-cleanup',
            method: 'DELETE',
            path: `/providers/${providerId}`
          })
          if (deleted.status !== 200 && deleted.status !== 204 && deleted.status !== 404) {
            throw new Error(`cleanup failed to delete the case provider (status ${deleted.status})`)
          }
        }
      },
      { preferences, assistantId, sessionId, baseId, providerId }
    )
    // Leftover tabs change the starting state of later cases; report instead of masking the body failure.
    await closeExtraTabs().catch((error) =>
      testInfo.annotations.push({ type: 'cleanup-warning', description: String(error) })
    )
  }
}
