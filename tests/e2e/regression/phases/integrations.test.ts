import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { McpServerSchemas } from '@shared/data/api/schemas/mcpServers'
import { createUniqueModelId } from '@shared/data/types/model'

import { caseDefinition } from '../../../../scripts/e2e/regression/cases'
import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import type { AgentSessionMessageEntity } from '../../../../src/shared/data/api/schemas/agentSessionMessages'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { expect, test } from '../fixture'
import { builtinAssistantAgent, startNewAgentTask } from '../helpers/agents'
import {
  createRegressionAgent,
  createRegressionSession,
  deleteRegressionAgentPermanently,
  findAgentGroupHeader,
  openRegressionSessionInSidebar,
  sendChatMarker
} from '../helpers/chat'
import { ensureCustomChatProvider, selectVisibleModel } from '../helpers/models'
import { dismissOnboarding, openLaunchpadApp, selectSidebarApp } from '../helpers/navigation'
import { openMcpServers, openSkillsLibrary } from '../helpers/settings'
import { skillChatTrigger } from '../scenarios/skillChatTrigger'
import { toolSettings } from '../scenarios/toolSettings'

async function openSkillsPanel(page: Parameters<typeof selectSidebarApp>[0]): Promise<void> {
  const direct = page.locator('[data-ui~="chat.composer"]:visible').getByRole('button', { name: 'Skills', exact: true })
  await expect(direct).toBeVisible({ timeout: 30_000 })
  const manageSkills = page.getByText('Manage skills', { exact: true })
  await expect
    .poll(
      async () => {
        if (await manageSkills.isVisible().catch(() => false)) return true
        await direct.click()
        return manageSkills
          .waitFor({ state: 'visible', timeout: 2_000 })
          .then(() => true)
          .catch(() => false)
      },
      { timeout: 10_000 }
    )
    .toBe(true)
}

