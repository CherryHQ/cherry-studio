import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import type { KnowledgeBase, KnowledgeItem, KnowledgeSearchResult } from '@shared/data/types/knowledge'
import { type BranchMessagesResponse, MessageSchema } from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { submitChatMarker } from '../helpers/chat'
import { ensureEmbeddingProvider } from '../helpers/knowledge'
import { selectVisibleModel } from '../helpers/models'
import { selectSidebarApp } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

const KNOWLEDGE_TOOL_ID = 'knowledge-base'
const VERSION_ROW = '2.1.7'
const QUESTION = `${VERSION_ROW} 版本加了什么`
const ANSWER = `根据知识库，${VERSION_ROW} 版本新增了智能体右侧预览面板。`

interface KbSearchHit {
  id: string
  baseId?: string
  title?: string
  content: string
}

function extractPlainSnippets(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s*(?:#{1,6}\s*|>\s*|[-*+]\s+|\d+\.\s+)/, '')
        .replace(/\|/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter((line) => line.length >= 12)
    .slice(0, 2)
}

export async function knowledgeBaseAttachmentExclusion(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const baseName = app.resourceName('Release handbook')
  const assistantName = app.resourceName('Knowledge and attachments assistant')
  const topicName = app.resourceName('Knowledge and attachments topic')
  const previous = await page.evaluate(async () => ({
    naming: await window.api.preference.get('topic.naming.enabled'),
    pinnedTools: await window.api.preference.get('chat.input.toolbar.pinned_tools')
  }))
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat replies, tool calls and embeddings; real Electron UI, IPC and indexed knowledge. Does not validate external model quality.'
  })
  const server = await startMockChatServer()
  const chatProviderId = `regression-mp34-${Date.now()}`
  let baseId: string | undefined
  let assistantId: string | undefined
  let primaryFailure: unknown
  try {
    const embeddingProviderId = await ensureEmbeddingProvider(app, page)
    await closeSettings(page)
    await selectSidebarApp(page, 'Knowledge Base')
    await page.getByRole('button', { name: /^(Create|New) Knowledge Base$/ }).click()
    const create = page.getByRole('dialog', { name: 'New Knowledge Base' })
    await create.getByRole('textbox', { name: 'Name', exact: true }).fill(baseName)
    await create.getByRole('button', { name: 'Embedding Model', exact: true }).click()
    await selectVisibleModel(page, app.embeddingProvider.model, embeddingProviderId)
    await create.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(create).toBeHidden({ timeout: 120_000 })
    const listed = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'mp34-bases', method: 'GET', path: '/knowledge-bases', params: { limit: 100 } })
    )
    expect(listed.status).toBe(200)
    const base = (listed.data as { items: KnowledgeBase[] }).items.find((item) => item.name === baseName)
    expect(base, 'The new knowledge base must be listed').toBeDefined()
    baseId = base!.id
    // Small chunks keep the version table alone, so its citation snippet stays under the display limit.
    const chunking = await page.evaluate(
      (baseId) =>
        window.api.dataApi.request({
          id: 'mp34-chunking',
          method: 'PATCH',
          path: `/knowledge-bases/${baseId}`,
          body: { chunkSize: 120, chunkOverlap: 10 }
        }),
      baseId
    )
    expect(chunking.status).toBe(200)
    const document = app.fixturesPath('documents', 'sample-chinese.md')
    const added = (await page.evaluate(
      ({ baseId, path }) =>
        window.api.ipcApi.request('knowledge.add_items', {
          baseId,
          items: [{ type: 'file', data: { path, source: 'sample-chinese.md' } }]
        }),
      { baseId, path: document }
    )) as IpcResult<unknown>
    if (!added.ok) throw new Error(`knowledge.add_items failed: ${JSON.stringify(added.error)}`)
    const readItems = async () => {
      const result = await page.evaluate(
        (baseId) =>
          window.api.dataApi.request({ id: 'mp34-items', method: 'GET', path: `/knowledge-bases/${baseId}/items` }),
        baseId
      )
      expect(result.status).toBe(200)
      return (result.data as { items: KnowledgeItem[] }).items
    }
    await expect
      .poll(async () => (await readItems()).map((item) => item.status), { timeout: 180_000 })
      .toEqual(['completed'])
    const recall = (await page.evaluate(
      ({ baseId, query }) => window.api.ipcApi.request('knowledge.search', { baseId, query }),
      { baseId, query: QUESTION }
    )) as IpcResult<KnowledgeSearchResult[]>
    if (!recall.ok) throw new Error(`knowledge.search failed: ${JSON.stringify(recall.error)}`)
    expect(
      recall.data.some((hit) => hit.pageContent.includes(VERSION_ROW)),
      'The ready knowledge base must recall its version table'
    ).toBe(true)
    await attachScreenshot('MP-34 ready knowledge base')

    const provider = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: 'mp34-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP34 knowledge mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        }),
      { providerId: chatProviderId, baseUrl: server.baseUrl }
    )
    expect(provider.status).toBe(201)
    const enabled = await page.evaluate(
      (providerId) =>
        window.api.dataApi.request({
          id: 'mp34-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        }),
      chatProviderId
    )
    expect(enabled.status).toBe(200)
    // The composer only offers knowledge bases to a model that supports tool calls.
    const models = await page.evaluate(
      ({ providerId, modelId }) =>
        window.api.dataApi.request({
          id: 'mp34-model',
          method: 'POST',
          path: '/models',
          body: [
            {
              providerId,
              modelId,
              contextWindow: 128_000,
              endpointTypes: ['openai-chat-completions'],
              capabilities: ['function-call']
            }
          ]
        }),
      { providerId: chatProviderId, modelId: server.modelId }
    )
    expect(models.status).toBe(201)
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp34-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name, modelId }
        }),
      { name: assistantName, modelId: createUniqueModelId(chatProviderId, server.modelId) }
    )
    expect(assistant.status).toBe(201)
    assistantId = AssistantSchema.parse(assistant.data).id
    const topic = await page.evaluate(
      ({ name, assistantId }) =>
        window.api.dataApi.request({
          id: 'mp34-topic',
          method: 'POST',
          path: '/topics',
          body: { name, assistantId }
        }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    const topicId = TopicSchema.parse(topic.data).id
    // The Knowledge Base tool is not pinned by default; pin it so the toolbar button under test is on screen.
    await page.evaluate(
      (pinnedTools) =>
        window.api.preference.setMultiple({
          'topic.naming.enabled': false,
          'chat.input.toolbar.pinned_tools': pinnedTools
        }),
      [...previous.pinnedTools.filter((id) => id !== KNOWLEDGE_TOOL_ID), KNOWLEDGE_TOOL_ID]
    )
    const readMessages = async () => {
      const response = await page.evaluate(
        (topicId) =>
          window.api.dataApi.request({ id: 'mp34-read', method: 'GET', path: `/topics/${topicId}/messages` }),
        topicId
      )
      expect(response.status).toBe(200)
      const branch = response.data as BranchMessagesResponse
      expect(branch.nextCursor).toBeUndefined()
      return branch.items.map(({ message }) => MessageSchema.parse(message))
    }

    await page.reload()
    await selectSidebarApp(page, 'Chat')
    const chat = page.locator('[data-ui~="chat.view"]:visible')
    const topics = chat.locator('[data-ui~="chat.topic-list"]:visible')
    if (!(await topics.isVisible())) await chat.getByRole('button', { name: 'Show Sidebar', exact: true }).click()
    await expect(topics).toBeVisible()
    const group = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    // The topic list is virtualized: the group row only exists once scrolled into the window.
    await revealVirtualized(page, chat.locator('[data-virtual-scrolling]').first(), group)
    await expect(group).toBeVisible()
    await group.hover()
    const expand = group.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible()) await expand.click()
    await chat.getByTestId('topic-list-row').filter({ hasText: topicName }).click()
    await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(server.modelId)

    const composer = chat.locator('[data-ui~="chat.composer"]')
    const editor = composer.locator('[contenteditable="true"]').first()
    const knowledgeButton = composer.getByRole('button', { name: 'Knowledge Base', exact: true })
    const quickPanel = page.getByTestId('quick-panel')
    const knowledgeTokens = composer.locator('[data-composer-token-kind="knowledge"]')
    const fileTokens = composer.locator('[data-composer-token-kind="file"]')
    const selectKnowledgeBase = async () => {
      await knowledgeButton.click()
      await expect(quickPanel).toBeVisible()
      await quickPanel.getByText(baseName, { exact: true }).click()
      if (await quickPanel.isVisible()) await page.keyboard.press('Escape')
      await expect(quickPanel).toBeHidden()
      await expect(knowledgeTokens).toHaveCount(1)
      await expect(knowledgeTokens).toContainText(baseName)
    }

    await expect(editor).toBeEditable({ timeout: 30_000 })
    await expect(knowledgeButton).toBeEnabled()
    await selectKnowledgeBase()
    await attachScreenshot('MP-34 knowledge base selected')
    await editor.click()
    await editor.press('ControlOrMeta+End')
    await page.keyboard.insertText(QUESTION)
    await expect(editor).toContainText(QUESTION)
    await expect(knowledgeTokens, 'Typing must keep the selected knowledge base').toHaveCount(1)

    let hit: KbSearchHit | undefined
    let firstDocHit: KbSearchHit | undefined
    await Promise.all([
      (async () => {
        const messageId = await submitChatMarker(page, '智能体右侧预览面板', false)
        const response = page.locator(`[data-ui~="chat.message"][data-message-id="${messageId}"]`)
        await expect(response).toContainText(ANSWER)
        const expectedSnippets = extractPlainSnippets(firstDocHit!.content)
        expect(expectedSnippets.length).toBeGreaterThan(0)
        const badge = response.locator('sup[data-citation]')
        await expect(badge.first()).toBeVisible()
        await badge.first().hover()
        const preview = page.getByRole('tooltip').filter({ hasText: 'sample-chinese.md' })
        await expect(preview).toBeVisible()
        for (const snippet of expectedSnippets) {
          await expect(preview).toContainText(snippet)
        }
        await page.mouse.move(0, 0)
        await page.keyboard.press('Escape')
        await expect(preview).toBeHidden()
        await response.getByRole('button', { name: /\d+ citations?/i }).click()
        const references = page.getByRole('dialog', { name: 'References', exact: true })
        await expect(references.getByText('sample-chinese.md', { exact: true })).toBeVisible()
        for (const snippet of expectedSnippets) {
          await expect(references).toContainText(snippet)
        }
        await attachScreenshot('MP-34 cited answer opens the source passage')
        await page.keyboard.press('Escape')
        await expect(references).toBeHidden()
        const stored = await readMessages()
        const user = stored.find((message) => message.role === 'user')
        const assistant = stored.find((message) => message.role === 'assistant')
        expect(user?.data.parts?.some((part) => part.type === 'data-knowledge-scope')).toBe(true)
        expect(JSON.stringify(user?.data.parts)).toContain(baseId)
        expect(JSON.stringify(assistant?.data.parts)).toContain('kb_search')
        expect(JSON.stringify(assistant?.data.parts)).toContain(VERSION_ROW)
      })(),
      (async () => {
        const request = await server.nextRequest(30_000)
        const userText = lastUserText(request.body.messages)
        const toolNames = toolNamesOf(request.body)
        request.completeToolCall({
          id: 'mp34-search',
          name: 'kb_search',
          arguments: { query: 'Cherry Studio 2.1.7 版本更新内容', baseIds: [baseId] }
        })
        expect(request.body.model).toBe(server.modelId)
        expect(userText).toContain(QUESTION)
        expect(userText, 'The composer must attach the selected knowledge base to the turn').toContain(baseId)
        expect(toolNames).toContain('kb_search')

        const followup = await server.nextRequest(30_000)
        const toolMessage = followup.body.messages.findLast(
          (message) => (message as { role?: string }).role === 'tool'
        ) as { role: string; tool_call_id?: string; content: string } | undefined
        if (!toolMessage) {
          followup.fail('MP-34: the kb_search tool result never reached the model')
          throw new Error('MP-34: the kb_search tool result never reached the model')
        }
        const hits = JSON.parse(toolMessage.content) as KbSearchHit[]
        // Knowledge citations deduplicate per document ("first occurrence wins"), so the tooltip
        // and References dialog display the first hit for sample-chinese.md.
        firstDocHit = hits.find((item) => (item.title ?? '').includes('sample-chinese.md'))
        hit = hits.find((item) => item.content.includes(VERSION_ROW))
        if (!hit || !firstDocHit) {
          followup.fail('MP-34: the version table chunk is missing from the kb_search result')
          throw new Error('MP-34: the version table chunk is missing from the kb_search result')
        }
        followup.complete(`${ANSWER} [cite:${hit.id}]`)
        expect(toolMessage).toMatchObject({ role: 'tool', tool_call_id: 'mp34-search' })
        expect(hit.title).toContain('sample-chinese.md')
        expect(hit.baseId).toBe(baseId)
      })()
    ])
    // ChatComposer.clearCurrentDraft keeps the conversation-scoped knowledge selection: only text clears.
    await expect(knowledgeTokens, 'Knowledge base selection stays for the conversation').toHaveCount(1)
    await expect(editor).not.toContainText(QUESTION)

    // Swap the knowledge base for a PDF attachment without the native file dialog.
    if ((await knowledgeTokens.count()) === 0) await selectKnowledgeBase()
    await knowledgeTokens.first().hover()
    await knowledgeTokens.first().locator('[data-composer-token-remove]').click()
    await expect(knowledgeTokens).toHaveCount(0)
    const pdfPath = app.fixturesPath('documents', 'sample.pdf')
    const cdp = await page.context().newCDPSession(page)
    try {
      await editor.scrollIntoViewIfNeeded()
      const bounds = await editor.boundingBox()
      expect(bounds).not.toBeNull()
      const position = { x: bounds!.x + bounds!.width / 2, y: bounds!.y + bounds!.height / 2 }
      // CDP supplies native, path-backed File objects to Electron's real drop handler.
      for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
        await cdp.send('Input.dispatchDragEvent', {
          type,
          ...position,
          data: { items: [], files: [pdfPath], dragOperationsMask: 1 }
        })
      }
    } finally {
      await cdp.detach()
    }
    await expect(fileTokens).toHaveCount(1)
    await expect(fileTokens).toContainText('sample.pdf')
    await expect(knowledgeButton).toBeDisabled()
    const trigger = knowledgeButton.locator('xpath=ancestor::*[@data-slot="tooltip-trigger"][1]')
    await trigger.hover()
    const reason = page.getByRole('tooltip').filter({ hasText: 'Remove attached files to use Knowledge Base' })
    await expect(reason).toBeVisible()
    await page.mouse.move(0, 0)
    await page.keyboard.press('Escape')
    await expect(reason).toBeHidden()
    // A synthetic drag can leave the pointer state stale, which swallows the next click on the toolbar.
    await page.mouse.move(0, 0)
    await editor.click()
    await composer.getByRole('button', { name: 'Input Quick Panel', exact: true }).click()
    await expect(quickPanel, 'The quick panel opens while a file is attached').toBeVisible()
    // The launcher row is labelled with the toolbar title; the disabled reason is rendered as its description.
    const launcher = quickPanel
      .locator('[role="button"]')
      .filter({ hasText: 'Remove attached files to use Knowledge Base' })
    await expect(launcher).toHaveAttribute('aria-disabled', 'true')
    await expect(launcher).toContainText('Knowledge Base')
    await page.keyboard.press('Escape')
    await expect(quickPanel).toBeHidden()
    await attachScreenshot('MP-34 attachment disables the knowledge base')

    await fileTokens.first().hover()
    await fileTokens.first().locator('[data-composer-token-remove]').click()
    await expect(fileTokens).toHaveCount(0)
    await expect(knowledgeButton).toBeEnabled()
    await selectKnowledgeBase()
    await attachScreenshot('MP-34 knowledge base selectable again')
  } catch (error) {
    primaryFailure = error
    throw error
  } finally {
    const cleanupErrors: unknown[] = []
    await server.close()
    const cleaned = await page.evaluate(
      async ({ naming, pinnedTools, assistantId, baseId, chatProviderId }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': naming,
          'chat.input.toolbar.pinned_tools': pinnedTools
        })
        const assistant = assistantId
          ? ((await window.api.ipcApi.request('trash.assistant.delete_permanently', {
              assistantId,
              deleteTopics: true
            })) as IpcResult<{ deleted: boolean }>)
          : undefined
        const base = baseId
          ? ((await window.api.ipcApi.request('knowledge.delete_base', { baseId })) as IpcResult<void>)
          : undefined
        const provider = await window.api.dataApi.request({
          id: 'mp34-cleanup',
          method: 'DELETE',
          path: `/providers/${chatProviderId}`
        })
        return { assistant, base, provider }
      },
      { naming: previous.naming, pinnedTools: previous.pinnedTools, assistantId, baseId, chatProviderId }
    )
    if (cleaned.assistant && !(cleaned.assistant.ok && cleaned.assistant.data.deleted))
      cleanupErrors.push(new Error('MP-34 leaves its assistant in the trash'))
    if (cleaned.base && !cleaned.base.ok) cleanupErrors.push(new Error('MP-34 leaves its knowledge base behind'))
    if (cleaned.provider.status < 200 || cleaned.provider.status >= 300)
      cleanupErrors.push(new Error(`MP-34 provider cleanup returned ${cleaned.provider.status}`))
    if (cleanupErrors.length > 0)
      throw new AggregateError(
        primaryFailure === undefined ? cleanupErrors : [primaryFailure, ...cleanupErrors],
        'MP-34 resource cleanup failed'
      )
  }
}

function lastUserText(messages: unknown[]): string {
  const user = messages.findLast((message) => (message as { role?: string }).role === 'user') as
    | { content: string | Array<{ type: string; text?: string }> }
    | undefined
  if (!user) return ''
  return typeof user.content === 'string' ? user.content : user.content.map((part) => part.text ?? '').join('\n')
}

function toolNamesOf(body: unknown): string[] {
  const tools = (body as { tools?: Array<{ function: { name: string } }> }).tools ?? []
  return tools.map((tool) => tool.function.name)
}
