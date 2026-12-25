import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { AgentEntitySchema } from '@shared/data/api/schemas/agents'
import type { AgentTaskRunListItem, ScheduledTaskEntity, TaskRunLogEntity } from '@shared/data/api/schemas/agents'
import { AgentSessionEntitySchema } from '@shared/data/api/schemas/agentSessions'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer, type MockChatRequest } from '../../../helpers/http/mockChatServer'
import { openLaunchpadApp, readActiveRoute } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

const RECENT_RUNS = 'Recent runs'
const SCHEDULED_TASKS = 'Scheduled Tasks'
/** The sr-only tail of a Recent runs row that has a conversation to open. */
const VIEW_IN_SESSION = /View in session$/

/**
 * MP-201: a completed run in Scheduled Tasks → Recent runs opens its report conversation in the
 * current tab.
 *
 * The row (its "View in session" control) used to send `navigation.focus_or_open_conversation`, which
 * opened `<task name> · <date>` in a second tab and left the tasks tab behind. Now the click navigates
 * the current tab to `/app/agents?sessionId=<report conversation>`: the tab count and the active tab id
 * stay, and the tab is retitled to the conversation. An already open conversation tab is activated
 * instead, and a pinned tasks tab keeps its page while the conversation opens in a new tab.
 * A loopback mock model plays the run (JSON summary and report) and the relay reply of the receiving Agent.
 */