test(...caseDefinition('MCP-01'), async ({ app, mainWindow: page }, testInfo) => {
  const management = await openMcpServers(page)
  const servers = await page.evaluate(() =>
    window.api.dataApi.request({
      id: 'regression-mcp-servers',
      method: 'GET',
      path: '/mcp-servers',
      params: { limit: 200 }
    })
  )
  expect(servers.status).toBe(200)
  const existing = (servers.data as McpServerSchemas['/mcp-servers']['GET']['response']).items
  if (!existing.some(({ name }) => name === 'everything')) {
    await management.getByRole('button', { name: 'Add', exact: true }).click()
    await page.getByRole('menuitem', { name: /^Add custom MCP server\b/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Add custom MCP server', exact: true })
    await dialog.locator('input[name="name"]').fill('everything')
    await dialog.getByLabel('Command*').fill('npx')
    await dialog.getByLabel('Arguments').fill('-y\n@modelcontextprotocol/server-everything@1.0.0')
    await dialog.getByRole('button', { name: 'Add', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
  } else {
    await management.locator('[data-slot="mcp-server-row"]').getByText('everything', { exact: true }).click()
  }
  await expect(management.getByRole('button', { name: 'Back', exact: true })).toBeVisible()
  const enabled = management.getByRole('switch').first()
  if ((await enabled.getAttribute('aria-checked')) !== 'true') await enabled.click()
  await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout: 2 * 60_000 })
  await page.getByRole('radio', { name: /Tools/ }).click()
  await expect(page.getByText('get-sum', { exact: true })).toBeVisible()
  await expect(page.getByText('echo', { exact: true })).toBeVisible()
  await selectSidebarApp(page, 'Work')

  const originalNaming = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
  const model = await startMockChatServer()
  const providerId = `mcp01-${Date.now()}`
  const assistantName = app.resourceName(`Everything assistant ${Date.now()}`)
  let assistantId: string | undefined
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Scripted loopback model requests a real Everything MCP get-sum execution; real UI binding, tool result persistence and restart. Does not validate external model quality.'
  })
  try {
    const topicName = app.resourceName(`Everything sum ${Date.now()}`)
    const setup = await page.evaluate(
      async ({ providerId, modelId, baseUrl }) => {
        await window.api.preference.set('topic.naming.enabled', false)
        const provider = await window.api.dataApi.request({
          id: 'mcp01-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'Everything scripted model',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mcp01-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const models = await window.api.dataApi.request({
          id: 'mcp01-model',
          method: 'POST',
          path: '/models',
          body: [
            {
              providerId,
              modelId,
              endpointTypes: ['openai-chat-completions'],
              capabilities: ['function-call'],
              contextWindow: 128000
            }
          ]
        })
        return { provider, enabled, models }
      },
      {
        providerId,
        modelId: model.modelId,
        baseUrl: model.baseUrl
      }
    )
    expect(setup.provider.status).toBe(201)
    expect(setup.enabled.status).toBe(200)
    expect(setup.models.status).toBe(201)
    const uniqueModelId = createUniqueModelId(providerId, model.modelId)
    const agent = await createRegressionAgent(page, { name: assistantName, model: uniqueModelId })
    assistantId = agent.id
    const session = await createRegressionSession(page, {
      agentId: assistantId,
      name: topicName,
      model: uniqueModelId
    })
    const sessionId = session.id
    await page.reload()
    const { view: chat } = await openRegressionSessionInSidebar(page, {
      agentName: assistantName,
      sessionId,
      sessionName: topicName
    })
    const group = findAgentGroupHeader(chat, assistantName)
    await group.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Edit Agent', exact: true }).click()
    const assistantSettings = page.getByRole('dialog', { name: 'Edit Agent', exact: true })
    await assistantSettings.getByRole('radio', { name: 'Manual', exact: true }).click()
    await assistantSettings.getByRole('button', { name: /^MCP servers:/ }).click()
    const mcp = page.getByRole('dialog', { name: 'MCP servers', exact: true })
    await mcp.getByRole('switch', { name: 'everything', exact: true }).setChecked(true)
    await mcp.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(mcp).toBeHidden()
    await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(model.modelId)
    const [messageId] = await Promise.all([
      sendChatMarker(
        page,
        'Call the everything MCP server get-sum tool with a=31415 and b=27182, then report its result.',
        '58597',
        false,
        sessionId
      ),
      (async () => {
        const request = await model.nextRequest()
        const tools = (request.body as { tools?: { function: { name: string } }[] }).tools ?? []
        const sum = tools.find(({ function: fn }) => /^mcp__.*__getSum(?:_|$)/.test(fn.name))
        expect(
          tools.map((tool) => tool.function.name),
          'The real Everything sum tool must be offered to the model'
        ).toEqual(expect.arrayContaining([expect.stringMatching(/^mcp__.*__getSum(?:_|$)/)]))
        request.completeToolCall({ id: 'everything-sum', name: sum!.function.name, arguments: { a: 31415, b: 27182 } })
        const followup = await model.nextRequest(30_000)
        expect(followup.body.messages.at(-1)).toMatchObject({
          role: 'tool',
          content: expect.stringMatching(/\b58597\b/)
        })
        followup.complete('58597')
      })()
    ])
    await expect
      .poll(
        () =>
          page.evaluate(
            async ({ sessionId, id }) => {
              const response = await window.api.dataApi.request({
                id: `regression-mcp-result-${Date.now()}`,
                method: 'GET',
                path: `/agent-sessions/${sessionId}/messages/${id}`
              })
              const message = response.data as AgentSessionMessageEntity | undefined
              if (message?.role !== 'assistant' || message.status !== 'success') return false
              return (
                message.data.parts?.some((part) => {
                  if (!(part.type === 'dynamic-tool' || part.type.startsWith('tool-'))) return false
                  if (!('state' in part) || part.state !== 'output-available') return false
                  const input = part.input as { a?: number; b?: number } | undefined
                  const output = part.output as
                    | {
                        isError?: boolean
                        metadata?: { type?: string; name?: string; serverName?: string }
                        content?: { type: string; text?: string }[]
                      }
                    | undefined
                  return (
                    input?.a === 31415 &&
                    input.b === 27182 &&
                    output?.isError !== true &&
                    output?.metadata?.type === 'mcp' &&
                    output.metadata.name === 'get-sum' &&
                    output.metadata.serverName === 'everything' &&
                    output.content?.some((item) => item.type === 'text' && /\b58597\b/.test(item.text ?? ''))
                  )
                }) ?? false
              )
            },
            { sessionId, id: messageId }
          ),
        { timeout: 30_000, message: 'This response must contain a successful everything/get-sum execution' }
      )
      .toBe(true)

    page = await app.restart('authenticated')
    await dismissOnboarding(page)
    const restartedManagement = await openMcpServers(page)
    await restartedManagement.locator('[data-slot="mcp-server-row"]').getByText('everything', { exact: true }).click()
    await expect(restartedManagement.getByRole('button', { name: 'Back', exact: true })).toBeVisible()
    const restartedEnabled = restartedManagement.getByRole('switch').first()
    if ((await restartedEnabled.getAttribute('aria-checked')) !== 'true') await restartedEnabled.click()
    await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout: 2 * 60_000 })
    const screenshot = testInfo.outputPath('MCP-01 reconnected.png')
    await writeFile(screenshot, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach('MCP-01 reconnected', { path: screenshot, contentType: 'image/png' })
  } finally {
    await model.close()
    if (assistantId) await deleteRegressionAgentPermanently(page, assistantId)
    const restored = await page.evaluate(
      async ({ providerId, originalNaming }) => {
        await window.api.preference.set('topic.naming.enabled', originalNaming)
        return window.api.dataApi.request({
          id: 'mcp01-remove-provider',
          method: 'DELETE',
          path: `/providers/${providerId}`
        })
      },
      { providerId, originalNaming }
    )
    expect(restored.status).toBe(204)
  }
})

