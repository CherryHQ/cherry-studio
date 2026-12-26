import { writeFile } from 'node:fs/promises'

import { type ElementHandle, expect, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { MessageSchema, type TreeNode, type TreeResponse } from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { test } from '../fixture'
import { readTopicMessages, sendChatMarker } from '../helpers/chat'
import { selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

const BRANCH_MANAGEMENT = 'Branch Management'
const NEW_BRANCH = 'New Branch'
const NEW_BRANCH_CREATED = 'New Branch Created'
const FIT_VIEW = 'Fit View'
/** en-US fallback a card shows when its node has no preview text (`data.preview || '-'`). */
const EMPTY_PREVIEW_PLACEHOLDER = '-'
/** `truncatePreview` keeps this many UTF-16 code units before appending the ellipsis. */
const PREVIEW_LENGTH = 50
const NUL_BEFORE = 'QA BEFORE'
const NUL_AFTER = 'QA AFTER visible text'
/** SQLite TEXT `substr` used to stop at U+0000; the stored message keeps the character. */
const NUL_REPLY = `${NUL_BEFORE}\u0000${NUL_AFTER}`
const LONG_REPLY =
  'This answer is long enough to cross the fifty unit branch preview limit, so its card must end with an ellipsis.'
const ORCHID_PROMPT = 'Describe the orchid route.'
const HARBOUR_PROMPT = 'Describe the harbour route.'

/**
 * MP-203: Branch Management previews keep the text that follows an embedded NUL character.
 *
 * The loopback mock model answers with "QA BEFORE\u0000QA AFTER visible text". The message body shows both
 * parts, so the tree API and the branch card must show both parts as well instead of stopping at the NUL.
 * A reply longer than the limit is still cut to 50 UTF-16 code units with an ellipsis, and an empty
 * (awaiting input) message created from the canvas still has an empty preview.
 */
export async function branchPreviewNulText(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode')
  }))
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat server scripts both model replies (one with an embedded U+0000, one longer than the ' +
      'preview limit). Real Electron UI, IPC, SQLite storage, the tree API and the Branch Management canvas.'
  })
  const providerId = `mp203-${Date.now()}`
  const topicName = app.resourceName('Branch preview NUL')
  const assistantName = app.resourceName('Branch preview NUL assistant')
  let assistantId: string | undefined
  let minimapOverride: ElementHandle | undefined
  const chat = page.locator('[data-ui~="chat.view"]:visible')
  const canvas = page.locator('.react-flow')
  const node = (id: string) => canvas.locator(`.react-flow__node [data-message-id="${id}"]`)
  const openTopic = async () => {
    await selectSidebarApp(page, 'Chat')
    await expect(chat).toBeVisible({ timeout: 30_000 })
    await showConversationSidebar(chat)
    const group = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    // The topic list is virtualized: the group row only exists once scrolled into the window.
    await revealVirtualized(page, chat.locator('[data-virtual-scrolling]').first(), group)
    await expect(group).toBeVisible()
    await group.hover()
    const expand = group.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible().catch(() => false)) await expand.click()
    await chat.getByTestId('topic-list-row').filter({ hasText: topicName }).click()
    await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(server.modelId)
    await expect(chat.locator('[data-ui~="chat.composer"]')).toBeVisible()
  }

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({ 'topic.naming.enabled': false, 'menu.presentation_mode': 'cherry' })
    )
    const seeded = await page.evaluate(
      async ({ providerId, baseUrl, modelId }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp203-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP203 mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp203-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const model = await window.api.dataApi.request({
          id: 'mp203-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        return [provider.status, enabled.status, model.status]
      },
      { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
    )
    expect(seeded).toEqual([201, 200, 201])
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp203-assistant',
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
        window.api.dataApi.request({
          id: 'mp203-topic',
          method: 'POST',
          path: '/topics',
          body: { name, assistantId }
        }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    const topicId = TopicSchema.parse(topic.data).id

    const readTree = async () => {
      const response = await page.evaluate(
        (topicId) => window.api.dataApi.request({ id: 'mp203-tree', method: 'GET', path: `/topics/${topicId}/tree` }),
        topicId
      )
      expect(response.status).toBe(200)
      const tree = response.data as TreeResponse
      const nodes = new Map<string, TreeNode>()
      for (const item of tree.nodes) nodes.set(item.id, item)
      for (const group of tree.siblingsGroups) {
        for (const item of group.nodes) nodes.set(item.id, { ...item, parentId: group.parentId })
      }
      return nodes
    }
    const readStoredText = async (id: string) => {
      const response = await page.evaluate(
        (id) => window.api.dataApi.request({ id: `mp203-message-${id}`, method: 'GET', path: `/messages/${id}` }),
        id
      )
      expect(response.status).toBe(200)
      const parts = MessageSchema.parse(response.data).data?.parts ?? []
      return parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
    }
    const answer = async (prompt: string, reply: string) => {
      const request = await server.nextRequest()
      expect(request.body.model).toBe(server.modelId)
      expect(JSON.stringify(request.body.messages)).toContain(prompt)
      request.complete(reply)
    }
    // The canvas mounts only the nodes inside its viewport, so fit every node before reading a card.
    const fitAll = async (count: number) => {
      await expect(async () => {
        await canvas.getByRole('button', { name: FIT_VIEW, exact: true }).click()
        await expect(canvas.locator('.react-flow__node [data-message-id]')).toHaveCount(count)
      }).toPass({ timeout: 30_000 })
    }
    const openBranchManagement = async () => {
      const shortcut = page.getByRole('button', { name: BRANCH_MANAGEMENT, exact: true })
      if ((await shortcut.getAttribute('aria-pressed')) !== 'true') await shortcut.click()
      await expect(shortcut).toHaveAttribute('aria-pressed', 'true')
      await expect(canvas.locator('.react-flow__node [data-message-id]').first()).toBeVisible()
      // The floating minimap covers cards and is not part of the behaviour under test.
      minimapOverride = await page.addStyleTag({
        content: '.react-flow .react-flow__minimap { display: none !important; }'
      })
    }

    // Rows written through DataApi reach SQLite without a change broadcast, so the seeded rows need a reload.
    await page.reload()
    await openTopic()

    await test.step('1) A reply with an embedded NUL shows both text parts in the message body', async () => {
      const [replyId] = await Promise.all([
        sendChatMarker(page, ORCHID_PROMPT, NUL_AFTER, false),
        answer(ORCHID_PROMPT, NUL_REPLY)
      ])
      // The premise of the regression: U+0000 itself is persisted, where SQLite TEXT substr used to stop.
      expect(await readStoredText(replyId)).toBe(NUL_REPLY)
      const reply = chat.locator(`[data-ui~="chat.message"][data-message-id="${replyId}"]`)
      await expect(reply).toContainText(NUL_BEFORE)
      await expect(reply).toContainText(NUL_AFTER)
      await attachScreenshot('MP-203 both text parts visible in the message body')
    })

    await test.step('2) A reply longer than the preview limit is stored in full', async () => {
      expect(LONG_REPLY.length).toBeGreaterThan(PREVIEW_LENGTH)
      const [replyId] = await Promise.all([
        sendChatMarker(page, HARBOUR_PROMPT, LONG_REPLY, false),
        answer(HARBOUR_PROMPT, LONG_REPLY)
      ])
      expect(await readStoredText(replyId)).toBe(LONG_REPLY)
    })

    const turns = await readTopicMessages(page, topicId)
    expect(turns.map(({ role }) => role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    const [orchidId, nulReplyId, harbourId, longReplyId] = turns.map(({ id }) => id)
    await test.step('3) Branch Management shows both parts of the NUL reply and still truncates the long reply', async () => {
      const tree = await readTree()
      expect(tree.get(orchidId)?.preview).toBe(ORCHID_PROMPT)
      expect(tree.get(nulReplyId)?.preview).toBe(NUL_REPLY)
      expect(tree.get(harbourId)?.preview).toBe(HARBOUR_PROMPT)
      expect(tree.get(longReplyId)?.preview).toBe(`${LONG_REPLY.slice(0, PREVIEW_LENGTH)}...`)

      await openBranchManagement()
      await expect(page.getByText('4 nodes', { exact: true })).toBeVisible()
      await fitAll(4)
      await expect(node(orchidId)).toContainText(ORCHID_PROMPT)
      await expect(node(nulReplyId)).toContainText(NUL_BEFORE)
      await expect(node(nulReplyId)).toContainText(NUL_AFTER)
      await expect(node(harbourId)).toContainText(HARBOUR_PROMPT)
      await expect(node(longReplyId)).toContainText(`${LONG_REPLY.slice(0, PREVIEW_LENGTH)}...`)
      await expect(node(longReplyId)).not.toContainText(LONG_REPLY)
      await attachScreenshot('MP-203 branch cards keep the text after NUL and truncate the long reply')
    })

    await test.step('4) An empty message created from the canvas keeps an empty preview', async () => {
      const menu = page.getByRole('menu').filter({ hasText: NEW_BRANCH })
      await expect(async () => {
        await node(longReplyId).click({ button: 'right' })
        await expect(menu).toBeVisible()
      }).toPass({ timeout: 30_000 })
      await menu.getByRole('menuitem', { name: NEW_BRANCH, exact: true }).click()
      await expect(page.getByText(NEW_BRANCH_CREATED, { exact: true })).toBeVisible()
      const reservedLeaves = async () =>
        [...(await readTree()).values()].filter((item) => item.parentId === longReplyId && item.role === 'user')
      await expect
        .poll(async () => (await reservedLeaves()).length, { message: 'New Branch must add an empty message' })
        .toBeGreaterThan(0)
      const leaves = await reservedLeaves()
      for (const leaf of leaves) {
        expect(leaf.preview).toBe('')
        expect(leaf.isAwaitingInput).toBe(true)
      }
      const count = 4 + leaves.length
      await expect(page.getByText(`${count} nodes`, { exact: true })).toBeVisible()
      await fitAll(count)
      for (const leaf of leaves) {
        await expect(node(leaf.id).locator('p')).toHaveText(EMPTY_PREVIEW_PLACEHOLDER)
      }
      // Park the pointer away from the canvas so the hover preview popover closes before the screenshot.
      await page.mouse.move(1, 1)
      await expect(page.getByRole('menu').filter({ hasText: NEW_BRANCH })).toBeHidden()
      await attachScreenshot('MP-203 new empty branch keeps an empty preview')
      await page.getByRole('button', { name: BRANCH_MANAGEMENT, exact: true }).click()
      await expect(page.getByRole('button', { name: BRANCH_MANAGEMENT, exact: true })).toHaveAttribute(
        'aria-pressed',
        'false'
      )
    })
  } finally {
    try {
      if (!page.isClosed()) {
        await minimapOverride?.evaluate((style) => {
          style.parentNode?.removeChild(style)
        })
      }
    } finally {
      await server.close()
    }
    if (page.isClosed()) page = await app.mainWindow()
    await page.evaluate(
      async ({ assistantId, providerId, preferences }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': preferences.namingEnabled,
          'menu.presentation_mode': preferences.menuMode
        })
        if (assistantId) {
          const permanentlyDeletedAssistant = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
            assistantId,
            deleteTopics: true
          })) as IpcResult<{ deleted: boolean }>
          if (!permanentlyDeletedAssistant.ok || !permanentlyDeletedAssistant.data.deleted)
            throw new Error('cleanup left the case assistant in the trash')
        }
        await window.api.dataApi.request({ id: 'mp203-cleanup', method: 'DELETE', path: `/providers/${providerId}` })
      },
      { assistantId, providerId, preferences }
    )
  }
}
