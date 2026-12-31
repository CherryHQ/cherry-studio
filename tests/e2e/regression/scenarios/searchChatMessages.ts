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
  sendChatMarker
} from '../helpers/chat'
import type { RegressionApp } from '../RegressionApp'

export async function searchChatMessages(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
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
  const providerId = `regression-search-${Date.now()}`
  const topicName = app.resourceName('Search messages')
  const assistantName = app.resourceName('Search messages assistant')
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
            name: 'Search messages mock',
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
    const uniqueModelId = createUniqueModelId(providerId, server.modelId)
    const agent = await createRegressionAgent(page, { name: assistantName, model: uniqueModelId })
    assistantId = agent.id
    const session = await createRegressionSession(page, {
      agentId: assistantId,
      name: topicName,
      model: uniqueModelId
    })
    const topicId = session.id

    await page.reload()
    const { view: chat } = await openRegressionSessionInSidebar(page, {
      agentName: assistantName,
      sessionId: topicId,
      sessionName: topicName
    })
    await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(server.modelId)
    // Mock supplies deterministic content; all search behavior is exercised in the real application.
    const answerIds: string[] = []
    for (let index = 0; index < 10; index++) {
      const prompt = index === 1 ? 'MP38 user canary-seven question' : `MP38 question ${index}`
      const marker = index === 1 || index === 4 ? 'canary-seven' : `filler-${index}`
      const answer =
        `MP38 reply ${index}: ${marker}.\n\n` +
        Array.from(
          { length: 5 },
          (_, paragraph) =>
            `History paragraph ${index}.${paragraph}: sufficient conversation content to exercise scrolling and offscreen message navigation.`
        ).join('\n\n')
      const [id] = await Promise.all([
        sendChatMarker(page, prompt, answer, true, topicId),
        (async () => {
          const request = await server.nextRequest()
          expect(request.body.model).toBe(server.modelId)
          request.complete(answer)
        })()
      ])
      answerIds.push(id)
    }
    const scroller = chat.locator('[data-message-virtual-list-scroller]:visible')
    await expect(scroller).toHaveCount(1)
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(1000)
    const originalScrollTop = await scroller.evaluate((element) => element.scrollTop)
    const target = chat.locator(`[data-ui~="chat.message"][data-message-id="${answerIds[1]}"]`)
    await expect(target).not.toBeInViewport()

    await page.keyboard.press('ControlOrMeta+f')
    const input = page.getByRole('textbox', { name: 'Search', exact: true })
    await expect(input).toBeVisible()
    const bar = input.locator('..').locator('..')
    await input.fill('canary')
    await expect(bar).toContainText('0/2')
    await bar.getByRole('button', { name: 'Next', exact: true }).click()
    await expect(bar).toContainText('1/2')
    await expect(target).toBeInViewport()
    await expect(target).toContainText('canary-seven')
    const currentHighlight = () =>
      page.evaluate(() => {
        const highlights = (CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights
        return Array.from(highlights.get('message-search-current') ?? []).map((range) => {
          const node = range.startContainer.parentElement
          const rect = range.getBoundingClientRect()
          const scroller = node?.closest('[data-message-virtual-list-scroller]')
          const bounds = scroller?.getBoundingClientRect()
          return {
            text: range.toString(),
            messageId: node?.closest('[data-message-id]')?.getAttribute('data-message-id'),
            inViewport: Boolean(bounds && rect.top >= bounds.top && rect.bottom <= bounds.bottom)
          }
        })
      })
    await expect.poll(currentHighlight).toEqual([{ text: 'canary', messageId: answerIds[1], inViewport: true }])
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeLessThan(originalScrollTop - 500)
    await attachScreenshot('MP-38 search match highlighted and scrolled into view')

    const includeUser = bar.getByRole('button', { name: 'Include Your Questions', exact: true })
    await expect(includeUser).toHaveAttribute('aria-pressed', 'false')
    await includeUser.click()
    await expect(includeUser).toHaveAttribute('aria-pressed', 'true')
    await expect(bar).toContainText('0/3')
    await attachScreenshot('MP-38 search count and user-question toggle')

    await input.fill('mp38-no-such-word-9081726354')
    await expect(bar).toContainText('0/0')
    await expect(bar.getByRole('button', { name: 'Next', exact: true })).toBeDisabled()
    await expect(bar.getByRole('button', { name: 'Previous', exact: true })).toBeDisabled()
    await expect(bar.locator('[role="progressbar"], [aria-busy="true"], .animate-spin')).toHaveCount(0)
    await expect.poll(currentHighlight).toEqual([])
    await attachScreenshot('MP-38 no results empty state')

    await bar.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(input).toBeHidden()
    await expect(target, 'Closing search must keep the located conversation content visible').toBeInViewport()
    await expect.poll(currentHighlight).toEqual([])
    await attachScreenshot('MP-38 conversation after closing search')
  } finally {
    await server.close()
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
    if (assistantId) await deleteRegressionAgentPermanently(page, assistantId)
  }
}