test(...caseDefinition('A-02'), async ({ app, mainWindow: page }) => {
  const providerId = await ensureCustomChatProvider(app, page)
  const library = await openSkillsLibrary(page)
  const installedSkill = library.getByRole('heading', { name: 'cherry-regression-fixture', exact: true })
  if (!(await installedSkill.isVisible().catch(() => false))) {
    await library.getByRole('button', { name: 'Add', exact: true }).click()
    await page.getByRole('menuitem', { name: /^Install from link or file\b/ }).click()
    const importDialog = page.getByTestId('install-extension-dialog')
    await importDialog.getByRole('tab', { name: 'Local Folder', exact: true }).click()
    await importDialog
      .getByRole('textbox', { name: 'Local Folder', exact: true })
      .fill(join(app.paths.fixtures, 'cherry-regression-fixture'))
    await importDialog.getByRole('button', { name: 'Preview', exact: true }).click()
    await importDialog.getByRole('button', { name: 'Install', exact: true }).click()
    await expect(importDialog).toBeHidden({ timeout: 60_000 })
  }
  await expect(installedSkill).toBeVisible()

  page = await app.restart('authenticated')
  await dismissOnboarding(page)
  await openLaunchpadApp(page, 'Unified Gateway')
  const startGateway = page.getByRole('button', { name: 'Start', exact: true })
  const stopGateway = page.getByRole('button', { name: 'Stop', exact: true })
  await expect(startGateway.or(stopGateway)).toBeVisible()
  if (await startGateway.isVisible()) await startGateway.click()
  await expect(stopGateway).toBeVisible({ timeout: 30_000 })
  const assistant = await builtinAssistantAgent(page)
  await startNewAgentTask(page, assistant.name)
  const agentView = page.locator('[data-ui~="agent.view"]:visible')
  await agentView
    .getByRole('button', { name: 'Select Model', exact: true })
    .or(agentView.locator('button[data-composer-model-picker], button:has(span[title*=" | "])'))
    .first()
    .click()
  await selectVisibleModel(page, app.config.customProvider.chatModel, providerId)
  await openSkillsPanel(page)
  await page.getByText('Manage skills', { exact: true }).click()
  const skillSwitch = page.getByRole('switch', { name: 'cherry-regression-fixture', exact: true })
  if ((await skillSwitch.getAttribute('aria-checked')) !== 'true') await skillSwitch.click()
  await page.getByRole('button', { name: 'Close', exact: true }).click()

  const composer = page.locator('[data-ui~="chat.composer"]:visible [contenteditable="true"]').first()
  await composer.fill('')
  await openSkillsPanel(page)
  await composer.pressSequentially('cherry-regression-fixture')
  await page.getByTestId('quick-panel').getByText('cherry-regression-fixture', { exact: true }).click()
  await expect(composer.locator('[data-composer-token-kind="skill"]')).toHaveCount(1)
  await composer.press('End')
  await composer.pressSequentially(
    ' Using the selected local skill reference, quote the Validation label field from its fixture catalog.'
  )
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  const response = agentView
    .locator('[data-ui~="chat.message"]')
    .filter({ has: page.locator('.message-assistant') })
    .last()
  const answer = response
    .getByText('SKILL_IMPORT_PASS')
    .and(response.locator(':not([data-ui~="part:message-reasoning"] *)'))
    .last()
  await expect(answer).toBeVisible({ timeout: 5 * 60_000 })
  await expect(response.getByTestId('completed-process-trigger')).toBeVisible()
})

test(...caseDefinition('MP-139'), async ({ app, mainWindow: page }, testInfo) => {
  await toolSettings(app, page, testInfo)
})

test(...caseDefinition('MP-138'), async ({ app, mainWindow: page }, testInfo) => {
  await skillChatTrigger(app, page, testInfo)
})
