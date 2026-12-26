import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import {
  AgentEntitySchema,
  type AgentTaskRunListItem,
  type ScheduledTaskEntity,
  type TaskRunLogEntity
} from '@shared/data/api/schemas/agents'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { openLaunchpadApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

const SCHEDULED_TASKS = 'Scheduled Tasks'
const RECENT_RUNS = en['scheduledTasks.recent.title']
/** The sr-only tail of a Recent runs row whose run kept its process. */
const VIEW_RUN_PROCESS = new RegExp(`${en['scheduledTasks.run.viewProcess']}$`)
const PROCESS_TITLE = en['scheduledTasks.process.title']
const RETENTION = en['scheduledTasks.process.retention']
/** `RETAINED_RUN_SESSION_MS`: a run that did not complete keeps its process for seven days. */
const CLEARS_IN = en['scheduledTasks.process.clearsIn_other'].replace('{{count}}', '7')
const FAILED = en['agent.tasks.logs.failed']
const CLOSE = en['common.close']
/** `formatRunWhen`: each run started within this case, so its heading shows a relative day and a clock time. */
const RUN_TIME = /^(Today|Yesterday|Tomorrow) \d{2}:\d{2}$/
/** Hover and keyboard focus share the Tooltip open delay; wait past it before asserting that nothing appeared. */
const TOOLTIP_QUIET_MS = 800
/** A day in ms: the seeded one-time tasks are due long after the case, so only "Run now" starts them. */
const DAY_MS = 24 * 60 * 60 * 1000
/** The long prefix both sibling tasks share; only their tails differ, which the clipped heading cannot show. */
const SHARED_PREFIX = `Daily digest ${'archive-'.repeat(16)}`
/** Where keyboard focus is, by the dialog's stops. */
const STOP = { taskName: 'task name', close: 'Close', closeIcon: 'close icon' } as const

type CaseTask = { key: string; name: string; hiddenTail: string | null; marker: string }

const MODEL_ID = 'mock-chat'
/** The provider error the mock upstream answers each run with; the run keeps it as its failure reason. */
const upstreamFailure = (key: string) =>
  `MP204-UPSTREAM-REJECTED-${key.toUpperCase()}: the mock provider refused this run`
/** The refusal for a request that carries no case marker; no step of the case expects such a request. */
const STRAY_FAILURE = 'MP204-UPSTREAM-REJECTED-STRAY: the mock provider refused a request outside the scripted runs'
const failureOf = (result: Extract<IpcResult<unknown>, { ok: false }>) =>
  `${result.error.code}: ${result.error.message}`

interface RefusingUpstream {
  readonly baseUrl: string
  readonly modelId: string
  /** The text of every chat completion body that reached the upstream, in arrival order. */
  readonly received: readonly string[]
  close(): Promise<void>
}

/**
 * `mockChatServer.fail()` answers a streaming run with a 200 SSE error frame, which the gateway relays as its
 * generic "Internal server error" outside development builds, so the refusal is an HTTP 500 that keeps its message.
 */
async function startRefusingUpstream(tasks: readonly CaseTask[]): Promise<RefusingUpstream> {
  const received: string[] = []
  // `helpers/http/server` reads `import.meta.dirname`, which the Playwright ESM loader rejects, so this is inline.
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'GET' && req.url?.split('?')[0] === '/v1/models') {
      send(200, { object: 'list', data: [{ id: MODEL_ID, object: 'model', created: 0, owned_by: 'mock' }] })
      return
    }
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const body = Buffer.concat(chunks).toString('utf8')
      received.push(body)
      const task = tasks.find((candidate) => body.includes(candidate.marker))
      send(500, {
        error: { message: task ? upstreamFailure(task.key) : STRAY_FAILURE, type: 'server_error', code: 'mock_error' }
      })
    })().catch(() => res.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('MP-204 mock upstream did not bind')
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    modelId: MODEL_ID,
    received,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
        server.closeAllConnections()
      })
  }
}

