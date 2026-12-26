import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AgentEntitySchema } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity, LatestAgentSessionResponse } from '@shared/data/api/schemas/agentSessions'
import type { AgentEntity, ScheduledTaskEntity, TaskRunLogEntity } from '@shared/data/types/agent'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer, type MockChatRequest } from '../../../helpers/http/mockChatServer'
import { selectAgent } from '../helpers/agents'
import type { RegressionApp } from '../RegressionApp'

/** `chat.profile_pane.tasks.new_prompt`: the request "Create with Agent" leaves in the composer, unsent. */
const CREATE_WITH_AGENT_DRAFT = 'Create a scheduled task for me'
/** Pi defers the cherry-tools `cron` tool: the model must load it through `tool_search` before it can call it. */
const CRON_TOOL = 'mcp__cherry_tools__cron'
const DELETED = 'This scheduled task has been deleted'

type ChatMessage = { role?: string; content?: unknown }

/** The last user message of a chat-completions request, whatever content shape the runtime sent. */
function lastUserText(request: MockChatRequest): string {
  const messages = request.body.messages as ChatMessage[]
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const { content } = message
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .map((part) => (part && typeof part === 'object' && 'text' in part ? String(part.text) : ''))
        .join('')
    }
    return JSON.stringify(content ?? '')
  }
  return ''
}

/** Names of the tools a request offers the model, in the OpenAI `tools` shape. */
function offeredTools(request: MockChatRequest): string[] {
  const { tools } = request.body
  if (!Array.isArray(tools)) return []
  return tools.flatMap((tool) => {
    if (!tool || typeof tool !== 'object') return []
    const { name, function: caller } = tool as { name?: unknown; function?: { name?: unknown } }
    const toolName = caller?.name ?? name
    return typeof toolName === 'string' ? [toolName] : []
  })
}

/** The JSON final reply a scheduled run must end with; `summary` lands in the run history, `report` in the conversation. */
function runResult(marker: string): string {
  return JSON.stringify({ summary: `Run finished: ${marker}`, report: `Scheduled run ${marker} finished.` })
}

/**
 * MP-145: a scheduled task created through an Agent conversation.
 *
 * "Create with Agent" (Agent configuration → Scheduled Tasks) opens a conversation with the prefilled
 * `chat.profile_pane.tasks.new_prompt` draft. The loopback mock model then plays the Agent: it loads the
 * deferred `cron` tool with `tool_search`, creates the task with it and reports back, which renders the
 * task card. The card's "View task" opens the matching Settings → Scheduled Tasks row, "Run now" feeds the
 * card's run summary and delivers the run's report to the conversation, whose relay turn the mock answers too,
 * and deleting the task turns the card into its deleted state. A one-time task adds the "Triggered" state,
 * reached by the scheduler itself.
 */
