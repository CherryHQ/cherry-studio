import { randomUUID } from 'node:crypto'

import type { Page } from '@playwright/test'

import { AgentEntitySchema, ScheduledTaskEntitySchema } from '../../../src/shared/data/api/schemas/agents'
import { AgentSessionEntitySchema } from '../../../src/shared/data/api/schemas/agentSessions'
import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { type MockChatRequest, type MockChatServer, startMockChatServer } from '../../helpers/http/mockChatServer'
import { openConversationListOptions, openLaunchpadApp, selectSidebarApp } from '../regression/helpers/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

// A real `pi-durable` Agent, scheduler and session read model against a loopback scripted provider: linking a
// conversation to a task changes what Work lists, and a run's report opens inside Scheduled tasks.

const lastUserText = (request: MockChatRequest) =>
  JSON.stringify(request.body.messages.findLast((message) => (message as { role?: string }).role === 'user') ?? '')

/** Completes the model request whose latest user input carries `marker` with `reply`; other requests get an ack. */
async function answer(server: MockChatServer, marker: string, reply: string, timeout = 60_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const request = await server.nextRequest(Math.max(1, deadline - Date.now()))
    if (lastUserText(request).includes(marker)) {
      request.complete(reply)
      return
    }
    request.complete('Background request complete')
  }
  throw new Error(`No model request carried ${marker}`)
}

async function createConversation(page: Page, agentId: string, name: string) {
  const response = await page.evaluate(
    ({ agentId, name }) =>
      window.api.dataApi.request({
        id: name,
        method: 'POST',
        path: '/agent-sessions',
        body: { agentId, name, workspace: { type: 'system' } }
      }),
    { agentId, name }
  )
  expect(response.status).toBe(201)
  return AgentSessionEntitySchema.parse(response.data)
}

