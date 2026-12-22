import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { expect, type Page, type TestInfo } from '@playwright/test'
import type { WebviewTag } from 'electron'

import { AssistantSchema } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { sendChatMarker } from '../helpers/chat'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

export async function chatLinkBuiltInBrowser(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode'),
    openLinksInBrowser: await window.api.preference.get('app.browser.open_links_in_browser')
  }))
  const pageServer = createServer((request, response) => {
    if (request.url !== '/guide') {
      response.writeHead(404).end('Not found')
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    response.end(
      '<!doctype html><html><head><title>MP-124 Guide Fixture</title></head>' +
        '<body><h1>MP-124 Cedar Harbor Guide</h1><p>Built-in browser destination verified.</p></body></html>'
    )
  })
  await once(pageServer.listen(0, '127.0.0.1'), 'listening')
  const address = pageServer.address() as AddressInfo | null
  if (!address) throw new Error('MP-124 page fixture server has no port')
  const targetUrl = `http://127.0.0.1:${address.port}/guide`

  const chatServer = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat response and loopback HTML fixture; real Electron link routing, built-in browser webview, and tab switching.'
  })
  const providerId = `regression-mp124-${Date.now()}`
  const topicName = app.resourceName('Chat link browser')
  const assistantName = app.resourceName('Chat link browser assistant')
  let assistantId: string | undefined

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'topic.naming.enabled': false,
        'menu.presentation_mode': 'cherry',
        'app.browser.open_links_in_browser': true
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
            name: 'Chat link browser mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        }),
      { providerId, baseUrl: chatServer.baseUrl }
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
      { providerId, modelId: chatServer.modelId }
    )
    expect(models.status).toBe(201)
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp124-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name, modelId }
        }),
      { name: assistantName, modelId: createUniqueModelId(providerId, chatServer.modelId) }
    )
    expect(assistant.status).toBe(201)
    assistantId = AssistantSchema.parse(assistant.data).id
    const topic = await page.evaluate(
      ({ name, assistantId }) =>
        window.api.dataApi.request({
          id: 'mp124-topic',
          method: 'POST',
          path: '/topics',
          body: { name, assistantId }
        }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    TopicSchema.parse(topic.data)

    await page.reload()
    await selectSidebarApp(page, 'Chat')
    const chat = page.locator('[data-ui~="chat.view"]:visible')
    await expect(chat).toBeVisible({ timeout: 30_000 })
    const assistantRow = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    await expect(assistantRow).toBeVisible({ timeout: 30_000 })
    await assistantRow.hover()
    const expandButton = assistantRow.getByRole('button', { name: 'Expand', exact: true })
    if (await expandButton.isVisible().catch(() => false)) await expandButton.click()
    const topicRow = chat.getByTestId('topic-list-row').filter({ hasText: topicName })
    await expect(topicRow).toBeVisible({ timeout: 30_000 })
    await topicRow.click()
    await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(chatServer.modelId)

    const linkLabel = 'MP-124 Cedar Harbor Guide'
    const answerMarkdown = `Search result: [${linkLabel}](${targetUrl})`
    const [messageId] = await Promise.all([
      sendChatMarker(page, 'Find the Cedar Harbor guide link', linkLabel, false),
      (async () => {
        const request = await chatServer.nextRequest()
        expect(request.body.model).toBe(chatServer.modelId)
        request.complete(answerMarkdown)
      })()
    ])

    const message = chat.locator(`[data-ui~="chat.message"][data-message-id="${messageId}"]`)
    const link = message.getByRole('link', { name: linkLabel, exact: true })
    await expect(link).toBeVisible()
    await expect(link).toHaveAttribute('href', targetUrl)
    await attachScreenshot('MP-124 chat message with result link')

    await link.click()

    const content = page.locator('[data-ui~="app.content"]')
    const addressBar = content.getByRole('combobox', { name: 'Web address', exact: true }).filter({ visible: true })
    const guest = content.getByTestId('webview-browser-guest').filter({ visible: true })
    const readGuest = () =>
      guest.evaluate(async (element) => {
        const webview = element as WebviewTag
        return {
          url: webview.getURL(),
          title: webview.getTitle(),
          text: await webview.executeJavaScript('document.body.innerText')
        }
      })

    await expect(addressBar).toBeVisible({ timeout: 30_000 })
    await expect(addressBar).toHaveAttribute('title', targetUrl)
    await expect(guest).toBeVisible({ timeout: 30_000 })
    await expect(addressBar).toBeEnabled()
    await expect.poll(readGuest, { timeout: 30_000 }).toMatchObject({
      url: targetUrl,
      title: 'MP-124 Guide Fixture',
      text: expect.stringContaining('Built-in browser destination verified.')
    })
    await attachScreenshot('MP-124 link opened in built-in browser')

    await selectSidebarApp(page, 'Chat')
    await expect(chat).toBeVisible({ timeout: 30_000 })
    await expect(message).toBeVisible()
    await expect(link).toBeVisible()
    await attachScreenshot('MP-124 returned to original conversation')
  } finally {
    await chatServer.close()
    pageServer.closeAllConnections()
    await new Promise<void>((resolve, reject) => pageServer.close((error) => (error ? reject(error) : resolve())))
    await page.evaluate(
      async ({ assistantId, providerId, preferences }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': preferences.namingEnabled,
          'menu.presentation_mode': preferences.menuMode,
          'app.browser.open_links_in_browser': preferences.openLinksInBrowser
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
