import { writeFile } from 'node:fs/promises'

import { AgentEntitySchema } from '@shared/data/api/schemas/agents'
import { AgentSessionMessageEntitySchema } from '@shared/data/api/schemas/agentSessionMessages'
import { createUniqueModelId } from '@shared/data/types/model'

import { caseDefinition } from '../../../../scripts/e2e/regression/cases'
import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { expect, test } from '../fixture'
import {
  createRegressionAgent,
  createRegressionSession,
  deleteRegressionAgentPermanently,
  deleteRegressionSessionsPermanently,
  findAgentGroupHeader
} from '../helpers/chat'
import { selectVisibleModel } from '../helpers/models'
import { selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import { switchConversationModel } from '../scenarios/switchConversationModel'

test(...caseDefinition('MP-22'), async ({ app, mainWindow }, testInfo) => {
  let page = mainWindow
  const suffix = Date.now()
  const providerId = `mp22-${suffix}`
  const modelId = createUniqueModelId(providerId, 'mp22-fixture')
  const names = ['QA assistant', 'Second assistant', 'Third assistant'].map((name) =>
    app.resourceName(`${name} ${suffix}`)
  )
  const renamed = app.resourceName(`Edited assistant ${suffix}`)
  const prompt = 'QA MP-22: explain answers in exactly three numbered steps.'
  const temporaryName = app.resourceName(`Temporary assistant ${suffix}`)
  const historyName = app.resourceName(`Retained history ${suffix}`)
  const historyText = `MP-22 historical message ${suffix}`
  const assistantIds: string[] = []
  const topicIds: string[] = []
  let agentId: string | undefined
  const preferences = await page.evaluate(async () => ({
    menu: await window.api.preference.get('menu.presentation_mode'),
    mode: await window.api.preference.get('agent.session.display_mode')
  }))
  const screenshot = async (name: string, target = page) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(target, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const headers = (target = page) =>
    target.locator(
      '[data-ui~="agent.view"]:visible div[class~="group/resource-list-group"]:not(:has(div[class~="group/resource-list-group"]))'
    )
  const row = (name: string, target = page) =>
    findAgentGroupHeader(target.locator('[data-ui~="agent.view"]:visible'), name)
  const menu = async (name: string, action: string, target = page) => {
    await row(name, target).click({ button: 'right' })
    await target.getByRole('menuitem', { name: action, exact: true }).click()
  }
  const archiveDialog = (target = page) =>
    target.getByRole('alertdialog').or(target.getByRole('dialog', { name: 'Archive', exact: true }))
  const openArchive = async (name: string, target = page) => {
    await menu(name, 'Archive', target)
    const dialog = archiveDialog(target)
    await expect(dialog).toBeVisible()
    return dialog
  }
  const readAssistant = async (id: string) => {
    const result = await page.evaluate(
      (id) => window.api.dataApi.request({ id: 'mp22-read', method: 'GET', path: `/agents/${id}` }),
      id
    )
    expect(result.status).toBe(200)
    return AgentEntitySchema.parse(result.data)
  }
  const addTopic = async (agentId: string, name: string) => {
    const session = await createRegressionSession(page, { agentId, name })
    topicIds.push(session.id)
    return session.id
  }

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'menu.presentation_mode': 'cherry',
        'agent.session.display_mode': 'agent'
      })
    )
    // Local persisted fixtures only: no external model or canned model response is used.
    const provider = await page.evaluate(
      (providerId) =>
        window.api.dataApi.request({
          id: 'mp22-provider',
          method: 'POST',
          path: '/providers',
          body: { providerId, name: 'MP-22 fixture' }
        }),
      providerId
    )
    expect(provider.status).toBe(201)
    const enabled = await page.evaluate(
      (providerId) =>
        window.api.dataApi.request({
          id: 'mp22-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        }),
      providerId
    )
    expect(enabled.status).toBe(200)
    const models = await page.evaluate(
      (providerId) =>
        window.api.dataApi.request({
          id: 'mp22-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId: 'mp22-fixture', endpointTypes: ['openai-chat-completions'] }]
        }),
      providerId
    )
    expect(models.status).toBe(201)
    for (const name of names) {
      const agent = await createRegressionAgent(page, { name, model: modelId })
      assistantIds.push(agent.id)
      await addTopic(agent.id, `${name} topic`)
    }
    const createdArchiveAgent = await createRegressionAgent(page, {
      name: app.resourceName(`Archive agent ${suffix}`),
      model: modelId
    })
    agentId = createdArchiveAgent.id
    await createRegressionSession(page, {
      agentId,
      name: 'MP-22 archive session',
      model: modelId
    })
    for (const id of [...assistantIds].reverse()) {
      const ordered = await page.evaluate(
        (id) =>
          window.api.dataApi.request({
            id: 'mp22-initial-order',
            method: 'PATCH',
            path: `/agents/${id}/order`,
            body: { position: 'first' }
          }),
        id
      )
      expect(ordered.status).toBe(200)
    }
    await page.reload()
    await selectSidebarApp(page, 'Work')
    await showConversationSidebar(page.locator('[data-ui~="agent.view"]:visible'))
    await expect(headers().first()).toContainText(names[0])
    await expect(headers().nth(1)).toContainText(names[1])

    await test.step('Edit name and prompt through the agent card', async () => {
      await menu(names[0], 'Edit Agent')
      const editor = page.getByRole('dialog')
      await editor.getByRole('textbox', { name: 'Name', exact: true }).fill(renamed)
      await editor.getByRole('button', { name: /^System Prompt:/ }).click()
      const editPrompt = editor.getByRole('button', { name: 'Edit', exact: true })
      if (await editPrompt.isVisible()) await editPrompt.click()
      await editor.locator('.cm-content[contenteditable="true"]').fill(prompt)
      await editor.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(editor).toBeHidden()
      await expect(row(renamed)).toBeVisible()
      await expect
        .poll(async () => {
          const saved = await readAssistant(assistantIds[0])
          return { name: saved.name, instructions: saved.instructions }
        })
        .toEqual({ name: renamed, instructions: prompt })
    })

    await test.step('Drag the second agent above the first, then pin the third', async () => {
      const first = row(renamed)
      const second = row(names[1])
      await expect(second).toBeVisible()
      const target = await first.boundingBox()
      const source = await second.boundingBox()
      if (!target || !source) throw new Error('Agent cards have no draggable layout')
      await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
      await page.mouse.down()
      await page.mouse.move(source.x + source.width / 2 + 12, source.y + source.height / 2, { steps: 5 })
      await page.mouse.move(target.x + target.width / 2, target.y + 2, { steps: 25 })
      await page.mouse.up()
      const order = async () =>
        (await headers().allTextContents())
          .filter((text) => [renamed, names[1]].some((name) => text.includes(name)))
          .map((text) => (text.includes(renamed) ? renamed : names[1]))
      await expect.poll(order).toEqual([names[1], renamed])
      await expect(headers().first()).toContainText(names[1])
      await menu(names[2], 'Pin Agent')
      await expect(headers().first()).toContainText(names[2])
      await screenshot('MP-22 edited reordered and pinned agents')
    })

    await test.step('Restart preserves agent edits and dragged order', async () => {
      page = await app.restart()
      await selectSidebarApp(page, 'Work')
      await showConversationSidebar(page.locator('[data-ui~="agent.view"]:visible'))
      const saved = await readAssistant(assistantIds[0])
      expect(saved.name).toBe(renamed)
      expect(saved.instructions).toBe(prompt)
      await expect(headers().first()).toContainText(names[2])
      const reordered = (await headers().allTextContents()).filter(
        (text) => text.includes(renamed) || text.includes(names[1])
      )
      expect(reordered[0]).toContain(names[1])
      expect(reordered[1]).toContain(renamed)
      await menu(renamed, 'Edit Agent')
      const editor = page.getByRole('dialog')
      await expect(editor.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(renamed)
      await editor.getByRole('button', { name: /^System Prompt:/ }).click()
      const editPrompt = editor.getByRole('button', { name: 'Edit', exact: true })
      if (await editPrompt.isVisible()) await editPrompt.click()
      await expect(editor.locator('.cm-content[contenteditable="true"]')).toHaveText(prompt)
      await editor.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(editor).toBeHidden()
    })

    await test.step('Create and archive a temporary agent while retaining its conversation', async () => {
      await page
        .locator('[data-ui~="agent.view"]:visible')
        .getByRole('button', { name: 'Add Agent', exact: true })
        .click()
      await page.getByRole('option', { name: 'New Agent', exact: true }).click()
      const wizard = page.getByRole('dialog', { name: 'New Agent', exact: true })
      await wizard.getByPlaceholder('Name your agent', { exact: true }).fill(temporaryName)
      await wizard.getByRole('button', { name: 'Manual create', exact: true }).click()
      await page.locator('[aria-label="Model"]').click()
      await selectVisibleModel(page, 'mp22-fixture', providerId)
      const nextButton = wizard.getByRole('button', { name: 'Next', exact: true })
      while (await nextButton.isVisible().catch(() => false)) await nextButton.click()
      await wizard.getByRole('button', { name: 'Create', exact: true }).click()
      await page.getByRole('button', { name: 'Start conversation', exact: true }).click()
      const listed = await page.evaluate(() =>
        window.api.dataApi.request({ id: 'mp22-list', method: 'GET', path: '/agents', params: { limit: 200 } })
      )
      expect(listed.status).toBe(200)
      const temporary = (listed.data as { items: { name?: string }[] }).items
        .filter((item) => item.name?.startsWith(temporaryName))
        .map((item) => AgentEntitySchema.parse(item))
        .find((item) => item.name === temporaryName)
      expect(temporary).toBeDefined()
      assistantIds.push(temporary!.id)
      const topicId = await addTopic(temporary!.id, historyName)
      const message = await page.evaluate(
        ({ sessionId, text }) =>
          window.api.dataApi.request({
            id: 'mp22-history',
            method: 'POST',
            path: `/agent-sessions/${sessionId}/messages`,
            body: { role: 'user', data: { parts: [{ type: 'text', text }] } }
          }),
        { sessionId: topicId, text: historyText }
      )
      expect(message.status).toBe(201)
      const originalMessage = AgentSessionMessageEntitySchema.parse(message.data)
      await page.reload()
      await selectSidebarApp(page, 'Work')
      await showConversationSidebar(page.locator('[data-ui~="agent.view"]:visible'))
      const dialog = await openArchive(temporaryName)
      await dialog.getByRole('checkbox', { name: 'Also archive related sessions', exact: true }).uncheck()
      await dialog.getByRole('button', { name: 'Archive', exact: true }).click()
      await expect(row(temporaryName)).toHaveCount(0)
      const unlinked = row('Unlinked Agent')
      await expect(unlinked).toBeVisible()
      await unlinked.hover()
      const expand = unlinked.getByRole('button', { name: 'Expand', exact: true })
      if (await expand.isVisible()) await expand.click()
      await page.getByTestId('agent-session-row').filter({ hasText: historyName }).click()
      await expect(page.locator('[data-ui~="chat.message"]').filter({ hasText: historyText })).toBeVisible()
      const preserved = await page.evaluate(
        ({ sessionId, id }) =>
          window.api.dataApi.request({
            id: 'mp22-preserved',
            method: 'GET',
            path: `/agent-sessions/${sessionId}/messages/${id}`
          }),
        { sessionId: topicId, id: originalMessage.id }
      )
      expect(preserved.status).toBe(200)
      expect(AgentSessionMessageEntitySchema.parse(preserved.data).data).toEqual(originalMessage.data)
      await screenshot('MP-22 deleted agent history in Unlinked Agent')
    })

    await test.step('Agent archive selection remains unchecked on every opening', async () => {
      await selectSidebarApp(page, 'Work')
      await showConversationSidebar(page.locator('[data-ui~="agent.view"]:visible'))
      const agentRow = row(`Archive agent ${suffix}`)
      for (let attempt = 0; attempt < 2; attempt++) {
        await agentRow.click({ button: 'right' })
        await page.getByRole('menuitem', { name: 'Archive', exact: true }).click()
        const dialog = archiveDialog()
        const checkbox = dialog.getByRole('checkbox', { name: 'Also archive related sessions', exact: true })
        await expect(checkbox).not.toBeChecked()
        await checkbox.check()
        await screenshot(`MP-22 agent archive opening ${attempt + 1}`)
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      }
      await agentRow.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Archive', exact: true }).click()
      await expect(archiveDialog().getByRole('checkbox')).not.toBeChecked()
      await archiveDialog().getByRole('button', { name: 'Archive', exact: true }).click()
      await expect(agentRow).toHaveCount(0)
    })
  } finally {
    await page.keyboard.press('Escape').catch(() => undefined)
    for (const id of [...assistantIds, ...(agentId ? [agentId] : [])]) {
      await deleteRegressionAgentPermanently(page, id)
    }
    if (topicIds.length > 0) await deleteRegressionSessionsPermanently(page, topicIds)
    await page.evaluate(
      async ({ providerId, preferences }) => {
        await window.api.dataApi.request({
          id: 'mp22-cleanup-provider',
          method: 'DELETE',
          path: `/providers/${providerId}`
        })
        await window.api.preference.setMultiple({
          'menu.presentation_mode': preferences.menu,
          'agent.session.display_mode': preferences.mode
        })
      },
      { providerId, preferences }
    )
  }
})

test(...caseDefinition('MP-26'), async ({ app, mainWindow }, testInfo) => {
  await switchConversationModel(app, mainWindow, testInfo)
})
