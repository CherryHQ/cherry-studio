import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { test } from '../fixture'
import { selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

/** en-US wording of `chat.input.file_not_supported_count_one` / `_other`; the app language is pinned below. */
const SINGULAR = '1 file is not supported'
const PLURAL = '2 files are not supported'

/**
 * MP-183: dropping unsupported files onto the chat input reports the rejection with the singular or plural
 * wording selected by the rejected count, and never creates an attachment.
 *
 * The drop arrives as a native path-backed File through CDP `Input.dispatchDragEvent`, so the real
 * `useFileDragDrop` handler, file metadata IPC and toast store run. The model provider only exists so the
 * composer is usable; no message is sent.
 */
export async function unsupportedFileDropWording(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const language = await page.evaluate(() => window.api.preference.get('app.language'))
  const server = await startMockChatServer()
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Loopback mock provider backs the chat model; no message is sent. Real Electron UI, native drop ' +
        'handling, file metadata IPC, i18n plural resolution and toast rendering.'
    },
    {
      type: 'uncovered',
      description:
        'The same wording from the attachment picker (AttachmentButton) and the useFiles hook is not driven ' +
        'here: both open the native multi-select file dialog, which the drag-and-drop steps of this case do ' +
        'not use. Those call sites are covered by the renderer unit tests added with the wording fix.'
    }
  )
  const providerId = `regression-mp183-${Date.now()}`
  const topicName = app.resourceName('Unsupported drop wording')
  const assistantName = app.resourceName('Unsupported drop wording assistant')
  let assistantId: string | undefined

  try {
    await page.evaluate(() => window.api.preference.setMultiple({ 'app.language': 'en-US' }))
    const provider = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP183 unsupported drop mock',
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
          id: 'mp183-assistant',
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
          id: 'mp183-topic',
          method: 'POST',
          path: '/topics',
          body: { name, assistantId }
        }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)

    // Executables and other binaries are outside every chat extension list and are not text by content.
    const binary = Buffer.from([0, 255, 0, 255])
    const singlePath = join(app.paths.fixtures, 'mp183-unsupported.exe')
    const pairPaths = [
      join(app.paths.fixtures, 'mp183-unsupported-a.exe'),
      join(app.paths.fixtures, 'mp183-unsupported-b.bin')
    ]
    for (const path of [singlePath, ...pairPaths]) await writeFile(path, binary)

    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-US')
    await selectSidebarApp(page, 'Chat')
    const chat = page.locator('[data-ui~="chat.view"]:visible')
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
    const composer = chat.locator('[data-ui~="chat.composer"]')
    const editor = composer.locator('[contenteditable="true"]').first()
    const fileTokens = composer.locator('[data-composer-token-kind="file"]')
    const notifications = page.getByRole('region', { name: 'notifications', exact: true })
    const infoToasts = notifications.getByRole('status')
    const cdp = await page.context().newCDPSession(page)
    const drop = async (paths: string[]) => {
      await editor.scrollIntoViewIfNeeded()
      const bounds = await editor.boundingBox()
      expect(bounds).not.toBeNull()
      const position = { x: bounds!.x + bounds!.width / 2, y: bounds!.y + bounds!.height / 2 }
      // Toasts pause their dismissal timer while hovered, so park the pointer on the input, far below the
      // top-centre toast viewport, before each drop.
      await page.mouse.move(position.x, position.y)
      // CDP supplies native, path-backed File objects to Electron's real drop handler.
      for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
        await cdp.send('Input.dispatchDragEvent', {
          type,
          ...position,
          data: { items: [], files: paths, dragOperationsMask: 1 }
        })
      }
    }
    const expectRejectedWithoutAttachment = async (message: string) => {
      // The complete list of visible toasts: one info toast with exactly this wording.
      await expect(infoToasts).toHaveText([message])
      await expect(fileTokens).toHaveCount(0)
      await expect(editor).toHaveText('')
      await expect(editor).toBeEditable({ timeout: 5_000 })
    }
    try {
      await test.step('1) Drop one unsupported file onto the chat input', async () => {
        await drop([singlePath])
      })

      await test.step('2) One rejected file uses the singular wording and creates no attachment', async () => {
        await expectRejectedWithoutAttachment(SINGULAR)
        await attachScreenshot('MP-183 one unsupported file rejected in the singular')
        // The toast dismisses itself after three seconds; the next drop must not stack on top of it.
        await expect(notifications).toHaveCount(0)
      })

      await test.step('3) Drop two unsupported files at once', async () => {
        await drop(pairPaths)
      })

      await test.step('4) Two rejected files use the plural wording and still create no attachment', async () => {
        await expectRejectedWithoutAttachment(PLURAL)
        await attachScreenshot('MP-183 two unsupported files rejected in the plural')
      })

      await test.step('5) The input still accepts text', async () => {
        await editor.click()
        await page.keyboard.insertText('MP183 input still accepts text')
        await expect(editor).toContainText('MP183 input still accepts text')
        await expect(fileTokens).toHaveCount(0)
        await attachScreenshot('MP-183 input accepts text after both rejections')
        await editor.fill('')
        await expect(editor).toHaveText('')
      })
    } finally {
      await cdp.detach()
    }
  } finally {
    await server.close()
    if (page.isClosed()) page = await app.mainWindow()
    await page.evaluate(
      async ({ assistantId, providerId, language }) => {
        await window.api.preference.setMultiple({ 'app.language': language })
        if (assistantId) {
          const permanentlyDeletedAssistant = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
            assistantId,
            deleteTopics: true
          })) as IpcResult<{ deleted: boolean }>
          if (!permanentlyDeletedAssistant.ok || !permanentlyDeletedAssistant.data.deleted)
            throw new Error('cleanup left the case assistant in the trash')
        }
        await window.api.dataApi.request({ id: 'mp183-cleanup', method: 'DELETE', path: `/providers/${providerId}` })
      },
      { assistantId, providerId, language }
    )
  }
}
