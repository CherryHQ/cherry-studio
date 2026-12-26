import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { AgentEntitySchema, type AgentTaskRunAttention } from '@shared/data/api/schemas/agents'
import { AgentSessionEntitySchema, type AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentEntity, ScheduledTaskEntity, TaskRunLogEntity } from '@shared/data/types/agent'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer, type MockChatRequest } from '../../../helpers/http/mockChatServer'
import { selectAgent } from '../helpers/agents'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

/** `scheduledTasks.conversation.queued`: the row and Overview label of a run that is waiting to start. */
const QUEUED = 'Queued to run'
/** `agent.tasks.runSummary.running`: the row and Overview label of a started run. */
const RUNNING = 'Running'
/** lucide-react names every icon after its component: `Clock3` is the static queued icon, `LoaderCircle` the spinner. */
const CLOCK_ICON = 'svg.lucide-clock-3'
const SPINNER_ICON = 'svg.lucide-loader-circle'
/** `LoaderCircle` spins through `motion-safe:animate-spin`. */
const SPINNING = 'svg[class*="animate-spin"]'
/** `agentTaskJobHandler.defaultConcurrency`: three runs of one Agent work at once, the next ones wait in the queue. */
const AGENT_TASK_CONCURRENCY = 3
/** A day in ms: the seeded interval tasks are due long after the case, so only "Run now" starts them. */
const DAY_MS = 24 * 60 * 60 * 1000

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

/** The JSON final reply a scheduled run must end with; no report, so nothing is relayed to the conversation. */
function runResult(marker: string): string {
  return JSON.stringify({ summary: `Run finished: ${marker}`, report: null })
}

/**
 * MP-198: a scheduled task run that is queued shows as queued, not running.
 *
 * Five interval tasks of one Agent are bound to two conversations. "Run now" is fired for three tasks first; the
 * loopback mock model leaves their chat requests open, so they are running (a start time is recorded). Two more
 * "Run now" calls land behind them in the Agent's queue: their runs exist but have not started. The conversation
 * bound to only a queued task shows "Queued to run" with a static clock icon in the session list and counts it as
 * queued in the Overview; the conversation with three running and one queued task still shows "Running" with its
 * spinner and counts three running, not four. Once the mock answers, the queued runs start and the row follows.
 */