export async function agentScheduledTaskConversation(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Loopback mock chat server scripts the model turns (tool_search, the cherry-tools cron call, the final replies and ' +
        'the run results); real Electron UI, Pi runtime, MCP server, scheduler, task persistence, run history and report delivery.'
    },
    {
      type: 'uncovered',
      description:
        'Step 1 entry point: the Settings → Scheduled Tasks page has no "New" menu. Its only entry is "Add scheduled task", ' +
        'which opens the manual form; "Create with Agent" and "Create manually" live on the Agent configuration\'s Scheduled ' +
        'Tasks page, which this case uses. The settings.scheduledTasks.agentCreate / agentCreateFailed keys named by the ' +
        'case do not exist in this build, so no "creation failed" toast can be observed.'
    },
    {
      type: 'uncovered',
      description:
        'Steps 3-4 wording: the scripted model creates the task in its first answer instead of asking questions first, so ' +
        'the free-form Q&A and a typed confirmation are not exercised. The prefilled draft, the user turn, the cron tool call, ' +
        'the reply and the task card are.'
    },
    {
      type: 'uncovered',
      description:
        'Step 6 label: a recurring task keeps "Enabled" after a run and shows the result as "Last run succeeded · <time>" plus ' +
        'a "Scheduled task" report marker in the conversation. Only a one-time task shows "Triggered"; the second task here covers it.'
    }
  )
  const server = await startMockChatServer()
  const stamp = Date.now()
  const providerId = `mp145-${stamp}`
  const agentName = app.resourceName('Schedule Agent')
  const interval = {
    name: app.resourceName(`Time report ${stamp}`),
    prompt: `Report the current time in one sentence (MP-145 interval ${stamp}).`
  }
  const once = {
    name: app.resourceName(`Stretch reminder ${stamp}`),
    prompt: `Remind me to stretch (MP-145 once ${stamp}).`
  }
  const createdTaskIds = new Set<string>()
  let agentId: string | undefined
  const previousNaming = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const composerSlot = view.locator('[data-ui~="chat.composer"]').filter({ visible: true })
  const composer = composerSlot.locator('[data-ui~="part:composer-input"] [contenteditable="true"]').first()
  const messages = view.locator('[data-ui~="chat.message"]')
  /** The inline card of one task; both its live and deleted states carry the task name as their title. */
  const cardFor = (name: string) => view.locator('div.max-w-lg').filter({ has: page.locator(`[title="${name}"]`) })
  const openRoute = (path: string) =>
    page.evaluate((path) => window.api.ipcApi.request('navigation.open_route_in_main', { path }), path)
  /** Waits for the chat request whose last user message carries `marker`; other requests stay unanswered. */
  const requestFor = async (marker: string, timeoutMs: number): Promise<MockChatRequest> => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`Timed out waiting for the chat request carrying "${marker}"`)
      const request = await server.nextRequest(remaining)
      if (lastUserText(request).includes(marker)) return request
    }
  }
  /**
   * One scripted model turn that creates a task. MCP tools are deferred, so the first turn of a conversation
   * has to load `cron` through `tool_search`; a tool loaded this way stays offered on that conversation.
   */
  const createTaskThroughAgent = async (options: {
    marker: string
    key: string
    discover: boolean
    input: Record<string, unknown>
    reply: string
  }): Promise<void> => {
    const { marker, key, discover, input, reply } = options
    let request = await requestFor(marker, 120_000)
    if (discover) {
      expect(offeredTools(request), 'The runtime must offer tool discovery').toContain('tool_search')
      expect(offeredTools(request), 'MCP tools stay undiscovered until the model searches for them').not.toContain(
        CRON_TOOL
      )
      request.completeToolCall({
        id: `mp145-search-${key}`,
        name: 'tool_search',
        arguments: { query: CRON_TOOL, limit: 1 }
      })
      request = await requestFor(marker, 60_000)
      expect(offeredTools(request), 'tool_search must load the cron tool for the next call').toContain(CRON_TOOL)
    } else {
      expect(offeredTools(request), 'A tool loaded by tool_search stays offered on the conversation').toContain(
        CRON_TOOL
      )
    }
    request.completeToolCall({ id: `mp145-cron-${key}`, name: CRON_TOOL, arguments: { action: 'add', ...input } })
    const summary = await requestFor(marker, 60_000)
    summary.complete(reply)
  }
  const findTask = async (name: string): Promise<ScheduledTaskEntity> => {
    const response = await page.evaluate(() =>
      window.api.dataApi.request({
        id: 'mp145-list-tasks',
        method: 'GET',
        path: '/agent-tasks',
        params: { limit: 500 }
      })
    )
    expect(response.status).toBe(200)
    const rows = (response.data as { items: ScheduledTaskEntity[] }).items.filter((item) => item.name === name)
    expect(rows, 'The Agent must have created exactly one task with this name').toHaveLength(1)
    return rows[0]!
  }
  const readTask = async (taskId: string): Promise<ScheduledTaskEntity> => {
    const response = await page.evaluate(
      (taskId) => window.api.dataApi.request({ id: 'mp145-read-task', method: 'GET', path: `/agent-tasks/${taskId}` }),
      taskId
    )
    expect(response.status).toBe(200)
    return response.data as ScheduledTaskEntity
  }
  /** HTTP status of `GET /agent-tasks/:taskId`; a deleted task answers 404. */
  const taskStatus = async (taskId: string): Promise<number> => {
    const response = await page.evaluate(
      (taskId) =>
        window.api.dataApi.request({ id: 'mp145-task-status', method: 'GET', path: `/agent-tasks/${taskId}` }),
      taskId
    )
    return response.status
  }
  const readLogs = async (task: ScheduledTaskEntity): Promise<TaskRunLogEntity[]> => {
    const response = await page.evaluate(
      ({ agentId, id }) =>
        window.api.dataApi.request({
          id: 'mp145-read-logs',
          method: 'GET',
          path: `/agents/${agentId}/tasks/${id}/logs`
        }),
      task
    )
    expect(response.status).toBe(200)
    return (response.data as { items: TaskRunLogEntity[] }).items
  }
  /** The Settings → Scheduled Tasks page follows `taskId` in its URL; its list pane may start collapsed. */
  const settleTaskPage = async (name: string) => {
    const heading = page.getByRole('heading', { level: 1, name, exact: true })
    const showSidebar = page.getByRole('button', { name: 'Show Sidebar', exact: true })
    await expect(heading.or(showSidebar)).toBeVisible()
    if (await showSidebar.isVisible()) await showSidebar.click()
    await expect(heading).toBeVisible()
  }
  const openTaskInSettings = async (name: string, taskId: string) => {
    await openRoute(`/app/scheduled-tasks?taskId=${taskId}`)
    await settleTaskPage(name)
  }
  /** Deletes a task through its confirmation dialog, keeping the conversation that received its reports. */
  const confirmDelete = async () => {
    const dialog = page.getByRole('dialog', { name: 'Delete this task?', exact: true })
    await expect(dialog).toBeVisible()
    await expect(
      dialog.getByRole('checkbox'),
      'The bound conversation must be kept for the card check'
    ).not.toBeChecked()
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(dialog).toBeHidden()
  }
  try {
    // A naming request would carry the user's text to the mock server outside the scripted turns.
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    await screenshot('MP-145 application before setup')
    const seeded = await page.evaluate(
      async ({ providerId, baseUrl, modelId }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp145-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP145 mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp145-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const model = await window.api.dataApi.request({
          id: 'mp145-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        return [provider.status, enabled.status, model.status]
      },
      { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
    )
    expect(seeded).toEqual([201, 200, 201])
    const agent = await page.evaluate(
      ({ name, model }) =>
        window.api.ipcApi.request('ai.agent.create', {
          name,
          model,
          type: 'pi-durable',
          configuration: { permission_mode: 'bypassPermissions' }
        }),
      { name: agentName, model: createUniqueModelId(providerId, server.modelId) }
    )
    const createdAgent = agent as { ok: boolean; data: unknown }
    expect(createdAgent.ok).toBe(true)
    agentId = AgentEntitySchema.parse(createdAgent.data).id
    await page.reload()

    // Step 1-2: the Agent configuration's Scheduled Tasks page offers "Create with Agent" and "Create manually".
    await selectAgent(page, agentName)
    const entry = view
      .locator('div[class~="group/resource-list-group"]')
      .filter({ has: page.getByRole('button', { name: agentName, exact: true }) })
    await expect(entry).toHaveCount(1)
    await entry.getByRole('button', { name: agentName, exact: true }).hover()
    await entry.getByRole('button', { name: 'More', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Edit Agent', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'Edit Agent', exact: true })
    await expect(editor).toBeVisible()
    await editor.getByRole('button', { name: /^Scheduled Tasks(:|$)/ }).click()
    const tasksPage = page.getByRole('dialog', { name: 'Scheduled Tasks', exact: true })
    await expect(tasksPage).toBeVisible()
    const createWithAgent = tasksPage.getByRole('button', { name: 'Create with Agent', exact: true })
    await expect(createWithAgent).toBeVisible()
    await tasksPage.getByRole('button', { name: 'New task', exact: true }).click()
    const createManually = page.getByRole('menuitem', { name: 'Create manually', exact: true })
    await expect(createManually).toBeVisible()
    await screenshot('MP-145 create entries on the agent tasks page')
    // Escape closes the topmost layer only: the menu, not the dialog.
    await page.keyboard.press('Escape')
    await expect(createManually).toBeHidden()
    await expect(tasksPage).toBeVisible()

    // Step 2: "Create with Agent" opens an empty conversation of this Agent with the request in its composer.
    await createWithAgent.click()
    await expect(tasksPage).toBeHidden()
    await expect(composer).toContainText(CREATE_WITH_AGENT_DRAFT)
    await expect(messages).toHaveCount(0)
    await screenshot('MP-145 prefilled draft in the new conversation')

    // Step 3-4: the draft is sent as-is; the mock Agent loads `cron`, creates the task and reports it.
    await composerSlot.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(composer).toHaveText('')
    await expect(messages.filter({ hasText: CREATE_WITH_AGENT_DRAFT })).toHaveCount(1)
    const replyMarker = `MP145-READY-A-${stamp}`
    await createTaskThroughAgent({
      marker: CREATE_WITH_AGENT_DRAFT,
      key: `${stamp}a`,
      discover: true,
      input: { name: interval.name, message: interval.prompt, every: '5m' },
      reply: `Your task is ready (MP145-READY-A-${stamp}). It runs every 5 minutes.`
    })
    await expect(view.getByText(replyMarker)).toBeVisible()
    const card = cardFor(interval.name)
    await expect(card).toHaveCount(1)
    await expect(card.getByText('Enabled', { exact: true })).toBeVisible()
    await expect(card).toContainText('Every 5 minutes')
    await expect(card).toContainText('Next Run')
    const viewTask = card.getByRole('button', { name: 'View task', exact: true })
    await expect(viewTask).toBeVisible()
    const created = await findTask(interval.name)
    createdTaskIds.add(created.id)
    expect(created.agentId).toBe(agentId)
    expect(created.prompt).toBe(interval.prompt)
    expect(created.trigger).toMatchObject({ kind: 'interval', ms: 5 * 60_000 })
    expect(created).toMatchObject({ enabled: true, status: 'active', reuseSession: true })
    const latest = await page.evaluate(
      (agentId) =>
        window.api.dataApi.request({
          id: 'mp145-latest-session',
          method: 'GET',
          path: '/agent-sessions/latest',
          params: { agentId }
        }),
      agentId
    )
    expect(latest.status).toBe(200)
    const session = (latest.data as LatestAgentSessionResponse).session
    expect(session, 'The task must report back to the conversation that created it').not.toBeNull()
    const sessionId = session!.id
    expect(created.reuseSessionId).toBe(sessionId)
    await screenshot('MP-145 task card in the conversation')

    // Step 5: "View task" lands on the Settings → Scheduled Tasks row and detail of the same task.
    await viewTask.click()
    await settleTaskPage(interval.name)
    const row = page
      .getByRole('region', { name: 'Active', exact: true })
      .getByRole('button')
      .filter({ hasText: interval.name })
    await expect(row).toHaveCount(1)
    await expect(row).toContainText(agentName)
    await expect(row).toContainText('Every 5 minutes')
    await expect(row).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('button', { name: 'Open session', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const editDialog = page.getByRole('dialog', { name: 'Edit scheduled task', exact: true })
    await expect(editDialog).toBeVisible()
    const promptEditor = editDialog.locator('[contenteditable="true"]').first()
    expect((await promptEditor.innerText()).trim(), 'The task prompt must be the one the Agent set').toBe(
      interval.prompt
    )
    await editDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(editDialog).toBeHidden()
    await screenshot('MP-145 created task in settings')

    // Step 6: "Run now" executes the task once; the conversation card shows the run result.
    await page.getByRole('button', { name: 'Run now', exact: true }).click()
    const runRequest = await requestFor(interval.prompt, 60_000)
    expect(lastUserText(runRequest)).toContain(interval.prompt)
    await expect(page.getByText('Running', { exact: true })).toBeVisible()
    expect((await readLogs(created)).map(({ status }) => status)).toEqual(['running'])
    await screenshot('MP-145 run in progress')
    const runMarker = `MP145-RUN-A-${stamp}`
    // Show the conversation before the run completes: a hidden route misses the report's history change event,
    // and SWR dedupes the re-show revalidation for 5s after the last history fetch.
    await openRoute(`/app/agents?sessionId=${sessionId}`)
    await expect(card).toBeVisible()
    runRequest.complete(runResult(runMarker))
    await expect.poll(async () => (await readLogs(created))[0]?.status, { timeout: 60_000 }).toBe('completed')
    const [runLog] = await readLogs(created)
    expect(runLog?.result).toContain(runMarker)
    expect(runLog, 'The run must deliver its report to the conversation that created the task').toMatchObject({
      report: 'pending',
      reportSessionId: sessionId,
      reportMessageId: expect.any(String)
    })
    await expect(card.getByText(/^Last run succeeded ·/)).toBeVisible()
    await expect(card.getByText('Enabled', { exact: true })).toBeVisible()
    const report = view.getByTestId('scheduled-run-report-marker').filter({ hasText: interval.name })
    await expect(report).toHaveCount(1)
    await expect(report.getByRole('button', { name: 'View run', exact: true })).toBeVisible()
    await screenshot('MP-145 card shows the run result')
    // The receiving Agent answers the report in one turn; unanswered, that turn keeps the conversation busy and
    // queues the next user message behind it.
    const relayMarker = `MP145-RELAY-A-${stamp}`
    const relayRequest = await requestFor(runMarker, 60_000)
    relayRequest.complete(`Report received (${relayMarker}).`)
    await expect(view.getByText(relayMarker)).toBeVisible()

    // Step 7: deleting the task in Settings turns its conversation card into the deleted state.
    await openTaskInSettings(interval.name, created.id)
    await page.getByRole('button', { name: `More ${interval.name}`, exact: true }).click()
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
    await confirmDelete()
    createdTaskIds.delete(created.id)
    // The conversation stays mounted (hidden) behind Settings; its card and report card keep naming the deleted
    // task by design, so only visible surfaces must drop it.
    await expect(page.getByText(interval.name, { exact: true }).filter({ visible: true })).toHaveCount(0)
    await expect.poll(() => taskStatus(created.id), { message: 'A deleted task is no longer readable' }).toBe(404)
    await openRoute(`/app/agents?sessionId=${sessionId}`)
    await expect(card.getByText(DELETED, { exact: true })).toBeVisible()
    await expect(card.getByRole('button', { name: 'View task', exact: true })).toHaveCount(0)
    await expect(card).toContainText(interval.name)
    await screenshot('MP-145 card after deleting the task')

    // The "Triggered" state belongs to a one-time task once the scheduler has fired it.
    const secondRequest = `Please also create a one-time reminder task (MP145-B-${stamp}).`
    await composer.fill(secondRequest)
    await composerSlot.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(composer).toHaveText('')
    const replyMarkerOnce = `MP145-READY-B-${stamp}`
    await createTaskThroughAgent({
      marker: secondRequest,
      key: `${stamp}b`,
      discover: false,
      input: { name: once.name, message: once.prompt, at: new Date(Date.now() + 45_000).toISOString() },
      reply: `Your one-time reminder is set (MP145-READY-B-${stamp}).`
    })
    await expect(view.getByText(replyMarkerOnce)).toBeVisible()
    const onceCard = cardFor(once.name)
    await expect(onceCard).toHaveCount(1)
    await expect(onceCard.getByText('Enabled', { exact: true })).toBeVisible()
    await expect(onceCard).toContainText('One time ·')
    const createdOnce = await findTask(once.name)
    createdTaskIds.add(createdOnce.id)
    expect(createdOnce.trigger).toMatchObject({ kind: 'once' })
    expect(createdOnce.reuseSessionId).toBe(sessionId)
    await screenshot('MP-145 one-time task card before it fires')
    const scheduledRun = await requestFor(once.prompt, 150_000)
    expect(lastUserText(scheduledRun)).toContain(once.prompt)
    const runMarkerOnce = `MP145-RUN-B-${stamp}`
    scheduledRun.complete(runResult(runMarkerOnce))
    await expect.poll(async () => (await readLogs(createdOnce))[0]?.status, { timeout: 60_000 }).toBe('completed')
    await expect.poll(async () => (await readTask(createdOnce.id)).status, { timeout: 30_000 }).toBe('completed')
    await expect(onceCard.getByText('Triggered', { exact: true })).toBeVisible()
    await expect(onceCard.getByText(/^Last run succeeded ·/)).toBeVisible()
    await expect(view.getByTestId('scheduled-run-report-marker').filter({ hasText: once.name })).toHaveCount(1)
    await screenshot('MP-145 one-time task card triggered with its run result')
    // This report starts the same relay turn; answer it so the conversation is idle when the case ends.
    const relayRequestOnce = await requestFor(runMarkerOnce, 60_000)
    relayRequestOnce.complete(`Reminder received (MP145-RELAY-B-${stamp}).`)
    await onceCard.getByRole('button', { name: 'More', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
    await confirmDelete()
    createdTaskIds.delete(createdOnce.id)
    await expect(onceCard.getByText(DELETED, { exact: true })).toBeVisible()
    await screenshot('MP-145 one-time task card after deletion')
  } finally {
    const cleanupErrors: string[] = []
    try {
      // Every step runs and reports: a throwing cleanup step would skip the rest and replace the step
      // that failed first with its own error, so the verdict is a soft assertion after everything ran.
      cleanupErrors.push(
        ...(await page
          .evaluate(
            async ({ agentId, taskIds, taskNames, agentName, providerId }) => {
              const errors: string[] = []
              const failure = (result: Extract<IpcResult<unknown>, { ok: false }>) =>
                `${result.error.code}: ${result.error.message}`
              if (agentId) {
                const sessions = await window.api.dataApi.request({
                  id: 'mp145-cleanup-sessions',
                  method: 'GET',
                  path: '/agent-sessions',
                  params: { limit: 200 }
                })
                if (sessions.status !== 200) errors.push(`Cannot list case sessions for cleanup (${sessions.status})`)
                const ownedSessions = (
                  (sessions.data as { items: AgentSessionEntity[] } | undefined)?.items ?? []
                ).filter((session) => session.agentId === agentId)
                // A turn the mock model never answered (or a run still in flight) holds the Session: the purge
                // drains it, but only after the stream is aborted.
                for (const session of ownedSessions) {
                  const stopped = (await window.api.ipcApi.request('ai.stream.abort', {
                    topicId: `agent-session:${session.id}`
                  })) as IpcResult<void>
                  if (!stopped.ok) errors.push(`Cannot stop case session ${session.id} (${failure(stopped)})`)
                }
                for (const taskId of taskIds) {
                  const removed = (await window.api.ipcApi.request('ai.agent.task.delete', {
                    agentId,
                    taskId
                  })) as IpcResult<void>
                  if (!removed.ok) errors.push(`Cannot delete case task ${taskId} (${failure(removed)})`)
                }
                const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
                  agentId,
                  deleteSessions: true
                })) as IpcResult<{ deleted: boolean }>
                if (!deleted.ok) errors.push(`Cannot delete case agent (${failure(deleted)})`)
                else if (!deleted.data.deleted) errors.push('Case agent was not active, so the purge removed nothing')
              }
              const provider = await window.api.dataApi.request({
                id: 'mp145-delete-provider',
                method: 'DELETE',
                path: `/providers/${providerId}`
              })
              if (provider.status !== 204 && provider.status !== 404)
                errors.push(`Cannot delete case provider (${provider.status})`)
              const agents = await window.api.dataApi.request({
                id: 'mp145-verify-agents',
                method: 'GET',
                path: '/agents',
                params: { limit: 500 }
              })
              if (
                agents.status !== 200 ||
                ((agents.data as { items: AgentEntity[] } | undefined)?.items ?? []).some(
                  (agent) => agent.name === agentName
                )
              )
                errors.push('Cleanup left the case agent active')
              const tasks = await window.api.dataApi.request({
                id: 'mp145-verify-tasks',
                method: 'GET',
                path: '/agent-tasks',
                params: { limit: 500 }
              })
              if (
                tasks.status !== 200 ||
                ((tasks.data as { items: ScheduledTaskEntity[] } | undefined)?.items ?? []).some((task) =>
                  taskNames.includes(task.name)
                )
              )
                errors.push('Cleanup left case tasks active')
              if (agentId) {
                const remaining = await window.api.dataApi.request({
                  id: 'mp145-verify-sessions',
                  method: 'GET',
                  path: '/agent-sessions',
                  params: { limit: 200 }
                })
                if (
                  remaining.status !== 200 ||
                  ((remaining.data as { items: AgentSessionEntity[] } | undefined)?.items ?? []).some(
                    (session) => session.agentId === agentId
                  )
                )
                  errors.push('Cleanup left case sessions active')
              }
              return errors
            },
            { agentId, taskIds: [...createdTaskIds], taskNames: [interval.name, once.name], agentName, providerId }
          )
          .catch((error: unknown) => [String(error)]))
      )
    } finally {
      try {
        await page.evaluate((enabled) => window.api.preference.set('topic.naming.enabled', enabled), previousNaming)
      } catch (error) {
        cleanupErrors.push(`Cannot restore topic naming preference: ${String(error)}`)
      } finally {
        await server.close()
      }
    }
    expect.soft(cleanupErrors, 'Case cleanup must not leave resources or mask the original failure').toEqual([])
  }
}