test('an unbound scheduled conversation is filterable in Work and its run report opens in place', async ({
  mainWindow: page
}, testInfo) => {
  test.setTimeout(240_000)
  const server = await startMockChatServer()
  const suffix = randomUUID().slice(0, 8)
  const providerId = `scheduled-visibility-smoke-${suffix}`
  const agentName = `Scheduled visibility agent ${suffix}`
  const controlName = `Unlinked conversation ${suffix}`
  const linkedName = `Linked conversation ${suffix}`
  const taskName = `Release digest ${suffix}`
  const runPrompt = `Summarize the release notes for ${suffix} and report the top item.`
  const summary = `Summary ready ${suffix}`
  const report = `REPORT_${suffix}`
  const relayReply = `Relayed report ${suffix}`
  const followUp = `What should we do next about ${suffix}?`
  const followUpReply = `Follow-up answer ${suffix}`
  let agentId: string | undefined
  let taskId: string | undefined

  try {
    await page.waitForFunction(() => Boolean(window.api?.preference))
    await page.evaluate(async (policy) => {
      await window.api.preference.set('app.privacy.policy_version', policy)
      await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
      await window.api.preference.set('app.language', 'en-US')
      // Only this scenario's turns may reach the scripted provider.
      await window.api.preference.set('topic.naming.enabled', false)
      await window.api.preference.set('agent.input.suggestions.enabled', false)
    }, LATEST_PRIVACY_POLICY_VERSION)
    const statuses = await page.evaluate(
      async ({ providerId, baseUrl, modelId }) => {
        const created = await window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'Scheduled visibility mock',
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
        const model = await window.api.dataApi.request({
          id: `${providerId}-model`,
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        return [created.status, enabled.status, model.status]
      },
      { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
    )
    expect(statuses).toEqual([201, 200, 201])
    const agentCreated = await page.evaluate(
      ({ name, model }) =>
        window.api.ipcApi.request('ai.agent.create', {
          type: 'pi-durable',
          name,
          model,
          instructions: 'Answer briefly without using tools.'
        }),
      { name: agentName, model: createUniqueModelId(providerId, server.modelId) }
    )
    expect(agentCreated).toMatchObject({ ok: true })
    const agent = AgentEntitySchema.parse((agentCreated as { data: unknown }).data)
    agentId = agent.id
    // The unlinked sibling keeps the Agent's group expanded, so a missing row can only mean "filtered out".
    await createConversation(page, agent.id, controlName)
    const linked = await createConversation(page, agent.id, linkedName)

    // AC1: Work lists both ordinary conversations by default.
    await page.reload()
    await selectSidebarApp(page, 'Work')
    const view = uiLocator(page, 'agent.view').filter({ visible: true }).first()
    const sessions = view.getByTestId('resource-list-session')
    const agentHeader = sessions.getByRole('button', { name: agentName, exact: true })
    await expect(agentHeader).toBeVisible()
    const expand = agentHeader.locator('..').getByRole('button', { name: 'Expand', exact: true })
    if (await expand.count()) {
      await agentHeader.hover()
      await expand.click()
    }
    const controlRow = sessions.getByText(controlName, { exact: true }).first()
    const linkedRow = sessions.getByText(linkedName, { exact: true }).first()
    await expect(controlRow).toBeVisible()
    await expect(linkedRow).toBeVisible()

    // A bound conversation stays in Work and receives the scheduled report.
    const taskCreated = await page.evaluate(
      ({ agentId, name, prompt, sessionId }) =>
        window.api.ipcApi.request('ai.agent.task.create', {
          agentId,
          name,
          prompt,
          trigger: { kind: 'interval', ms: 86_400_000 },
          workspace: { type: 'system' },
          reuseSession: true,
          reuseSessionId: sessionId
        }),
      { agentId: agent.id, name: taskName, prompt: runPrompt, sessionId: linked.id }
    )
    expect(taskCreated).toMatchObject({ ok: true })
    const task = ScheduledTaskEntitySchema.parse((taskCreated as { data: unknown }).data)
    taskId = task.id
    expect(task.reuseSessionId).toBe(linked.id)
    await expect(linkedRow).toBeVisible()
    await expect(controlRow).toBeVisible()

    // AC2: run the task once and open the run's report from the task page.
    await openLaunchpadApp(page, 'Scheduled Tasks')
    const addTask = page.getByRole('button', { name: 'Add scheduled task', exact: true })
    await expect(page.getByRole('heading', { name: 'Recent runs', exact: true })).toBeVisible({ timeout: 30_000 })
    const showSidebar = page.getByRole('button', { name: 'Show Sidebar', exact: true }).filter({ visible: true })
    if (await showSidebar.isVisible()) await showSidebar.click()
    await expect(addTask).toBeVisible()
    const taskCard = page
      .getByRole('region', { name: 'Active', exact: true })
      .getByRole('button')
      .filter({ hasText: taskName })
    await taskCard.click()
    await expect(page.getByRole('heading', { name: taskName, exact: true })).toBeVisible()
    const tabs = page.locator('[data-ui~="app.tab-bar"] button[data-tab-id]')
    const activeTab = page.locator('[data-ui~="app.tab-bar"] button[data-tab-id][data-active="true"]')
    const tabCount = await tabs.count()
    const activeTabId = await activeTab.getAttribute('data-tab-id')
    await page.getByRole('button', { name: 'Run now', exact: true }).click()
    await answer(server, runPrompt, JSON.stringify({ summary, report }))
    // The report is delivered to the linked conversation, whose Agent relays it in a second turn.
    await answer(server, report, relayReply)
    const runRow = page.getByRole('button', { name: /View in session/ }).filter({ hasText: summary })
    await expect(runRow).toContainText('Completed', { timeout: 30_000 })
    await runRow.click()
    const back = page.getByRole('button', { name: 'Back', exact: true })
    const conversation = page.locator('[data-ui~="part:conversation-main"]:visible').filter({ has: back })
    await expect(conversation.getByRole('button', { name: 'Back', exact: true })).toBeVisible()
    await expect(conversation.getByRole('heading', { name: taskName, exact: true })).toBeVisible()
    await expect(conversation.getByTestId('scheduled-run-report-marker')).toBeVisible()
    await expect(conversation.locator('[data-ui~="chat.message"]').getByText(relayReply, { exact: true })).toBeVisible({
      timeout: 30_000
    })
    const composer = conversation.locator('[data-ui~="chat.composer"]').filter({ visible: true }).first()
    const editor = composer.locator('[data-ui~="part:composer-input"] [contenteditable="true"]').first()
    await expect(editor).toBeEditable()
    // In place: the run list is covered, and the page, its pane and its tab are unchanged.
    await expect(runRow).toBeHidden()
    await expect(addTask).toBeVisible()
    await expect(uiLocator(page, 'agent.view').filter({ visible: true })).toHaveCount(0)
    await expect(tabs).toHaveCount(tabCount)
    await expect(activeTab).toHaveAttribute('data-tab-id', activeTabId!)
    const screenshot = testInfo.outputPath('scheduled-report-in-place.png')
    await page.screenshot({ path: screenshot })
    await testInfo.attach('scheduled-report-in-place', { path: screenshot, contentType: 'image/png' })

    // The embedded conversation is live: a follow-up reply arrives without leaving the page.
    const send = composer.getByRole('button', { name: 'Send', exact: true })
    await editor.fill(followUp)
    await expect(send).toBeEnabled()
    await send.click()
    await answer(server, followUp, followUpReply)
    await expect(
      conversation.locator('[data-ui~="chat.message"]').getByText(followUpReply, { exact: true })
    ).toBeVisible({ timeout: 30_000 })
    await expect(activeTab).toHaveAttribute('data-tab-id', activeTabId!)

    // Back returns to the task's run list.
    await conversation.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(runRow).toBeVisible()
    await expect(conversation).toHaveCount(0)
    await expect(addTask).toBeVisible()
    await expect(tabs).toHaveCount(tabCount)

    // Disconnect the task after delivery. The run relationship remains available to the filter.
    const unbound = await page.evaluate(
      ({ agentId, taskId }) =>
        window.api.ipcApi.request('ai.agent.task.update', {
          agentId,
          taskId,
          patch: { reuseSession: false }
        }),
      { agentId: agent.id, taskId: task.id }
    )
    expect(unbound).toMatchObject({ ok: true, data: { reuseSession: false, reuseSessionId: null } })
    const stored = await page.evaluate(
      (sessionId) =>
        window.api.dataApi.request({
          id: 'scheduled-visibility-session',
          method: 'GET',
          path: `/agent-sessions/${sessionId}`
        }),
      linked.id
    )
    expect(stored.status).toBe(200)
    expect(AgentSessionEntitySchema.parse(stored.data).linkedSource).toBe('scheduled')

    await selectSidebarApp(page, 'Work')
    await expect(linkedRow).toBeHidden({ timeout: 15_000 })
    await expect(controlRow).toBeVisible()

    // The Filters submenu is the way back: turning "Scheduled Tasks" on lists the linked conversation again.
    await openConversationListOptions(view)
    await page.getByRole('menuitem', { name: /^Filters\b/ }).press('ArrowRight')
    const scheduledFilter = page.getByRole('menuitemcheckbox', { name: 'Scheduled Tasks', exact: true })
    await expect(scheduledFilter).toHaveAttribute('aria-checked', 'false')
    await scheduledFilter.click()
    await expect(linkedRow).toBeVisible()
    await expect(controlRow).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(view.getByRole('button', { name: 'List options', exact: true })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  } finally {
    try {
      try {
        if (taskId) {
          const deleted = await page.evaluate(
            ({ agentId, taskId }) => window.api.ipcApi.request('ai.agent.task.delete', { agentId, taskId }),
            { agentId: agentId!, taskId }
          )
          expect(deleted).toMatchObject({ ok: true })
        }
      } finally {
        if (agentId) {
          const deleted = await page.evaluate(
            (agentId) => window.api.ipcApi.request('ai.agent.delete_permanently', { agentId, deleteSessions: true }),
            agentId
          )
          expect(deleted).toMatchObject({ ok: true, data: { deleted: true } })
        }
      }
    } finally {
      try {
        const deleted = await page.evaluate(
          (providerId) =>
            window.api.dataApi.request({
              id: `${providerId}-cleanup`,
              method: 'DELETE',
              path: `/providers/${providerId}`
            }),
          providerId
        )
        expect([200, 204, 404]).toContain(deleted.status)
      } finally {
        await server.close()
      }
    }
  }
})