export async function queuedTaskRunStatus(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Real Electron UI, Pi runtime, scheduler and job queue: tasks and "Run now" go through IpcApi, runs are read back ' +
      'through /agent-task-runs/attention (startedAt set once a run started, null while queued). Only the Agent model is ' +
      'the loopback mock chat server, which holds the running requests open until the case answers them.'
  })
  const server = await startMockChatServer()
  const stamp = Date.now()
  const providerId = `mp198-${stamp}`
  const agentName = app.resourceName('Queue Agent')
  const runningHubName = app.resourceName('Running hub')
  const queuedHubName = app.resourceName('Queued hub')
  const saturating = ['a', 'b', 'c'].map((key) => ({
    key,
    name: app.resourceName(`Saturate ${key} ${stamp}`),
    marker: `MP198-SATURATE-${key.toUpperCase()}-${stamp}`,
    hub: 'running' as const
  }))
  const queuedTasks = [
    {
      key: 'd',
      name: app.resourceName(`Queued sibling ${stamp}`),
      marker: `MP198-QUEUED-SIBLING-${stamp}`,
      hub: 'running' as const
    },
    {
      key: 'e',
      name: app.resourceName(`Queued solo ${stamp}`),
      marker: `MP198-QUEUED-SOLO-${stamp}`,
      hub: 'queued' as const
    }
  ]
  const taskSpecs = [...saturating, ...queuedTasks]
  const taskNames = taskSpecs.map(({ name }) => name)
  const taskIds = new Map<string, string>()
  let agentId: string | undefined
  const previousNaming = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
  /** The active runs of every task: a start time once the run started, `null` while it is still queued. */
  const attention = async (): Promise<Map<string, string | null>> => {
    const response = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'mp198-attention', method: 'GET', path: '/agent-task-runs/attention' })
    )
    expect(response.status).toBe(200)
    return new Map((response.data as AgentTaskRunAttention).running.map(({ taskId, startedAt }) => [taskId, startedAt]))
  }
  const taskIdOf = (key: string): string => {
    const taskId = taskIds.get(key)
    expect(taskId, `task "${key}" must exist`).toBeDefined()
    return taskId!
  }
  /** The state of each task's active run, in the given order: started, queued (no start time yet) or absent. */
  const runStates = async (keys: readonly string[]): Promise<string[]> => {
    const runs = await attention()
    return keys.map((key) => {
      const startedAt = runs.get(taskIdOf(key))
      return startedAt === undefined ? 'absent' : startedAt === null ? 'queued' : 'started'
    })
  }
  const logsOf = async (taskId: string): Promise<TaskRunLogEntity[]> => {
    const response = await page.evaluate(
      ({ agentId, taskId }) =>
        window.api.dataApi.request({
          id: 'mp198-logs',
          method: 'GET',
          path: `/agents/${agentId}/tasks/${taskId}/logs`
        }),
      { agentId, taskId }
    )
    expect(response.status).toBe(200)
    return (response.data as { items: TaskRunLogEntity[] }).items
  }
  /** "Run now" of a task: the run is enqueued at once and starts when the Agent's queue has room. */
  const fire = async (key: string): Promise<void> => {
    const taskId = taskIdOf(key)
    const fired = (await page.evaluate(
      ({ agentId, taskId }) => window.api.ipcApi.request('ai.agent.task.run', { agentId, taskId }),
      { agentId, taskId }
    )) as IpcResult<void>
    expect(fired.ok, `"Run now" of task "${key}" must be accepted`).toBe(true)
  }
  /** Waits for the chat request whose last user message carries `marker`; other requests stay queued for later. */
  const unclaimed: MockChatRequest[] = []
  const requestFor = async (marker: string, timeoutMs: number): Promise<MockChatRequest> => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const waiting = unclaimed.findIndex((request) => lastUserText(request).includes(marker))
      if (waiting !== -1) return unclaimed.splice(waiting, 1)[0]!
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`Timed out waiting for the chat request carrying "${marker}"`)
      const request = await server.nextRequest(remaining)
      if (lastUserText(request).includes(marker)) return request
      unclaimed.push(request)
    }
  }
  try {
    // A naming request would carry the case's text to the mock server outside the scripted runs.
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    await screenshot('MP-198 application before setup')
    const seeded = await page.evaluate(
      async ({ providerId, baseUrl, modelId }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp198-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP198 mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp198-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const model = await window.api.dataApi.request({
          id: 'mp198-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        return [provider.status, enabled.status, model.status]
      },
      { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
    )
    expect(seeded).toEqual([201, 200, 201])

    // Step 1: one Agent, two bound conversations and five interval tasks bound to them.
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
    const createdAgent = agent as IpcResult<AgentEntity>
    expect(createdAgent.ok, JSON.stringify(createdAgent)).toBe(true)
    if (!createdAgent.ok) throw new Error(createdAgent.error.message)
    agentId = createdAgent.data.id
    expect(AgentEntitySchema.parse(createdAgent.data).name).toBe(agentName)
    const createHub = async (name: string): Promise<string> => {
      const response = await page.evaluate(
        ({ agentId, name }) =>
          window.api.dataApi.request({
            id: 'mp198-session',
            method: 'POST',
            path: '/agent-sessions',
            body: { agentId, name, workspace: { type: 'system' } }
          }),
        { agentId, name }
      )
      expect(response.status, `conversation "${name}" must be created`).toBe(201)
      return AgentSessionEntitySchema.parse(response.data).id
    }
    const runningHubId = await createHub(runningHubName)
    const queuedHubId = await createHub(queuedHubName)
    for (const { key, name, marker, hub } of taskSpecs) {
      const created = (await page.evaluate(
        ({ agentId, name, prompt, reuseSessionId, intervalMs }) =>
          window.api.ipcApi.request('ai.agent.task.create', {
            agentId,
            name,
            prompt,
            trigger: { kind: 'interval', ms: intervalMs },
            workspace: { type: 'system' },
            timeoutMinutes: 10,
            reuseSession: true,
            reuseSessionId
          }),
        {
          agentId,
          name,
          prompt: `Reply with one sentence that mentions ${marker} (MP-198 ${key}).`,
          reuseSessionId: hub === 'running' ? runningHubId : queuedHubId,
          intervalMs: DAY_MS
        }
      )) as IpcResult<ScheduledTaskEntity>
      expect(created.ok, `task "${name}" must bind its conversation`).toBe(true)
      if (!created.ok) throw new Error(created.error.message)
      expect(created.data.reuseSessionId).toBe(hub === 'running' ? runningHubId : queuedHubId)
      taskIds.set(key, created.data.id)
    }
    const bound = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'mp198-bindings', method: 'GET', path: '/agent-task-conversations' })
    )
    expect(bound.status).toBe(200)
    const boundTasks = (bound.data as ScheduledTaskEntity[]).filter((task) => task.agentId === agentId)
    expect(boundTasks.map(({ id }) => id).sort()).toEqual([...taskIds.values()].sort())
    expect(boundTasks.every((task) => task.enabled && task.status === 'active')).toBe(true)
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-US')
    await selectAgent(page, agentName)

    const view = page.locator('[data-ui~="agent.view"]:visible').first()
    const list = page.getByTestId('resource-list-session').filter({ visible: true }).last()
    const listbox = list.getByRole('listbox')
    const agentGroup = list
      .locator('div[class~="group/resource-list-group"]')
      .filter({ has: page.getByRole('button', { name: agentName, exact: true }) })
      .filter({ has: page.getByRole('button', { name: 'New task', exact: true, includeHidden: true }) })
    const rowFor = (sessionId: string) =>
      list.locator(`[data-testid="agent-session-row"][id="resource-list-option-${sessionId}"]`)
    const statusOf = (sessionId: string) => rowFor(sessionId).getByTestId('scheduled-task-conversation-status')
    const revealRow = async (sessionId: string) => {
      await revealVirtualized(page, listbox, agentGroup)
      await expect(agentGroup).toHaveCount(1)
      // A collapsed agent group hides its conversations; the chevron keeps that state.
      const expand = agentGroup.getByRole('button', { name: 'Expand', exact: true })
      if (await expand.isVisible()) await expand.click()
      await revealVirtualized(page, listbox, rowFor(sessionId))
      await expect(rowFor(sessionId)).toBeVisible()
    }
    /** The row status hides while the pointer rests on a row, so it is parked on the composer between steps. */
    const parkPointer = async () => {
      await view.locator('[data-ui~="chat.composer"]').filter({ visible: true }).first().hover()
    }
    /** Opens a conversation the way a user does: its row in the session list, reached by keyboard to skip its hover. */
    const switchTo = async (sessionId: string) => {
      await revealRow(sessionId)
      await rowFor(sessionId).focus()
      await page.keyboard.press('Enter')
      await parkPointer()
    }
    const overviewToggle = view.getByRole('button', { name: 'Overview', exact: true })
    const overview = page.getByRole('dialog', { name: 'Overview', exact: true })
    const openOverview = async () => {
      if (!(await overview.isVisible())) await overviewToggle.click()
      await expect(overview).toBeVisible()
    }
    const automationsSection = () =>
      overview.locator('[data-slot="accordion-item"]').filter({ has: page.locator('span[title="Automations"]') })
    const triggerOf = (section: Locator) => section.locator('[data-slot="accordion-trigger"]')
    /** The Automations accordion opens itself while a run is active; otherwise its chevron opens it. */
    const openAutomations = async (): Promise<Locator> => {
      const section = automationsSection()
      const trigger = triggerOf(section)
      await expect(trigger).toBeVisible()
      if ((await trigger.getAttribute('data-state')) !== 'open') await trigger.click()
      await expect(trigger).toHaveAttribute('data-state', 'open')
      return section
    }
    const taskRow = (section: Locator, name: string) =>
      section.locator('div.space-y-1').filter({ has: page.locator(`span[title="${name}"]`) })
    const subtitleOf = (row: Locator) => row.locator('p[title]')
    const expectVisibleStatusPart = async (part: Locator) => {
      await expect(part).toBeVisible()
      // Playwright's visibility check allows opacity: 0 on an element or its ancestors.
      await expect
        .poll(() =>
          part.evaluate((element) => element.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
        )
        .toBe(true)
    }
    const expectQueuedStatus = async (status: Locator) => {
      await expect(status).toHaveText(QUEUED)
      await expect(status.locator(CLOCK_ICON)).toHaveCount(1)
      await expectVisibleStatusPart(status.getByText(QUEUED, { exact: true }))
      await expectVisibleStatusPart(status.locator(CLOCK_ICON))
      await expect(status.locator(SPINNER_ICON)).toHaveCount(0)
      await expect(status.locator(SPINNING)).toHaveCount(0)
      expect(await status.locator('svg').evaluate((icon) => getComputedStyle(icon).animationName)).toBe('none')
    }
    const expectRunningStatus = async (status: Locator) => {
      await expect(status).toHaveText(RUNNING)
      await expect(status.locator(SPINNER_ICON)).toHaveCount(1)
      await expectVisibleStatusPart(status.getByText(RUNNING, { exact: true }))
      await expectVisibleStatusPart(status.locator(SPINNER_ICON))
      await expect(status.locator(SPINNING)).toHaveCount(1)
      await expect(status.locator(CLOCK_ICON)).toHaveCount(0)
    }

    // Step 2: three runs start and stay running while the mock model keeps their requests open.
    for (const { key } of saturating) await fire(key)
    const held = new Map<string, MockChatRequest>()
    for (const { key, marker } of saturating) held.set(key, await requestFor(marker, 3 * 60_000))
    const everyKey = taskSpecs.map(({ key }) => key)
    const startedStates = Array<string>(AGENT_TASK_CONCURRENCY).fill('started')
    const absentStates = startedStates.map(() => 'absent')
    await expect
      .poll(() => runStates(everyKey), { timeout: 30_000, message: 'the three started runs must record a start time' })
      .toEqual([...startedStates, ...queuedTasks.map(() => 'absent')])

    // Step 3: two more runs queue behind them: recorded, but not started.
    for (const { key } of queuedTasks) await fire(key)
    await expect
      .poll(() => runStates(everyKey), {
        timeout: 30_000,
        message: 'both queued runs must be listed without a start time'
      })
      .toEqual([...startedStates, 'queued', 'queued'])
    for (const { key } of queuedTasks) {
      // The run history lists a queued run as running too; only the attention read model carries the missing start.
      const runs = await logsOf(taskIdOf(key))
      expect(runs, 'a queued run already has its history row').toHaveLength(1)
      expect(runs[0]!.status).toBe('running')
    }

    // Step 4: a conversation bound to only a queued task shows "Queued to run" with a static clock, no spinner.
    await revealRow(queuedHubId)
    await parkPointer()
    await expectQueuedStatus(statusOf(queuedHubId))
    await rowFor(queuedHubId).hover()
    await parkPointer()
    await expectQueuedStatus(statusOf(queuedHubId))
    await expect(statusOf(queuedHubId)).not.toContainText(RUNNING)
    await screenshot('MP-198 queued conversation row')

    // Step 5: with three runs really running, the row shows "Running" and the queued sibling does not override it.
    await revealRow(runningHubId)
    await parkPointer()
    await expectRunningStatus(statusOf(runningHubId))
    await rowFor(runningHubId).hover()
    await parkPointer()
    await expectRunningStatus(statusOf(runningHubId))
    await expect(statusOf(runningHubId)).not.toContainText(QUEUED)
    await expectQueuedStatus(statusOf(queuedHubId))
    await screenshot('MP-198 running conversation row beside the queued one')

    // Step 6: the Overview counts the queued run as queued, not as running.
    await switchTo(queuedHubId)
    await openOverview()
    const queuedSection = await openAutomations()
    await expect(triggerOf(queuedSection)).toHaveText(/^Automations\s*1 queued$/)
    await expect(triggerOf(queuedSection)).not.toContainText('running')
    const queuedSoloRow = taskRow(queuedSection, queuedTasks[1]!.name)
    await expect(subtitleOf(queuedSoloRow)).toHaveAttribute('title', QUEUED)
    await expect(queuedSoloRow.locator(CLOCK_ICON)).toHaveCount(1)
    await expect(queuedSoloRow.locator(SPINNING)).toHaveCount(0)
    await screenshot('MP-198 Overview of the queued conversation')
    // Wait for the closing popup to clear before opening Overview for the next conversation.
    await page.keyboard.press('Escape')
    await expect(overview).toBeHidden()

    await switchTo(runningHubId)
    await openOverview()
    const runningSection = await openAutomations()
    await expect(triggerOf(runningSection)).toHaveText(
      new RegExp(`^Automations\\s*${AGENT_TASK_CONCURRENCY} running · 1 queued$`)
    )
    await expect(triggerOf(runningSection)).not.toContainText(`${AGENT_TASK_CONCURRENCY + 1} running`)
    for (const { name } of saturating) {
      const row = taskRow(runningSection, name)
      await expect(subtitleOf(row)).toHaveAttribute('title', /^Running \d+ min$/)
      await expect(row.locator(SPINNING)).toHaveCount(1)
      await expect(row.locator(CLOCK_ICON)).toHaveCount(0)
    }
    const queuedSiblingRow = taskRow(runningSection, queuedTasks[0]!.name)
    await expect(subtitleOf(queuedSiblingRow)).toHaveAttribute('title', QUEUED)
    await expect(queuedSiblingRow.locator(CLOCK_ICON)).toHaveCount(1)
    await expect(queuedSiblingRow.locator(SPINNING)).toHaveCount(0)
    await screenshot('MP-198 Overview of the running conversation')
    await page.keyboard.press('Escape')
    await expect(overview).toBeHidden()

    // Step 7: once the running ones finish, the queued runs start and the row follows.
    for (const { key, marker } of saturating) held.get(key)!.complete(runResult(marker))
    for (const { key } of saturating) {
      await expect.poll(async () => (await logsOf(taskIdOf(key))).at(-1)?.status, { timeout: 60_000 }).toBe('completed')
    }
    const started = new Map<string, MockChatRequest>()
    for (const { key, marker } of queuedTasks) started.set(key, await requestFor(marker, 3 * 60_000))
    await expect
      .poll(() => runStates(everyKey), { timeout: 30_000, message: 'the freed queue starts both queued runs' })
      .toEqual([...absentStates, 'started', 'started'])
    await revealRow(queuedHubId)
    await parkPointer()
    await expectRunningStatus(statusOf(queuedHubId))
    await screenshot('MP-198 queued conversation row once its run started')
    for (const { key, marker } of queuedTasks) started.get(key)!.complete(runResult(marker))
    for (const { key } of queuedTasks) {
      await expect.poll(async () => (await logsOf(taskIdOf(key))).at(-1)?.status, { timeout: 60_000 }).toBe('completed')
    }
    await expect
      .poll(() => runStates(everyKey), { timeout: 30_000, message: 'no run is active once every queued run finished' })
      .toEqual(everyKey.map(() => 'absent'))
    await expect(statusOf(queuedHubId)).not.toContainText(QUEUED)
    await expect(statusOf(queuedHubId)).not.toContainText(RUNNING)
    // Idle again: the row falls back to the task's next run.
    await expect(statusOf(queuedHubId)).toHaveText(/^(Today|Tomorrow) \d{2}:\d{2}$/)
    await screenshot('MP-198 queued conversation row after its run finished')
  } finally {
    const cleanupErrors: string[] = []
    try {
      for (const request of unclaimed) {
        try {
          request.complete(runResult('unclaimed'))
        } catch (error) {
          cleanupErrors.push(`Cannot answer an unclaimed mock request: ${String(error)}`)
        }
      }
      cleanupErrors.push(
        ...(await page
          .evaluate(
            async ({ agentId, taskIds, taskNames, agentName, providerId }) => {
              const errors: string[] = []
              const failure = (result: Extract<IpcResult<unknown>, { ok: false }>) =>
                `${result.error.code}: ${result.error.message}`
              if (agentId) {
                const sessions = await window.api.dataApi.request({
                  id: 'mp198-cleanup-sessions',
                  method: 'GET',
                  path: '/agent-sessions',
                  params: { limit: 200 }
                })
                if (sessions.status !== 200) errors.push(`Cannot list case sessions for cleanup (${sessions.status})`)
                const ownedSessions = (
                  (sessions.data as { items: AgentSessionEntity[] } | undefined)?.items ?? []
                ).filter((session) => session.agentId === agentId)
                // A run the mock model never answered (or still in flight) holds its Session: the purge drains it,
                // but only after the stream is aborted.
                for (const session of ownedSessions) {
                  const stopped = (await window.api.ipcApi.request('ai.stream.abort', {
                    topicId: `agent-session:${session.id}`
                  })) as IpcResult<void>
                  if (!stopped.ok) errors.push(`Cannot stop case session ${session.id} (${failure(stopped)})`)
                }
                // Deleting a task cancels its pending and running jobs, so no run outlives the case.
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
                id: 'mp198-delete-provider',
                method: 'DELETE',
                path: `/providers/${providerId}`
              })
              if (provider.status !== 204 && provider.status !== 404)
                errors.push(`Cannot delete case provider (${provider.status})`)
              const agents = await window.api.dataApi.request({
                id: 'mp198-verify-agents',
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
                id: 'mp198-verify-tasks',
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
                  id: 'mp198-verify-sessions',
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
            { agentId, taskIds: [...taskIds.values()], taskNames, agentName, providerId }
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
