import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { createUniqueModelId } from '@shared/data/types/model'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import {
  createRegressionAgent,
  createRegressionSession,
  deleteRegressionAgentPermanently,
  openRegressionSessionInSidebar,
  readSessionMessages,
  sendChatMarker
} from '../helpers/chat'
import type { RegressionApp } from '../RegressionApp'

export async function manageChatContext(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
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
  const providerId = `regression-context-${Date.now()}`
  const topicName = app.resourceName('Context management')
  const assistantName = app.resourceName('Context management assistant')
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
            name: 'Context management mock',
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
          body: [{ providerId, modelId, contextWindow: 32768, endpointTypes: ['openai-chat-completions'] }]
        }),
      { providerId, modelId: server.modelId }
    )
    expect(models.status).toBe(201)
    const agent = await createRegressionAgent(page, {
      name: assistantName,
      model: createUniqueModelId(providerId, server.modelId)
    })
    assistantId = agent.id
    const session = await createRegressionSession(page, { agentId: agent.id, name: topicName })
    const sessionId = session.id

    const readMessages = () => readSessionMessages(page, sessionId)

    await page.reload()
    const { view: chat } = await openRegressionSessionInSidebar(page, {
      agentName: assistantName,
      sessionId,
      sessionName: topicName
    })
    await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(server.modelId)
    const editor = chat.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
    // Mock only the provider; verify the context actually sent by the application.
    const secret = 'MP30-ORCHID-731'
    const history = Array.from({ length: 8 }, (_, index) => ({
      prompt: `Turn ${index}: Remember ${secret}. ` + 'We are planning a garden with orchids and roses. '.repeat(35),
      answer: `Garden plan ${index}: ` + 'Plant orchids in shade and water the roses every morning. '.repeat(35)
    }))
    for (const turn of history) {
      await Promise.all([
        sendChatMarker(page, turn.prompt, turn.answer, true, sessionId),
        (async () => {
          const request = await server.nextRequest()
          expect(request.body.model).toBe(server.modelId)
          expect(request.body.messages).toEqual(
            expect.arrayContaining([expect.objectContaining({ role: 'user', content: turn.prompt })])
          )
          request.complete(turn.answer)
        })()
      ])
    }
    const originalMessages = await readMessages()
    expect(originalMessages).toHaveLength(16)
    const originalIds = originalMessages.map(({ id }) => id)
    await attachScreenshot('MP-30 long conversation before context commands')
    const assertOriginalHistory = async () => {
      const stored = await readMessages()
      expect(stored.slice(0, originalIds.length).map(({ id }) => id)).toEqual(originalIds)
      for (const original of originalMessages) {
        expect(stored.find(({ id }) => id === original.id)?.data.parts).toEqual(original.data.parts)
      }
    }
    const lastPrompt = 'Continue the garden plan with a watering schedule.'
    const lastAnswer = 'Water the roses every morning and the orchids twice a week.'
    await Promise.all([
      sendChatMarker(page, lastPrompt, lastAnswer, true, sessionId),
      (async () => {
        const request = await server.nextRequest()
        const sent = JSON.stringify(request.body.messages)
        for (const turn of history) {
          expect(sent).toContain(turn.prompt)
          expect(sent).toContain(turn.answer)
        }
        expect(sent).toContain(lastPrompt)
        request.complete(lastAnswer)
      })()
    ])
    await expect(chat.getByText(lastAnswer, { exact: true })).toBeVisible()
    await assertOriginalHistory()
    const remaining = await readMessages()
    expect(remaining.filter(({ status }) => status === 'error')).toEqual([])
    await expect(editor).toBeEditable()
    await attachScreenshot('MP-30 earlier turns retained in context')
  } finally {
    await server.close()
    if (assistantId) await deleteRegressionAgentPermanently(page, assistantId)
    await page.evaluate(
      async ({ providerId, preferences }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': preferences.namingEnabled,
          'menu.presentation_mode': preferences.menuMode
        })
        await window.api.dataApi.request({
          id: `${providerId}-delete`,
          method: 'DELETE',
          path: `/providers/${providerId}`
        })
      },
      { providerId, preferences }
    )
  }
}
