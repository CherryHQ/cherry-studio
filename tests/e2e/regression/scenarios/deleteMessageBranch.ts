import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { MessageSchema, type TreeNode, type TreeResponse } from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { test } from '../fixture'
import { readTopicMessages, sendChatMarker, submitChatMarker } from '../helpers/chat'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

interface Turn {
  prompt: string
  answer: string
}

const DELETE_BRANCH_DIALOG = 'Delete this branch?'
const DELETE_BRANCH_DESCRIPTION =
  'This permanently deletes the messages unique to this branch. Shared messages and other branches are kept. This cannot be undone.'
const DELETE_BRANCH = 'Delete branch'
const COPY_AS_NEW_CONVERSATION = 'Copy as New Conversation'
const SWITCH_BRANCH = 'Switch branch'
const BRANCH_MANAGEMENT = 'Branch Management'

/**
 * MP-160: deleting one path from Branch Management removes only that path's exclusive suffix.
 * Only the model boundary is mocked; the context menu, confirmation, DELETE /messages/:id/branch,
 * SQLite writes and the restart are the real application.
 */
export async function deleteMessageBranch(app: RegressionApp, mainWindow: Page, testInfo: TestInfo): Promise<void> {
  let page = mainWindow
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
      'Loopback mock chat replies; real Electron UI, IPC and persisted data. Does not validate external model quality.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'Deleting a branch whose tool call awaits approval is not driven through the UI: the loopback mock model ' +
      'cannot produce an approval-requested tool call. The generating-reply rejection is covered here; the ' +
      'approval-requested rejection is covered by MessageService.deleteBranch unit tests.'
  })
  const providerId = `regression-delete-branch-${Date.now()}`
  const topicName = app.resourceName('Delete message branch')
  const assistantName = app.resourceName('Delete message branch assistant')
  let assistantId: string | undefined

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({ 'topic.naming.enabled': false, 'menu.presentation_mode': 'cherry' })
    )
    const provider = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'Delete message branch mock',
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
          id: 'delete-branch-assistant',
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
          id: 'delete-branch-topic',
          method: 'POST',
          path: '/topics',
          body: { name, assistantId }
        }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    const topicId = TopicSchema.parse(topic.data).id

    const openTopic = async () => {
      await selectSidebarApp(page, 'Chat')
      const chat = page.locator('[data-ui~="chat.view"]:visible')
      await expect(chat).toBeVisible({ timeout: 30_000 })
      const assistantRow = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
      await expect(assistantRow).toBeVisible({ timeout: 30_000 })
      await assistantRow.hover()
      const expandButton = assistantRow.getByRole('button', { name: 'Expand', exact: true })
      if (await expandButton.isVisible().catch(() => false)) await expandButton.click()
      const topicRow = chat
        .getByTestId('topic-list-row')
        .filter({ has: page.getByText(topicName, { exact: true }) })
        .last()
      await expect(topicRow).toBeVisible({ timeout: 30_000 })
      await topicRow.click()
      await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(server.modelId)
      return chat
    }
    const readTree = async () => {
      const response = await page.evaluate(
        (topicId) => window.api.dataApi.request({ id: 'mp160-tree', method: 'GET', path: `/topics/${topicId}/tree` }),
        topicId
      )
      expect(response.status).toBe(200)
      const tree = response.data as TreeResponse
      const nodes = new Map<string, TreeNode>()
      for (const node of tree.nodes) nodes.set(node.id, node)
      for (const group of tree.siblingsGroups) {
        for (const node of group.nodes) nodes.set(node.id, { ...node, parentId: group.parentId })
      }
      return { activeNodeId: tree.activeNodeId, rootId: tree.rootId, nodes }
    }
    const readMessage = (id: string) =>
      page.evaluate(
        (id) => window.api.dataApi.request({ id: `mp160-message-${id}`, method: 'GET', path: `/messages/${id}` }),
        id
      )
    const snapshotMessages = async (ids: string[]) => {
      const responses = await Promise.all(ids.map(readMessage))
      for (const response of responses) expect(response.status).toBe(200)
      return responses.map(({ data }) => MessageSchema.parse(data))
    }
    const expectDeleted = async (ids: string[]) => {
      for (const id of ids) {
        const response = await readMessage(id)
        expect(response.status, `${id} must stay deleted`).toBe(404)
        expect(response.error?.code).toBe('NOT_FOUND')
      }
    }
    const requestDeleteBranch = async (id: string) =>
      page.evaluate(
        ({ id, topicId }) =>
          window.api.dataApi.request({
            id: `mp160-delete-${id}`,
            method: 'DELETE',
            path: `/messages/${id}/branch`,
            params: { topicId }
          }),
        { id, topicId }
      )

    await page.reload()
    const chat = await openTopic()
    const messages = chat.locator('[data-ui~="chat.message"][data-message-id]:visible')
    const userMessage = () => messages.filter({ has: page.locator('.message-user') }).last()
    const composer = () => chat.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
    const canvas = page.locator('.react-flow')
    const node = (id: string) => canvas.locator(`.react-flow__node [data-message-id="${id}"]`)
    const nodeMenu = page.getByRole('menu').filter({ hasText: COPY_AS_NEW_CONVERSATION })
    const deleteBranchItem = page.getByRole('menuitem', { name: DELETE_BRANCH, exact: true })
    const confirmDialog = () => page.getByRole('dialog', { name: DELETE_BRANCH_DIALOG, exact: true })
    let canvasPreparedFor: Page | undefined
    // The floating minimap covers nodes and is not part of the behaviour under test.
    const prepareCanvas = async () => {
      if (canvasPreparedFor === page) return
      await page.addStyleTag({ content: '.react-flow .react-flow__minimap { display: none !important; }' })
      canvasPreparedFor = page
    }
    const openBranchManagement = async () => {
      const currentCanvas = page.locator('.react-flow')
      const currentNodes = currentCanvas.locator('.react-flow__node [data-message-id]')
      const shortcut = page.getByRole('button', { name: BRANCH_MANAGEMENT, exact: true })
      if ((await shortcut.getAttribute('aria-pressed')) !== 'true') await shortcut.click()
      await expect(shortcut).toHaveAttribute('aria-pressed', 'true')
      await expect(currentNodes.first()).toBeVisible()
      await prepareCanvas()
      // The canvas renders only the nodes around the active path, so fit every node before using one.
      await currentCanvas.getByRole('button', { name: 'Fit View', exact: true }).click()
    }
    // A disabled menu item has pointer-events: none, so hover its box instead of the locator.
    const hoverBox = async (locator: Locator) => {
      const box = await locator.boundingBox()
      if (!box) throw new Error('menu item has no box to hover')
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    }
    const openNodeMenu = async (id: string) => {
      if (await nodeMenu.isVisible().catch(() => false)) await page.keyboard.press('Escape')
      await openBranchManagement()
      await expect(async () => {
        await node(id).click({ button: 'right' })
        await expect(nodeMenu).toBeVisible()
      }).toPass({ timeout: 30_000 })
    }
    const closeMenu = async () => {
      await page.keyboard.press('Escape')
      const closed = await nodeMenu.waitFor({ state: 'hidden', timeout: 1500 }).then(
        () => true,
        () => false
      )
      if (!closed) {
        const box = await canvas.boundingBox()
        if (!box) throw new Error('MP-160 branch canvas is not laid out')
        await page.mouse.click(box.x + box.width - 16, box.y + 16)
      }
      await expect(nodeMenu).toBeHidden()
    }
    // Every mock reply proves which path the request used: the retained history plus only the new prompt.
    const expectRequestHistory = async (prior: Turn[], turn: Turn) => {
      const request = await server.nextRequest()
      expect(request.body.model).toBe(server.modelId)
      expect(request.body.messages.filter((message) => (message as { role: string }).role !== 'system')).toEqual([
        ...prior.flatMap(({ prompt, answer }) => [
          { role: 'user', content: prompt },
          { role: 'assistant', content: answer, reasoning_content: '' }
        ]),
        { role: 'user', content: turn.prompt }
      ])
      return request
    }
    const answer = async (prior: Turn[], turn: Turn) => {
      const request = await expectRequestHistory(prior, turn)
      request.complete(turn.answer)
    }
    const send = async (prior: Turn[], turn: Turn) => {
      await Promise.all([sendChatMarker(page, turn.prompt, turn.answer), answer(prior, turn)])
    }
    const editLastUserMessage = async (edited: Turn, prior: Turn[], turn: Turn) => {
      await userMessage().hover()
      await userMessage().getByRole('button', { name: 'Edit', exact: true }).click()
      await expect(chat.locator('[data-composer-editing-header]')).toBeVisible()
      await expect(composer()).toHaveText(edited.prompt)
      await composer().fill(turn.prompt)
      await Promise.all([submitChatMarker(page, turn.answer), answer(prior, turn)])
    }
    const expectBadge = async (counter: string) => {
      await userMessage().hover()
      await expect(userMessage().getByRole('button', { name: SWITCH_BRANCH, exact: true })).toBeVisible()
      await expect(userMessage().getByText(counter, { exact: true })).toBeVisible()
    }

    const first: Turn = { prompt: 'Choose the orchid route.', answer: 'The orchid route follows the river.' }
    const a: Turn = { prompt: 'Describe the next leg.', answer: 'The next leg passes the old mill.' }
    const b: Turn = { prompt: 'What about the cedar route?', answer: 'The cedar route crosses the mountain.' }
    const c: Turn = { prompt: 'What about the harbour route?', answer: 'The harbour route ends at the lighthouse.' }
    await send([], first)
    await send([first], a)
    const aIds = (await readTopicMessages(page, topicId)).map(({ id }) => id)
    expect(aIds).toHaveLength(4)
    // Precondition: rewording one user message creates a second path and a 1/2 badge under it.
    await editLastUserMessage(a, [first], b)
    const bIds = (await readTopicMessages(page, topicId)).map(({ id }) => id)
    expect(bIds.slice(0, 2)).toEqual(aIds.slice(0, 2))
    await expectBadge('2/2')
    // A third sibling keeps the badge group alive after one branch is deleted.
    await editLastUserMessage(b, [first], c)
    const cIds = (await readTopicMessages(page, topicId)).map(({ id }) => id)
    expect(cIds.slice(0, 2)).toEqual(aIds.slice(0, 2))
    await expectBadge('3/3')
    const allIds = [...aIds, ...bIds.slice(2), ...cIds.slice(2)]
    const before = await snapshotMessages(allIds)
    const snapshotOf = (ids: string[]) => ids.map((id) => before[allIds.indexOf(id)])
    const retained = [...aIds, ...bIds.slice(2)]
    const survivors = [...aIds.slice(0, 2), ...bIds.slice(2)]

    await test.step('1) Open the branch list from the badge and enter Branch Management', async () => {
      await userMessage().getByRole('button', { name: SWITCH_BRANCH, exact: true }).click()
      const list = page.getByRole('menu').filter({ hasText: SWITCH_BRANCH })
      await expect(list).toBeVisible()
      const items = list.getByRole('menuitem')
      await expect(items).toHaveCount(3)
      for (const turn of [a, b, c]) await expect(items.filter({ hasText: turn.prompt })).toHaveCount(1)
      // Select the first path so the third one is no longer the current branch.
      await items.filter({ hasText: a.prompt }).click()
      await expect(list).toBeHidden()
      await expectBadge('1/3')
      await expect(messages.getByText(a.answer, { exact: true })).toBeVisible()
      await expect(messages.getByText(c.prompt, { exact: true })).toHaveCount(0)
      await openBranchManagement()
      await expect(node(cIds[3])).toHaveCount(1)
    })

    await test.step('2) A non-current branch node offers Delete branch', async () => {
      await openNodeMenu(cIds[3])
      await expect(deleteBranchItem).toBeVisible()
      await expect(deleteBranchItem).not.toHaveAttribute('aria-disabled', 'true')
      await attachScreenshot('MP-160 delete branch offered on the non-current branch')
    })

    await test.step('3) Cancel keeps every message', async () => {
      const treeBefore = await readTree()
      await deleteBranchItem.click()
      const dialog = confirmDialog()
      await expect(dialog).toBeVisible()
      await expect(dialog.getByText(DELETE_BRANCH_DIALOG, { exact: true })).toBeVisible()
      await expect(dialog.getByText(DELETE_BRANCH_DESCRIPTION, { exact: true })).toBeVisible()
      await attachScreenshot('MP-160 delete branch confirmation')
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(dialog).toBeHidden()
      expect(await readTree()).toEqual(treeBefore)
      expect(await snapshotMessages(allIds)).toEqual(before)
      expect((await readTopicMessages(page, topicId)).map(({ id }) => id)).toEqual(aIds)
      await expectBadge('1/3')
    })

    await test.step('4) Confirm removes only the selected path and keeps the sibling group', async () => {
      await openNodeMenu(cIds[3])
      await deleteBranchItem.click()
      const dialog = confirmDialog()
      await expect(dialog).toBeVisible()
      await dialog.getByRole('button', { name: DELETE_BRANCH, exact: true }).click()
      await expect(dialog).toBeHidden()
      await expect(page.getByText('Deleted successfully', { exact: true })).toBeVisible()
      await expectDeleted(cIds.slice(2))
      const tree = await readTree()
      expect([...tree.nodes.keys()].sort()).toEqual([...retained].sort())
      expect(tree.activeNodeId).toBe(aIds[3])
      expect(await snapshotMessages(retained)).toEqual(snapshotOf(retained))
      await expectBadge('1/2')
      await expect(messages).toHaveCount(4)
      await expect(messages.getByText(a.prompt, { exact: true })).toBeVisible()
      await expect(messages.getByText(a.answer, { exact: true })).toBeVisible()
      await expect(messages.getByText(c.answer, { exact: true })).toHaveCount(0)
      await expect(page.getByText('2 branches', { exact: true })).toBeVisible()
      await expect(page.getByText('6 nodes', { exact: true })).toBeVisible()
      await attachScreenshot('MP-160 other branches and the 1 of 2 badge kept after deletion')
    })

    await test.step('5) A middle node with two child branches offers no Delete branch', async () => {
      await openNodeMenu(aIds[1])
      await expect(nodeMenu.getByRole('menuitem', { name: 'New Branch', exact: true })).toBeVisible()
      await expect(deleteBranchItem).toHaveCount(0)
      await attachScreenshot('MP-160 middle node offers no delete branch')
      await closeMenu()
      const treeBefore = await readTree()
      const rejected = await requestDeleteBranch(aIds[1])
      expect(rejected.status).toBe(400)
      expect(rejected.error).toMatchObject({
        code: 'INVALID_OPERATION',
        message: expect.stringContaining('select a branch that leads to a single path')
      })
      expect(await readTree()).toEqual(treeBefore)
      expect(await snapshotMessages(retained)).toEqual(snapshotOf(retained))
    })

    const thirdPrompt = 'Where does the river end?'
    const partial = 'MP160 streaming'
    const rest = ' finished: the river reaches the sea.'
    let turnIds: string[] = []
    await test.step('6) Deleting a generating branch is refused; it succeeds after the reply ends', async () => {
      await composer().fill(thirdPrompt)
      const history = expectRequestHistory([first, a], { prompt: thirdPrompt, answer: `${partial}${rest}` })
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      const request = await history
      request.sendText(partial)
      await expect
        .poll(async () => [...(await readTree()).nodes.values()].filter((n) => n.status === 'pending'))
        .toHaveLength(1)
      const pendingReplyId = [...(await readTree()).nodes.values()].find((n) => n.status === 'pending')!.id
      const pendingReply = (await readTree()).nodes.get(pendingReplyId)!
      expect(pendingReply.role).toBe('assistant')
      turnIds = [pendingReply.parentId, pendingReplyId]

      await openNodeMenu(pendingReplyId)
      await expect(deleteBranchItem).toBeVisible()
      await expect(deleteBranchItem).toHaveAttribute('aria-disabled', 'true')
      await hoverBox(deleteBranchItem)
      await expect(page.getByRole('tooltip').filter({ hasText: /still generating/i })).toBeVisible()
      await attachScreenshot('MP-160 delete branch disabled while the reply is generating')
      await closeMenu()
      const treeBefore = await readTree()
      const rejected = await requestDeleteBranch(pendingReplyId)
      expect(rejected.status).toBe(400)
      expect(rejected.error).toMatchObject({
        code: 'INVALID_OPERATION',
        message: expect.stringContaining('still running')
      })
      expect(await readTree()).toEqual(treeBefore)
      expect(MessageSchema.parse((await readMessage(pendingReplyId)).data).status).toBe('pending')
      expect((await readMessage(turnIds[0])).status).toBe(200)

      request.complete(rest)
      await expect(messages.getByText(`${partial}${rest}`, { exact: true })).toBeVisible({ timeout: 60_000 })
      await expect
        .poll(async () => MessageSchema.parse((await readMessage(pendingReplyId)).data).status, { timeout: 60_000 })
        .toBe('success')
      // The canvas re-reads the tree when the execution finishes; wait for the enabled item.
      await expect(async () => {
        await openNodeMenu(pendingReplyId)
        await expect(deleteBranchItem).toBeVisible()
        expect(await deleteBranchItem.getAttribute('aria-disabled')).not.toBe('true')
      }).toPass({ timeout: 60_000 })
      await deleteBranchItem.click()
      const dialog = confirmDialog()
      await expect(dialog).toBeVisible()
      await dialog.getByRole('button', { name: DELETE_BRANCH, exact: true }).click()
      await expect(dialog).toBeHidden()
      await expect(page.getByText('Deleted successfully', { exact: true })).toBeVisible()
      // The whole exclusive suffix below the shared ancestor goes: the edited path plus the new turn.
      await expectDeleted([...aIds.slice(2), ...turnIds])
      const tree = await readTree()
      expect([...tree.nodes.keys()].sort()).toEqual([...survivors].sort())
      expect(tree.activeNodeId).toBe(bIds[3])
      expect(await snapshotMessages(survivors)).toEqual(snapshotOf(survivors))
      await expect(messages).toHaveCount(4)
      await expect(messages.getByText(b.prompt, { exact: true })).toBeVisible()
      await expect(messages.getByText(b.answer, { exact: true })).toBeVisible()
      await expect(messages.getByText(thirdPrompt, { exact: true })).toHaveCount(0)
      await userMessage().hover()
      await expect(userMessage().getByRole('button', { name: SWITCH_BRANCH, exact: true })).toHaveCount(0)
      await expect(page.getByText('0 branches', { exact: true })).toBeVisible()
      await expect(page.getByText('4 nodes', { exact: true })).toBeVisible()
      await attachScreenshot('MP-160 branch deleted after the reply finished')
    })

    const deletedIds = [...aIds.slice(2), ...cIds.slice(2), ...turnIds]
    await test.step('7) The only remaining path offers no Delete branch', async () => {
      for (const id of bIds.slice(2)) {
        await openNodeMenu(id)
        await expect(deleteBranchItem).toHaveCount(0)
        await closeMenu()
      }
      await attachScreenshot('MP-160 only path offers no delete branch')
      const treeBefore = await readTree()
      const rejected = await requestDeleteBranch(bIds[3])
      expect(rejected.status).toBe(400)
      expect(rejected.error).toMatchObject({
        code: 'INVALID_OPERATION',
        message: expect.stringContaining('the only conversation path cannot be deleted as a branch')
      })
      expect(await readTree()).toEqual(treeBefore)
      expect(await snapshotMessages(survivors)).toEqual(snapshotOf(survivors))
    })

    await test.step('8) Deleted branches stay deleted after a restart', async () => {
      const treeBefore = await readTree()
      const messagesBefore = await snapshotMessages(survivors)
      const recordBefore = app.record
      page = await app.restart()
      expect(app.record.electronPid).not.toBe(recordBefore.electronPid)
      const restoredChat = await openTopic()
      const restoredMessages = restoredChat.locator('[data-ui~="chat.message"][data-message-id]:visible')
      await expect(restoredMessages).toHaveCount(4)
      await expect(restoredMessages.getByText(first.prompt, { exact: true })).toBeVisible()
      await expect(restoredMessages.getByText(b.answer, { exact: true })).toBeVisible()
      expect((await readTopicMessages(page, topicId)).map(({ id }) => id)).toEqual(survivors)
      expect(await snapshotMessages(survivors)).toEqual(messagesBefore)
      expect(await readTree()).toEqual(treeBefore)
      await expectDeleted(deletedIds)
      await restoredMessages
        .filter({ has: page.locator('.message-user') })
        .last()
        .hover()
      await expect(restoredMessages.getByRole('button', { name: SWITCH_BRANCH, exact: true })).toHaveCount(0)
      await openBranchManagement()
      const restoredCanvas = page.locator('.react-flow')
      const restoredNodes = restoredCanvas.locator('.react-flow__node [data-message-id]')
      await restoredCanvas.getByRole('button', { name: 'Fit View', exact: true }).click()
      await expect(restoredNodes).toHaveCount(4)
      expect(
        await restoredNodes.evaluateAll((elements) =>
          elements.map((element) => element.getAttribute('data-message-id')).sort()
        )
      ).toEqual([...survivors].sort())
      await expect(page.getByText('0 branches', { exact: true })).toBeVisible()
      await attachScreenshot('MP-160 remaining path after restart')
    })
  } finally {
    await server.close()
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
