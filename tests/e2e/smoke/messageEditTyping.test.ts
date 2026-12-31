import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { startMockChatServer } from '../../helpers/http/mockChatServer'
import { expect, test } from './fixtures/electron.fixture'
import {
  deleteSmokeAgentPermanently,
  listSmokeSessionMessages,
  openAgentSessionRoute,
  seedAgentConversation
} from './utils/agentConversation'

test('typing immediately after editing a message preserves every character', async ({ mainWindow: page }) => {
  const original = 'Original prompt for issue 23288.'
  const providerId = `edit-typing-${Date.now()}`
  const server = await startMockChatServer()
  let agentId: string | undefined

  try {
    await page.evaluate(async (policyVersion) => {
      await window.api.preference.setMultiple({
        'app.language': 'en-US',
        'app.onboarding.provider_setup.status': 'skipped',
        'app.privacy.policy_version': policyVersion,
        'topic.naming.enabled': false
      })
    }, LATEST_PRIVACY_POLICY_VERSION)

    const modelId = createUniqueModelId(providerId, server.modelId)
    const setupStatuses = await page.evaluate(
      async ({ providerId, baseUrl, modelId }) => {
        const created = await window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'Edit typing mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: `${providerId}-enable`,
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const models = await window.api.dataApi.request({
          id: `${providerId}-model`,
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        return [created.status, enabled.status, models.status]
      },
      { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
    )
    expect(setupStatuses).toEqual([201, 200, 201])

    const seeded = await seedAgentConversation(page, {
      agent: { name: 'Edit typing agent' },
      conversations: [
        {
          name: 'Edit typing session',
          activeSourceId: 'm1',
          messages: [
            { sourceId: 'm0', role: 'user', parts: [{ type: 'text', text: original }] },
            {
              sourceId: 'm1',
              parentSourceId: 'm0',
              role: 'assistant',
              parts: [
                { type: 'reasoning', text: 'Reasoning for the reply.' },
                { type: 'text', text: 'Initial reply for issue 23288.' }
              ]
            }
          ]
        }
      ]
    })
    agentId = seeded.agentId
    const sessionId = seeded.sessionIds[0]

    const bound = await page.evaluate(
      ({ id, model }) =>
        window.api.dataApi.request({
          id: `bind-${id}`,
          method: 'PATCH',
          path: `/agents/${id}`,
          body: { model }
        }),
      { id: agentId, model: modelId }
    )
    expect(bound.status).toBe(200)

    await page.reload()
    await page.waitForSelector('#root')
    await openAgentSessionRoute(page, sessionId)
    await page.bringToFront()

    const editor = page
      .locator('[data-ui~="part:composer-input"] [contenteditable="true"]')
      .filter({ visible: true })
      .first()
    await expect(editor).toBeVisible()

    const message = page.locator('[data-ui~="chat.message"]').filter({ hasText: original }).first()
    await expect(message).toBeVisible()
    await message.hover()
    await message.getByRole('button', { name: 'Edit and resend', exact: true }).click()

    await page.locator(':focus').pressSequentially('QQQ 111', { delay: 25 })
    const firstText = `${original}QQQ 111`
    await expect.poll(async () => await editor.textContent()).toBe(firstText)
    await expect(editor).toBeEditable()
    expect(
      await editor.evaluate((element) => {
        const selection = window.getSelection()
        if (!selection?.isCollapsed || !selection.anchorNode || !element.contains(selection.anchorNode)) return false
        const afterCaret = document.createRange()
        afterCaret.setStart(selection.anchorNode, selection.anchorOffset)
        afterCaret.setEnd(element, element.childNodes.length)
        return afterCaret.toString().length === 0 && element.contains(document.activeElement)
      })
    ).toBe(true)

    const marker = '  mark-23288  9087  '
    await page.locator(':focus').pressSequentially(marker, { delay: 25 })
    const expected = firstText + marker
    await expect.poll(async () => await editor.textContent()).toBe(expected)

    const saveAndResend = page
      .locator('[data-ui~="chat.composer"]')
      .filter({ visible: true })
      .first()
      .getByRole('button', { name: 'Save and resend', exact: true })
    await expect(saveAndResend, 'The edit save path is the shared composer submit control').toHaveAttribute(
      'aria-disabled',
      'false'
    )
    await saveAndResend.click()

    await page
      .getByRole('dialog', { name: 'Save and resend', exact: true })
      .getByRole('button', { name: 'Save and resend', exact: true })
      .click()

    const deadline = Date.now() + 30_000
    let matched = false
    while (!matched && Date.now() < deadline) {
      const request = await server.nextRequest(Math.max(1, deadline - Date.now()))
      matched =
        request.body.model === server.modelId &&
        request.body.messages.some((item) => JSON.stringify(item).includes(expected))
      request.complete(matched ? 'Edited reply complete' : 'Background request complete')
    }
    expect(matched).toBe(true)

    await expect
      .poll(async () => {
        const listed = await listSmokeSessionMessages(page, sessionId)
        return listed.items.some(
          (item) =>
            item.role === 'user' &&
            item.data.parts
              .filter((part) => part.type === 'text')
              .map((part) => part.text ?? '')
              .join('') === expected
        )
      })
      .toBe(true)
    await expect(page.getByRole('button', { name: 'Cancel editing', exact: true })).toHaveCount(0)
  } finally {
    if (agentId) await deleteSmokeAgentPermanently(page, agentId).catch(() => {})
    await server.close()
  }
})