/**
 * MP-204: the Run process dialog of a scheduled task run reveals a clipped task name.
 *
 * The heading ellipsizes a long task name. Tasks can share a long prefix and differ only at the tail, so the
 * clipped heading could not tell two runs apart. Now the clipped name is a Tooltip trigger: hovering it or
 * reaching it from Close with Shift+Tab shows the full name, and it is the only tab stop the heading adds.
 * A name that fits gets no tooltip and no tab stop. Opening the dialog still focuses Close, and the run time,
 * the retention notice and the ordered process lines stay readable. Three one-time tasks of one Agent fail
 * against the loopback mock model, so each run keeps its process for the dialog.
 */
export async function scheduledRunProcessTaskNameTooltip(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Real Electron UI, scheduler, Pi runtime, IPC and persisted data: three one-time tasks of one Agent are ' +
      'seeded through IpcApi and started with "Run now". Only the Agent model is a loopback mock upstream, ' +
      'which answers each run with an HTTP 500 provider error so the run fails and keeps its process. Clipping ' +
      'is measured on the heading element (scrollWidth against clientWidth); tooltips are read by role.'
  })
  const stamp = Date.now()
  const providerId = `mp204-${stamp}`
  const agentName = app.resourceName('Process Agent')
  const tasks: CaseTask[] = [
    {
      key: 'west',
      name: app.resourceName(`${SHARED_PREFIX}-west-7391`),
      hiddenTail: '-west-7391',
      marker: `MP204-RUN-WEST-${stamp}`
    },
    {
      key: 'east',
      name: app.resourceName(`${SHARED_PREFIX}-east-7391`),
      hiddenTail: '-east-7391',
      marker: `MP204-RUN-EAST-${stamp}`
    },
    { key: 'digest', name: app.resourceName('Digest'), hiddenTail: null, marker: `MP204-RUN-DIGEST-${stamp}` }
  ]
  const [west, east, digest] = tasks
  const upstream = await startRefusingUpstream(tasks)
  const scheduled = new Map<string, ScheduledTaskEntity>()
  let agentId: string | undefined
  const previousNaming = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
  const logsOf = async (task: ScheduledTaskEntity): Promise<TaskRunLogEntity[]> => {
    const response = await page.evaluate(
      ({ agentId, taskId }) =>
        window.api.dataApi.request({
          id: 'mp204-logs',
          method: 'GET',
          path: `/agents/${agentId}/tasks/${taskId}/logs`
        }),
      { agentId: agentId!, taskId: task.id }
    )
    expect(response.status).toBe(200)
    return (response.data as { items: TaskRunLogEntity[] }).items
  }
  /** Waits for the run request carrying `marker` to reach the upstream, which refuses it on arrival. */
  const requestReachedUpstream = (marker: string, timeoutMs: number) =>
    expect
      .poll(() => upstream.received.some((body) => body.includes(marker)), {
        timeout: timeoutMs,
        message: `the run request carrying "${marker}" must reach the mock upstream`
      })
      .toBe(true)
  const recentHeading = page.getByRole('heading', { level: 1, name: RECENT_RUNS, exact: true })
  const rowFor = (name: string) => page.getByRole('button', { name: VIEW_RUN_PROCESS }).filter({ hasText: name })
  /** The accessible name is the title text followed by the task name and the run time. */
  const dialog = () => page.getByRole('dialog', { name: new RegExp(`^${PROCESS_TITLE}`) })
  const heading = () => dialog().getByRole('heading')
  /** The heading's name element: its DOM text is the full name even where it is clipped. */
  const nameIn = (name: string) => heading().getByText(name, { exact: true })
  const description = () => dialog().locator('[data-slot="dialog-description"]')
  const closeButton = () =>
    dialog().locator('[data-slot="dialog-footer"]').getByRole('button', { name: CLOSE, exact: true })
  const closeIcon = () => dialog().locator('[data-slot="dialog-close"]')
  const processList = () => dialog().getByRole('list')
  const tooltipFor = (name: string) => page.getByRole('tooltip').filter({ hasText: name })
  const widths = (name: Locator) =>
    name.evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }))
  /**
   * Rests the pointer on the footer Close button, which has no tooltip. Radix closes hoverable content only on a
   * pointer move after the leave that lands outside the trigger-to-content grace area, and it listens for that move
   * only after the pointermove of the same jump: one hover() of Close leaves a tooltip open, so the pointer stops in
   * the empty window corner, clear of any grace area, on the way.
   */
  const parkPointer = async () => {
    await closeButton().hover()
    await page.mouse.move(1, (await page.evaluate(() => window.innerHeight)) - 1)
    await closeButton().hover()
  }
  const focusedStop = () =>
    page.evaluate((stops) => {
      const element = document.activeElement
      if (!(element instanceof HTMLElement)) return 'none'
      const describe = (node: Element) =>
        `${node.tagName.toLowerCase()}${node.getAttribute('data-slot') ? `[${node.getAttribute('data-slot')}]` : ''}`
      if (element.closest('[data-slot="dialog-title"]')) {
        return element.matches('[data-slot="dialog-title"]') ? describe(element) : stops.taskName
      }
      if (element.closest('[data-slot="dialog-close"]')) return stops.closeIcon
      if (element.closest('[data-slot="dialog-footer"]')) return stops.close
      return describe(element)
    }, STOP)
  /** The stops Tab visits from the footer Close until the trapped focus returns to it. */
  const tabCycle = async (maxPresses = 8): Promise<string[]> => {
    const stops: string[] = []
    for (let presses = 0; presses < maxPresses; presses++) {
      await page.keyboard.press('Tab')
      const stop = await focusedStop()
      if (stop === STOP.close) return stops
      stops.push(stop)
    }
    throw new Error(`Tab never returned to Close: ${stops.join(' → ')}`)
  }
  /** The ordered process lines of a failed run; the failure reason is always the last line. */
  const expectProcessLines = async (task: CaseTask): Promise<string[]> => {
    const list = processList()
    await expect(list).toBeVisible()
    const lines = await list.getByRole('listitem').allTextContents()
    expect(lines.length, 'the process keeps at least the failure line').toBeGreaterThan(0)
    expect(lines.at(-1)).toMatch(new RegExp(upstreamFailure(task.key), 'i'))
    return lines
  }
  try {
    // A naming request would carry the case's text to the mock server outside the scripted runs.
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    await screenshot('MP-204 application before setup')
    const seeded = await page.evaluate(
      async ({ providerId, baseUrl, modelId }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp204-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP204 mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp204-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const model = await window.api.dataApi.request({
          id: 'mp204-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        return [provider.status, enabled.status, model.status]
      },
      { providerId, baseUrl: upstream.baseUrl, modelId: upstream.modelId }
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
      { name: agentName, model: createUniqueModelId(providerId, upstream.modelId) }
    )) as IpcResult<unknown>
    if (!agent.ok) throw new Error(agent.error.message)
    agentId = AgentEntitySchema.parse(agent.data).id

    // Step 1: two tasks sharing a long prefix with different tails, and one with a short name.
    for (const task of tasks) {
      const created = (await page.evaluate(
        ({ agentId, name, prompt, at }) =>
          window.api.ipcApi.request('ai.agent.task.create', {
            agentId,
            name,
            prompt,
            trigger: { kind: 'once', at },
            workspace: { type: 'system' },
            timeoutMinutes: 5
          }),
        {
          agentId,
          name: task.name,
          prompt: `Reply with one sentence that mentions ${task.marker} (MP-204 ${task.key}).`,
          at: Date.now() + DAY_MS
        }
      )) as IpcResult<ScheduledTaskEntity>
      expect(created.ok, `task "${task.name}" must be created`).toBe(true)
      if (!created.ok) throw new Error(created.error.message)
      scheduled.set(task.key, created.data)
    }
    // Seeded rows reach SQLite without a change broadcast and the renderer loads Agents, providers and models
    // on startup, so like the other seeded scenarios the page reloads before its UI reads them.
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-US')

    // Step 2: "Run now" each task once; the mock model refuses, so every run fails and keeps its process.
    const runs = new Map<string, TaskRunLogEntity>()
    for (const task of tasks) {
      const fired = (await page.evaluate(
        ({ agentId, taskId }) => window.api.ipcApi.request('ai.agent.task.run', { agentId, taskId }),
        { agentId, taskId: scheduled.get(task.key)!.id }
      )) as IpcResult<void>
      expect(fired.ok, `"Run now" of "${task.name}" must be accepted (${fired.ok ? '' : failureOf(fired)})`).toBe(true)
      await requestReachedUpstream(task.marker, 90_000)
      await expect
        .poll(async () => (await logsOf(scheduled.get(task.key)!))[0]?.status, {
          timeout: 60_000,
          message: `the run of "${task.name}" must fail`
        })
        .toBe('failed')
      const [run] = await logsOf(scheduled.get(task.key)!)
      expect(run.error, 'the run keeps the upstream failure as its reason').toMatch(
        new RegExp(upstreamFailure(task.key), 'i')
      )
      runs.set(task.key, run)
    }
    const listed = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'mp204-runs', method: 'GET', path: '/agent-task-runs', params: { limit: 200 } })
    )
    expect(listed.status).toBe(200)
    const listedRuns = (listed.data as { items: AgentTaskRunListItem[] }).items.filter((item) =>
      [...scheduled.values()].some((task) => task.id === item.scheduleId)
    )
    expect(listedRuns).toHaveLength(tasks.length)
    for (const task of tasks) {
      // A background run session without a report conversation is what makes the row offer "View run process".
      expect(listedRuns.find((run) => run.taskName === task.name)).toMatchObject({
        status: 'failed',
        sessionId: expect.any(String),
        reportSessionId: null
      })
    }
    await testInfo.attach('MP-204 seeded failed runs', {
      body: JSON.stringify([...runs.values()], null, 2),
      contentType: 'application/json'
    })
    await testInfo.attach('MP-204 upstream refusals', {
      body: JSON.stringify(
        tasks.map((task) => ({
          task: task.key,
          marker: task.marker,
          requests: upstream.received.filter((body) => body.includes(task.marker)).length,
          failure: upstreamFailure(task.key)
        })),
        null,
        2
      ),
      contentType: 'application/json'
    })

    // Step 3: the long name is clipped in the heading, Close keeps the initial focus and no tooltip is open.
    await openLaunchpadApp(page, SCHEDULED_TASKS)
    await expect(recentHeading).toBeVisible()
    for (const task of tasks) {
      await expect(rowFor(task.name)).toHaveCount(1)
      await expect(rowFor(task.name)).toContainText(FAILED)
    }
    await expect(rowFor(west.name)).toContainText(upstreamFailure(west.key))
    await screenshot('MP-204 recent runs listing the failed tasks')
    await rowFor(west.name).click()
    await expect(dialog()).toBeVisible()
    await parkPointer()
    const westName = nameIn(west.name)
    await expect(heading()).toContainText(PROCESS_TITLE)
    expect(await heading().evaluate((element) => element.textContent), 'the heading holds the full name').toContain(
      west.name
    )
    await expect(heading().getByText(RUN_TIME)).toBeVisible()
    const westWidths = await widths(westName)
    expect(
      westWidths.scroll,
      `the long task name must be clipped (scrollWidth ${westWidths.scroll}px, clientWidth ${westWidths.client}px)`
    ).toBeGreaterThan(westWidths.client + 1)
    await expect(westName).toHaveCSS('text-overflow', 'ellipsis')
    await expect(westName).toHaveAttribute('tabindex', '0')
    await expect(closeButton()).toBeFocused()
    await expect(westName).toHaveAttribute('data-state', 'closed')
    await page.waitForTimeout(TOOLTIP_QUIET_MS)
    await expect(page.getByRole('tooltip')).toHaveCount(0)
    await expect(description()).toContainText(RETENTION)
    await expect(description()).toContainText(CLEARS_IN)
    const westLines = await expectProcessLines(west)
    await testInfo.attach('MP-204 west process lines', { body: westLines.join('\n'), contentType: 'text/plain' })
    await screenshot('MP-204 run process dialog with the clipped task name')

    // Step 4: hovering the clipped name shows the full name, including the hidden tail.
    await westName.hover()
    const westTooltip = tooltipFor(west.name)
    await expect(westTooltip).toBeVisible()
    await expect(westTooltip).toHaveText(west.name)
    await expect(westTooltip).toContainText(west.hiddenTail!)
    await screenshot('MP-204 full task name tooltip on hover')
    await parkPointer()
    await expect(westTooltip).toHaveCount(0)

    // Step 5: Shift+Tab from Close reaches the name and shows the same tooltip; the name is the only extra stop.
    await expect(closeButton()).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(westName).toBeFocused()
    expect(
      await westName.evaluate((element) => element.matches(':focus-visible')),
      'Shift+Tab focus must be keyboard focus'
    ).toBe(true)
    await expect(westTooltip).toBeVisible()
    await expect(westTooltip).toHaveText(west.name)
    await screenshot('MP-204 full task name tooltip on keyboard focus')
    await page.keyboard.press('Tab')
    await expect(closeButton()).toBeFocused()
    await expect(westTooltip).toHaveCount(0)
    const longCycle = await tabCycle()
    expect(longCycle).toEqual([STOP.closeIcon, STOP.taskName])
    await closeButton().click()
    await expect(dialog()).toBeHidden()

    // Step 6: the sibling with the same prefix but another tail shows its own full name.
    await rowFor(east.name).click()
    await expect(dialog()).toBeVisible()
    await parkPointer()
    const eastName = nameIn(east.name)
    const eastWidths = await widths(eastName)
    expect(eastWidths.scroll, 'the sibling name is clipped too').toBeGreaterThan(eastWidths.client + 1)
    await expect(closeButton()).toBeFocused()
    await eastName.hover()
    await expect(tooltipFor(east.name)).toBeVisible()
    await expect(tooltipFor(east.name)).toHaveText(east.name)
    await expect(tooltipFor(east.name)).toContainText(east.hiddenTail!)
    await expect(page.getByRole('tooltip')).toHaveCount(1)
    await screenshot('MP-204 sibling task shows its own tail')
    await closeButton().click()
    await expect(dialog()).toBeHidden()

    // Step 7: a name that fits adds no tooltip and no tab stop; time, retention and process stay readable.
    await rowFor(digest.name).click()
    await expect(dialog()).toBeVisible()
    await parkPointer()
    const digestName = nameIn(digest.name)
    await expect(heading().getByText(RUN_TIME)).toBeVisible()
    const digestWidths = await widths(digestName)
    expect(
      digestWidths.scroll,
      `the short task name must fit (scrollWidth ${digestWidths.scroll}px, clientWidth ${digestWidths.client}px)`
    ).toBeLessThanOrEqual(digestWidths.client + 1)
    await expect(digestName).not.toHaveAttribute('tabindex')
    await expect(closeButton()).toBeFocused()
    await digestName.hover()
    await page.waitForTimeout(TOOLTIP_QUIET_MS)
    await expect(tooltipFor(digest.name)).toHaveCount(0)
    await parkPointer()
    await page.keyboard.press('Shift+Tab')
    await expect(digestName).not.toBeFocused()
    await expect(closeIcon()).toBeFocused()
    await expect(page.getByRole('tooltip')).toHaveCount(0)
    await page.keyboard.press('Tab')
    await expect(closeButton()).toBeFocused()
    const shortCycle = await tabCycle()
    expect(shortCycle).toEqual([STOP.closeIcon])
    expect(longCycle, 'the clipped name is the only tab stop a long name adds').toEqual([...shortCycle, STOP.taskName])
    await expect(description()).toContainText(RETENTION)
    await expect(description()).toContainText(CLEARS_IN)
    const digestLines = await expectProcessLines(digest)
    await testInfo.attach('MP-204 digest process lines', { body: digestLines.join('\n'), contentType: 'text/plain' })
    await screenshot('MP-204 fitting task name without tooltip')
    await closeButton().click()
    await expect(dialog()).toBeHidden()
  } finally {
    // Every step runs and reports: a throwing cleanup step would skip the rest and replace the step
    // that failed first with its own error, so the verdict is a soft assertion after everything ran.
    const cleanupErrors: string[] = []
    try {
      if (
        await dialog()
          .isVisible()
          .catch(() => false)
      )
        await page.keyboard.press('Escape').catch(() => undefined)
    } finally {
      try {
        cleanupErrors.push(
          ...(await page
            .evaluate(
              async ({ agentId, tasks, agentName, providerId }) => {
                const errors: string[] = []
                // Browser side: the Node helpers of this file are not available here.
                const failureOf = (result: { ok: false; error: { code: string; message: string } }) =>
                  `${result.error.code}: ${result.error.message}`
                if (agentId) {
                  // A run cancelled mid-flight holds its Session: the purge drains it, but only after the stream
                  // is aborted.
                  const sessions = await window.api.dataApi.request({
                    id: 'mp204-cleanup-sessions',
                    method: 'GET',
                    path: '/agent-sessions',
                    params: { agentId, limit: 200 }
                  })
                  if (sessions.status !== 200) errors.push(`Cannot list case sessions for cleanup (${sessions.status})`)
                  const owned = (sessions.data as { items: Array<{ id: string }> } | undefined)?.items ?? []
                  for (const session of owned) {
                    const stopped = (await window.api.ipcApi.request('ai.stream.abort', {
                      topicId: `agent-session:${session.id}`
                    })) as IpcResult<void>
                    if (!stopped.ok) errors.push(`Cannot stop case session ${session.id} (${failureOf(stopped)})`)
                  }
                  // Deleting a task cancels its pending and running jobs, so no run outlives the case.
                  for (const task of tasks) {
                    const removed = (await window.api.ipcApi.request('ai.agent.task.delete', {
                      agentId,
                      taskId: task.id
                    })) as IpcResult<void>
                    if (!removed.ok) errors.push(`Cannot delete case task ${task.id} (${failureOf(removed)})`)
                  }
                  const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
                    agentId,
                    deleteSessions: true
                  })) as IpcResult<{ deleted: boolean }>
                  if (!deleted.ok) errors.push(`Cannot delete case agent (${failureOf(deleted)})`)
                  else if (!deleted.data.deleted) errors.push('Case agent was not active, so the purge removed nothing')
                }
                const provider = await window.api.dataApi.request({
                  id: 'mp204-delete-provider',
                  method: 'DELETE',
                  path: `/providers/${providerId}`
                })
                if (provider.status !== 204 && provider.status !== 404)
                  errors.push(`Cannot delete case provider (${provider.status})`)
                const remaining = await window.api.dataApi.request({
                  id: 'mp204-verify-tasks',
                  method: 'GET',
                  path: '/agent-tasks',
                  params: { limit: 500 }
                })
                const names = tasks.map((task) => task.name)
                if (
                  remaining.status !== 200 ||
                  ((remaining.data as { items: ScheduledTaskEntity[] } | undefined)?.items ?? []).some((task) =>
                    names.includes(task.name)
                  )
                )
                  errors.push('Cleanup left case tasks active')
                const agents = await window.api.dataApi.request({
                  id: 'mp204-verify-agents',
                  method: 'GET',
                  path: '/agents',
                  params: { limit: 500 }
                })
                if (
                  agents.status !== 200 ||
                  ((agents.data as { items: Array<{ name: string }> } | undefined)?.items ?? []).some(
                    (agent) => agent.name === agentName
                  )
                )
                  errors.push('Cleanup left the case agent active')
                return errors
              },
              { agentId, tasks: [...scheduled.values()], agentName, providerId }
            )
            .catch((error: unknown) => [String(error)]))
        )
      } finally {
        try {
          await page.evaluate((enabled) => window.api.preference.set('topic.naming.enabled', enabled), previousNaming)
        } catch (error) {
          cleanupErrors.push(`Cannot restore topic naming preference: ${String(error)}`)
        } finally {
          await upstream.close()
        }
      }
    }
    expect.soft(cleanupErrors, 'Case cleanup must not leave resources or mask the original failure').toEqual([])
  }
}
