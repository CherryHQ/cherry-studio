import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { createUniqueModelId } from '@shared/data/types/model'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { chooseNativeFile } from '../../../../scripts/e2e/regression/systemAutomation'
import {
  createRegressionAgent,
  createRegressionSession,
  deleteRegressionAgentPermanently,
  openAttachmentPicker,
  openRegressionSessionInSidebar,
  submitChatMarker
} from '../helpers/chat'
import type { RegressionApp } from '../RegressionApp'

// Kept in sync with FIXTURE_MARKERS.attachmentPdf; importing fixtureFiles here breaks Playwright's loader.
const PDF_ATTACHMENT_MARKER = 'canary-seven'

export async function documentAttachments(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const providerId = `regression-mp31-${Date.now()}`
  const assistantName = app.resourceName('Document attachments assistant')
  const topicName = app.resourceName('Document attachments')
  const config = app.config.customProvider
  const previous = await page.evaluate(async () => ({
    naming: await window.api.preference.get('topic.naming.enabled'),
    menu: await window.api.preference.get('menu.presentation_mode')
  }))
  let assistantId: string | undefined
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({ 'topic.naming.enabled': false, 'menu.presentation_mode': 'cherry' })
    )
    const created = await page.evaluate(
      async ({ providerId, config }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp31-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP-31 real provider',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl: config.baseUrl } },
            apiKeys: [{ id: 'mp31-key', key: config.apiKey, isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp31-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const model = await window.api.dataApi.request({
          id: 'mp31-model',
          method: 'POST',
          path: '/models',
          body: [
            {
              providerId,
              modelId: config.chatModel,
              endpointTypes: ['openai-chat-completions'],
              inputModalities: ['text'],
              outputModalities: ['text']
            }
          ]
        })
        return [provider.status, enabled.status, model.status]
      },
      { providerId, config }
    )
    expect(created, 'MP-31 real chat provider and model must be available').toEqual([201, 200, 201])
    const agent = await createRegressionAgent(page, {
      name: assistantName,
      model: createUniqueModelId(providerId, config.chatModel)
    })
    assistantId = agent.id
    const session = await createRegressionSession(page, { agentId: agent.id, name: topicName })

    await page.reload()
    const { view: chat } = await openRegressionSessionInSidebar(page, {
      agentName: assistantName,
      sessionId: session.id,
      sessionName: topicName
    })
    // Since #27155 the compact composer trigger shows only the model name; the full
    // "model | provider" label lives in the trigger's title attribute.
    await expect(
      chat.getByRole('button', { name: 'Selected models', exact: true }),
      'MP-31 must use the real provider'
    ).toHaveAttribute('title', /MP-31 real provider/)
    const composer = chat.locator('[data-ui~="chat.composer"]')
    const editor = composer.locator('[contenteditable="true"]').first()
    const tokens = composer.locator('[data-composer-token-kind="file"]')
    const upload = async (name: string) => {
      try {
        await openAttachmentPicker(page, composer)
      } catch (error) {
        await screenshot('MP-31 attachment menu failure before cleanup')
        throw error
      }
      chooseNativeFile(app.record.platform, app.paths, app.fixturesPath('documents', name))
      await expect(tokens, `${name} must create exactly one composer attachment`).toHaveCount(1)
      await expect(tokens, `The composer attachment must show ${name}`).toContainText(name)
    }
    await upload('attachment-pages.pdf')
    await screenshot('MP-31 PDF attachment ready')
    // Chat attachment preview is not asserted because the composer wires no preview callback.
    await tokens.hover()
    await tokens.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(tokens, 'Removing the PDF must clear the composer attachment').toHaveCount(0)

    await editor.fill('这份 PDF 第二页的关键字是什么？')
    await upload('attachment-pages.pdf')
    await submitChatMarker(page, PDF_ATTACHMENT_MARKER, false)
    await screenshot('MP-31 PDF parsed answer')
    await expect(tokens, 'Sending the PDF must clear the composer attachment').toHaveCount(0)
    // The DOCX half of MP-31 stays uncovered: generating a .docx fixture through the `docx` package
    // breaks Playwright's module loader, and the suite ships no static .docx fixture.
  } finally {
    try {
      if (assistantId) {
        await deleteRegressionAgentPermanently(page, assistantId).catch(() => undefined)
      }
      await page.evaluate(
        async ({ providerId, previous }) => {
          await window.api.preference.setMultiple({
            'topic.naming.enabled': previous.naming,
            'menu.presentation_mode': previous.menu
          })
          await window.api.dataApi.request({ id: 'mp31-cleanup', method: 'DELETE', path: `/providers/${providerId}` })
        },
        { providerId, previous }
      )
    } catch {
      // Best-effort cleanup.
    }
  }
}