export async function scheduledRunInPlaceOpen(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'A loopback mock chat server scripts the run reply (JSON summary and report) and the relay reply of the ' +
      'receiving Agent; the agent, scheduled task, run, report conversation, tab strip and navigation are real ' +
      'Electron UI, IPC and persisted data. The tab count is compared before and after each click rather than ' +
      'against a literal 1, because earlier cases of the phase may leave tabs open.'
  })
  const server = await startMockChatServer()
  const stamp = Date.now()
  const providerId = `mp201-${stamp}`
  const agentName = app.resourceName('Schedule Agent')
  const taskName = app.resourceName(`Inbox check ${stamp}`)
  const prompt = `Summarize the inbox (MP-201 run ${stamp}).`
  const summaryMarker = `MP201-SUMMARY-${stamp}`
  const reportMarker = `MP201-REPORT-${stamp}`
  const relayMarker = `MP201-RELAY-${stamp}`
  const menuMode = await page.evaluate(() => window.api.preference.get('menu.presentation_mode'))
  let task: ScheduledTaskEntity | undefined
  let agentId: string | undefined
  const caseTabs: string[] = []
  const strip = page.getByTestId('app-shell-tab-strip')
  const pinnedTabs = strip.locator('.shell-pinned-tabs')
  const tabIds = (scope: Locator = strip) =>
    scope
      .locator('[data-tab-id]')
      .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-tab-id') ?? ''))
  const activeTab = () => strip.locator('[data-tab-id][data-active="true"]').first()
  const activeTabId = async () => {
    const id = await activeTab().getAttribute('data-tab-id')
    if (!id) throw new Error('The active tab has no tab id')
    return id
  }
  const tabOf = (id: string) => strip.locator(`[data-tab-id="${id}"]`)
  const agentView = page.locator('[data-ui~="agent.view"]:visible')
  const recentHeading = page.getByRole('heading', { level: 1, name: RECENT_RUNS, exact: true })
  const runRow = () => page.getByRole('button', { name: VIEW_IN_SESSION }).filter({ hasText: taskName })
  /** Other turn types may query the model first; only the request carrying the marker is answered. */
  const requestContaining = async (marker: string, timeoutMs: number): Promise<MockChatRequest> => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`Timed out waiting for the chat request carrying "${marker}"`)
      const request = await server.nextRequest(remaining)
      if (JSON.stringify(request.body).includes(marker)) return request
    }
  }
  const openRoute = (path: string) =>
    page.evaluate((path) => window.api.ipcApi.request('navigation.open_route_in_main', { path }), path)
  const readLogs = async (): Promise<TaskRunLogEntity[]> => {
    const response = await page.evaluate(
      ({ agentId, id }) =>
        window.api.dataApi.request({
          id: 'mp201-logs',
          method: 'GET',
          path: `/agents/${agentId}/tasks/${id}/logs`
        }),
      { agentId: agentId!, id: task!.id }
    )
    expect(response.status).toBe(200)
    return (response.data as { items: TaskRunLogEntity[] }).items
  }
  /** The report conversation of the run: the report card naming the task and the Agent's relay reply. */
  const expectReportConversation = async () => {
    await expect(agentView).toHaveCount(1)
    await expect(agentView.getByTestId('scheduled-run-report-marker').filter({ hasText: taskName })).toHaveCount(1)
    await expect(agentView.getByText(relayMarker).filter({ visible: true }).last()).toBeVisible()
  }
  const menu = async (target: ReturnType<typeof tabOf>, action: string) => {
    await target.click({ button: 'right' })
    await page.getByRole('menuitem', { name: action, exact: true }).click()
  }
  try {
    await page.evaluate(() => window.api.preference.set('menu.presentation_mode', 'cherry'))
    await screenshot('MP-201 application before setup')
    const seeded = await page.evaluate(
      async ({ providerId, baseUrl, modelId }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp201-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP201 mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp201-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const model = await window.api.dataApi.request({
          id: 'mp201-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        return [provider.status, enabled.status, model.status]
      },
      { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
    )
    expect(seeded).toEqual([201, 200, 201])
    const agent = (await page.evaluate(
      ({ name, model }) =>
        window.api.ipcApi.request('ai.agent.create', {
          name,
          model,
          type: 'pi-durable',
          configuration: { permission_mode: 'bypassPermissions' }
        }),
      { name: agentName, model: createUniqueModelId(providerId, server.modelId) }
    )) as IpcResult<unknown>
    if (!agent.ok) throw new Error(agent.error.message)
    agentId = AgentEntitySchema.parse(agent.data).id
    // Seeded rows reach SQLite without a change broadcast and the renderer loads Agents, providers and models
    // on startup, so like the other seeded scenarios the page reloads before its UI reads them.
    await page.reload()
    await expect(strip).toBeVisible()

    // Step 1: a task due a day ahead, so only "Run now" (the same command the button sends) executes it.
    const createdTask = (await page.evaluate(
      ({ agentId, name, prompt, at }) =>
        window.api.ipcApi.request('ai.agent.task.create', {
          agentId,
          name,
          prompt,
          trigger: { kind: 'once', at },
          workspace: { type: 'system' },
          timeoutMinutes: 2
        }),
      { agentId, name: taskName, prompt, at: Date.now() + 24 * 60 * 60 * 1000 }
    )) as IpcResult<ScheduledTaskEntity>
    expect(createdTask.ok, JSON.stringify(createdTask)).toBe(true)
    if (!createdTask.ok) throw new Error(createdTask.error.message)
    task = createdTask.data
    expect(task).toMatchObject({ agentId, enabled: true, reuseSession: false })
    const triggered = (await page.evaluate(
      ({ agentId, taskId }) => window.api.ipcApi.request('ai.agent.task.run', { agentId, taskId }),
      { agentId, taskId: task.id }
    )) as IpcResult<void>
    expect(triggered.ok, JSON.stringify(triggered)).toBe(true)
    const runRequest = await requestContaining(prompt, 60_000)
    await expect.poll(async () => (await readLogs())[0]?.status, { timeout: 30_000 }).toBe('running')
    runRequest.complete(
      JSON.stringify({
        summary: `Inbox summarized: 3 items need attention (${summaryMarker}).`,
        report: `The inbox has 3 items that need the user's attention (${reportMarker}).`
      })
    )
    // Without a bound conversation the report goes to a new one, and the receiving Agent relays it in one turn.
    const relayRequest = await requestContaining(reportMarker, 60_000)
    relayRequest.complete(`The inbox has 3 items that need your attention (${relayMarker}).`)
    await expect
      .poll(async () => (await readLogs())[0], { timeout: 60_000 })
      .toMatchObject({
        status: 'completed',
        report: 'relayed',
        reportSessionId: expect.any(String),
        reportMessageId: expect.any(String)
      })
    const [run] = await readLogs()
    if (!run?.reportSessionId) throw new Error('The completed run must link its report conversation')
    expect(run.result).toContain(summaryMarker)
    const sessionResponse = await page.evaluate(
      (id) => window.api.dataApi.request({ id: 'mp201-session', method: 'GET', path: `/agent-sessions/${id}` }),
      run.reportSessionId
    )
    expect(sessionResponse.status).toBe(200)
    const session = AgentSessionEntitySchema.parse(sessionResponse.data)
    expect(session.agentId).toBe(agentId)
    expect(session.name.startsWith(`${taskName} · `), session.name).toBe(true)
    expect(session.name).toMatch(/ · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
    const sessionName = session.name
    // The Recent runs list is fed by this endpoint; its row carries the conversation the click opens.
    const listed = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'mp201-runs', method: 'GET', path: '/agent-task-runs', params: { limit: 50 } })
    )
    expect(listed.status).toBe(200)
    expect(
      (listed.data as { items: AgentTaskRunListItem[] }).items.filter((item) => item.scheduleId === task!.id)
    ).toEqual([expect.objectContaining({ id: run.id, status: 'completed', taskName, reportSessionId: session.id })])
    await testInfo.attach('MP-201 seeded run', {
      body: JSON.stringify({ run, reportConversation: { id: session.id, name: session.name } }, null, 2),
      contentType: 'application/json'
    })

    // Step 2: Scheduled Tasks → Recent runs in the current tab, which is not pinned.
    await openLaunchpadApp(page, SCHEDULED_TASKS)
    await expect(recentHeading).toBeVisible()
    await expect(runRow()).toHaveCount(1)
    await expect(runRow()).toContainText(summaryMarker)
    await expect(runRow()).toContainText('Completed')
    const tasksTab = await activeTabId()
    caseTabs.push(tasksTab)
    const tabsBeforeOpen = await tabIds()
    expect(tabsBeforeOpen).toContain(tasksTab)
    expect(await tabIds(pinnedTabs), 'The tasks tab must be a normal tab for the in-place branch').not.toContain(
      tasksTab
    )
    await expect(tabOf(tasksTab)).toHaveAttribute('aria-label', SCHEDULED_TASKS)
    await expect.poll(() => readActiveRoute(page)).toEqual({ pathname: '/app/scheduled-tasks', params: {} })
    await screenshot('MP-201 recent runs in the tasks tab before the click')

    // Step 3: the click switches this tab to the report conversation; no tab is added or switched away.
    await runRow().click()
    await expectReportConversation()
    await expect(activeTab()).toHaveAttribute('data-tab-id', tasksTab)
    expect(await tabIds(), 'Opening the run must not add a tab').toEqual(tabsBeforeOpen)
    await expect(tabOf(tasksTab)).toHaveAttribute('aria-label', sessionName)
    await expect(recentHeading).toHaveCount(0)
    await expect
      .poll(() => readActiveRoute(page))
      .toEqual({ pathname: '/app/agents', params: { sessionId: session.id } })
    await screenshot('MP-201 run conversation opened in place of the tasks tab')

    // Step 4a: with the conversation already open in a tab, the click activates that tab and leaves the tasks tab.
    await openRoute('/app/scheduled-tasks')
    await expect(recentHeading).toBeVisible()
    const reuseTab = await activeTabId()
    caseTabs.push(reuseTab)
    expect(reuseTab, 'Scheduled Tasks must be open in a tab of its own for the reuse branch').not.toBe(tasksTab)
    expect(
      await tabIds(pinnedTabs),
      'A pinned tasks tab takes the main-process branch instead of the reuse branch'
    ).not.toContain(reuseTab)
    await expect(tabOf(reuseTab)).toHaveAttribute('aria-label', SCHEDULED_TASKS)
    await expect(tabOf(tasksTab)).toHaveAttribute('aria-label', sessionName)
    const tabsBeforeReuse = await tabIds()
    await runRow().click()
    await expectReportConversation()
    await expect(activeTab()).toHaveAttribute('data-tab-id', tasksTab)
    expect(await tabIds(), 'Reusing the conversation tab must not add a tab').toEqual(tabsBeforeReuse)
    await expect(tabOf(reuseTab)).toHaveAttribute('aria-label', SCHEDULED_TASKS)
    await screenshot('MP-201 run click reuses the open conversation tab')
    await tabOf(reuseTab).click()
    await expect(recentHeading).toBeVisible()
    await expect(agentView).toHaveCount(0)
    await expect.poll(() => readActiveRoute(page)).toEqual({ pathname: '/app/scheduled-tasks', params: {} })

    // Step 4b: a pinned tasks tab keeps its page; the conversation opens in a new tab through the main process.
    await menu(tabOf(tasksTab), 'Close Tab')
    await expect(tabOf(tasksTab)).toHaveCount(0)
    await menu(tabOf(reuseTab), 'Pin Tab')
    await expect(tabOf(reuseTab)).toHaveAttribute('title', SCHEDULED_TASKS)
    expect(await tabIds(pinnedTabs)).toContain(reuseTab)
    await expect(recentHeading).toBeVisible()
    const tabsBeforePinned = await tabIds()
    await runRow().click()
    await expect
      .poll(async () => (await tabIds()).filter((id) => !tabsBeforePinned.includes(id)), { timeout: 30_000 })
      .toHaveLength(1)
    const [openedTab] = (await tabIds()).filter((id) => !tabsBeforePinned.includes(id))
    caseTabs.push(openedTab)
    await expect(activeTab()).toHaveAttribute('data-tab-id', openedTab)
    await expect(tabOf(openedTab)).toHaveAttribute('aria-label', sessionName)
    await expectReportConversation()
    expect(await tabIds(pinnedTabs), 'The pinned tab stays pinned').toContain(reuseTab)
    await expect(tabOf(reuseTab)).toHaveAttribute('aria-label', SCHEDULED_TASKS)
    await screenshot('MP-201 run click from a pinned tasks tab opens the conversation in a new tab')
    await tabOf(reuseTab).click()
    await expect(recentHeading).toBeVisible()
    await expect(agentView).toHaveCount(0)
    await expect(tabOf(openedTab)).toHaveAttribute('aria-label', sessionName)
  } finally {
    // Every step runs and reports: a throwing cleanup step would skip the rest and replace the step
    // that failed first with its own error, so the verdict is a soft assertion after everything ran.
    const cleanupErrors: string[] = []
    try {
      for (const id of caseTabs) {
        const tab = tabOf(id)
        if (!(await tab.isVisible().catch(() => false))) continue
        try {
          await menu(tab, 'Close Tab')
          await expect(tab).toHaveCount(0, { timeout: 5_000 })
        } catch (error) {
          await page.keyboard.press('Escape').catch(() => undefined)
          cleanupErrors.push(`Cannot close case tab ${id}: ${String(error)}`)
        }
      }
    } finally {
      try {
        await page.evaluate((mode) => window.api.preference.set('menu.presentation_mode', mode), menuMode)
      } catch (error) {
        cleanupErrors.push(`Cannot restore the menu presentation mode: ${String(error)}`)
      }
    }
    try {
      if (task && agentId) {
        const removed = (await page.evaluate(
          ({ agentId, taskId }) => window.api.ipcApi.request('ai.agent.task.delete', { agentId, taskId }),
          { agentId, taskId: task.id }
        )) as IpcResult<void>
        if (!removed.ok) cleanupErrors.push(`Cannot delete case task: ${removed.error.message}`)
      }
      if (agentId) {
        const deleted = (await page.evaluate(
          (agentId) => window.api.ipcApi.request('ai.agent.delete_permanently', { agentId, deleteSessions: true }),
          agentId
        )) as IpcResult<{ deleted: boolean }>
        if (!deleted.ok) cleanupErrors.push(`Cannot delete case agent: ${deleted.error.message}`)
        else if (!deleted.data.deleted) cleanupErrors.push('Case agent was not active, so the purge removed nothing')
      }
      const provider = await page.evaluate(
        (providerId) =>
          window.api.dataApi.request({
            id: 'mp201-delete-provider',
            method: 'DELETE',
            path: `/providers/${providerId}`
          }),
        providerId
      )
      if (provider.status !== 204 && provider.status !== 404)
        cleanupErrors.push(`Cannot delete case provider (${provider.status})`)
    } catch (error) {
      cleanupErrors.push(String(error))
    } finally {
      await server.close()
    }
    expect.soft(cleanupErrors, 'Case cleanup must not leave resources or mask the original failure').toEqual([])
  }
}
