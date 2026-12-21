import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import {
  AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY,
  AGENT_SESSION_TASK_EVENTS_CACHE_KEY,
  type AgentSessionBackgroundTasks,
  type AgentSessionTaskEvents
} from '@shared/ai/agentSessionBackgroundTasks'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { AgentSessionEntity, LatestAgentSessionResponse } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { CursorPaginationResponse } from '@shared/data/api/types'
import type { AgentEntity } from '@shared/data/types/agent'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { setOwnedMainWindowFocus } from '../../../../scripts/e2e/regression/debugBridge'
import { isPathInside } from '../../../../scripts/e2e/regression/paths'
import { isAlive, terminateExactProcess, waitForExit } from '../../../../scripts/e2e/regression/process'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import type { Platform } from '../../../../scripts/e2e/regression/types'
import { createAgent, selectAgentWorkspace } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const STOP_LABEL = 'Stop task'
const SLEEPER_LIFETIME_MS = 300_000
/** Stays alive until the runtime stops its background task; the exit file separates a natural exit from a kill. */
const SLEEPER_SOURCE = `import { writeFileSync } from 'node:fs'
const [marker, startFile, exitFile] = process.argv.slice(2)
writeFileSync(startFile, JSON.stringify({ pid: process.pid, startedAt: performance.timeOrigin }))
setTimeout(() => writeFileSync(exitFile, marker), ${SLEEPER_LIFETIME_MS})
`

interface OwnedProcess {
  pid: number
  ppid: number | null
  command: string
}

interface LaunchedTask {
  marker: string
  startFile: string
  exitFile: string
  command: string
  toolCallsBefore: number
  timeline: { sentAt: number; registeredAt: number; stoppableAt?: number; clickedAt?: number }
}

interface SleeperStart {
  pid: number
  startedAt: number
}

interface ToastEntry {
  role: string
  text: string
}

interface ToastRecorder {
  entries: ToastEntry[]
  stop: () => void
}

type ToastRecorders = Record<string, ToastRecorder | undefined>
type ToastBindings = Record<string, ((entry: ToastEntry) => void) | undefined>

const TOAST_BINDING = '__mp56Toast'
const TOAST_STATE = '__mp56Toasts'
const TOAST_RECORDER = {
  binding: TOAST_BINDING,
  state: TOAST_STATE,
  selector: '[aria-label="notifications"] [role="status"], [aria-label="notifications"] [role="alert"]'
}

/** Runs as an init script and once in the loaded document; it observes `document` because no body exists at init time. */
function installToastRecorder({ binding, state, selector }: typeof TOAST_RECORDER): void {
  const recorders = window as unknown as ToastRecorders
  const bindings = window as unknown as ToastBindings
  if (recorders[state]) return
  const report = (entry: ToastEntry) => bindings[binding]?.(entry)
  const entries: ToastEntry[] = []
  const record = () => {
    for (const node of document.querySelectorAll<HTMLElement>(selector)) {
      const entry = { role: node.getAttribute('role') ?? '', text: (node.textContent ?? '').trim() }
      if (entries.some((saved) => saved.role === entry.role && saved.text === entry.text)) continue
      entries.push(entry)
      report(entry)
    }
  }
  const observer = new MutationObserver(record)
  observer.observe(document, { childList: true, subtree: true, characterData: true })
  recorders[state] = { entries, stop: () => observer.disconnect() }
  record()
}

/** `ps aux | grep <needle>` equivalent per platform; the listing process itself never matches. */
function listProcessesContaining(needle: string, platform: Platform): OwnedProcess[] {
  if (platform === 'windows') {
    const pattern = needle.replace(/[`*?[\]]/g, '`$&')
    const script =
      `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${pattern}*' } | ` +
      'Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true
    }).trim()
    if (!output) return []
    const parsed = JSON.parse(output) as Record<string, unknown> | Record<string, unknown>[]
    return (Array.isArray(parsed) ? parsed : [parsed]).map((row) => ({
      pid: Number(row.ProcessId),
      ppid: Number(row.ParentProcessId) || null,
      command: String(row.CommandLine ?? '')
    }))
  }
  const output = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 20_000 })
  return output.split('\n').flatMap((line) => {
    if (!line.includes(needle)) return []
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }] : []
  })
}

function countToolCalls(items: AgentSessionMessageEntity[]): number {
  return items.reduce(
    (total, message) =>
      total +
      (message.data.parts?.filter((part) => part.type.startsWith('tool-') || part.type === 'dynamic-tool').length ?? 0),
    0
  )
}

async function readSleeperStart(task: LaunchedTask): Promise<SleeperStart | undefined> {
  try {
    const start = JSON.parse(await readFile(task.startFile, 'utf8')) as SleeperStart
    const valid =
      Number.isInteger(start.pid) && start.pid > 0 && Number.isFinite(start.startedAt) && start.startedAt > 0
    return valid ? start : undefined
  } catch {
    return undefined
  }
}

async function sleeperPid(task: LaunchedTask): Promise<number> {
  return (await readSleeperStart(task))?.pid ?? 0
}

export async function agentStopTaskCleanup(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const platform = app.record.platform
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const attachJson = (name: string, body: unknown) =>
    testInfo.attach(name, { body: JSON.stringify(body, null, 2), contentType: 'application/json' })
  const fileExists = async (path: string) =>
    readFile(path, 'utf8')
      .then(() => true)
      .catch(() => false)

  const agentName = app.resourceName(`Stop Task Agent ${Date.now()}`)
  const sleeperPath = join(app.paths.workspace, 'mp56-sleeper.mjs')
  if (!isPathInside(app.paths.workspace, sleeperPath))
    throw new Error('Case files must stay inside the owned workspace')
  const shellPath = (path: string) => path.replace(/\\/g, '/')
  const launched: LaunchedTask[] = []
  let workspaceId: string | undefined
  const previousNaming = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))

  // Toasts are transient, so a MutationObserver records every one. createAgent reloads the page, which destroys the
  // recorder's context: the ledger lives in the test process and an init script reinstalls the recorder after reloads.
  const toastLedger: ToastEntry[] = []
  await page.exposeFunction(TOAST_BINDING, (entry: ToastEntry) => {
    toastLedger.push(entry)
  })
  await page.addInitScript(installToastRecorder, TOAST_RECORDER)
  await page.evaluate(installToastRecorder, TOAST_RECORDER)
  /** The binding delivers each document's entries to the test process; the live list covers entries still in flight. */
  const toastEntries = async (): Promise<ToastEntry[]> => {
    const live = await page.evaluate(
      (state) => (window as unknown as ToastRecorders)[state]?.entries ?? [],
      TOAST_STATE
    )
    const seen = new Set<string>()
    return [...toastLedger, ...live].filter((entry) => {
      const key = JSON.stringify([entry.role, entry.text])
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  try {
    // Each finished turn auto-names the session through the managed CherryAI fallback (no naming model is configured
    // in CI), and this unsigned dev build cannot sign that request, which would toast an unrelated error alert.
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    await writeFile(sleeperPath, SLEEPER_SOURCE)
    const workspace = (await page.evaluate(
      ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
      { path: app.paths.workspace, name: app.workspaceName }
    )) as IpcResult<AgentWorkspaceEntity>
    if (!workspace.ok) throw new Error(`Cannot register case workspace: ${workspace.error.message}`)
    workspaceId = workspace.data.id

    // Mock model decision; the real Claude Agent runtime owns the background shell and its cleanup.
    const providerId = await ensureCustomChatProvider(app, page)
    await closeSettings(page)
    await createAgent(page, {
      name: agentName,
      runtime: 'Claude Agent',
      providerId,
      model: app.config.customProvider.chatModel,
      permission: 'Full Access'
    })
    const enableGateway = page.getByRole('button', { name: 'Enable', exact: true })
    await enableGateway.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => undefined)
    if (await enableGateway.isVisible()) await enableGateway.click()
    await selectAgentWorkspace(app, page)

    const view = page.locator('[data-ui~="agent.view"]:visible').first()
    const composer = view.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
    const send = view.getByRole('button', { name: 'Send', exact: true })
    const pause = view.getByRole('button', { name: 'Pause', exact: true })
    const messages = view.locator('[data-ui~="chat.message"]:visible')
    const overviewToggle = page.getByRole('button', { name: 'Overview', exact: true })
    const overviewDialog = page.getByRole('dialog', { name: 'Overview', exact: true })
    const shellSection = overviewDialog.getByRole('region', { name: 'Background commands', exact: true })
    const rowFor = (marker: string) => shellSection.locator('div.rounded-md.px-1.py-1').filter({ hasText: marker })
    const stopButtonFor = (marker: string) => rowFor(marker).getByRole('button', { name: STOP_LABEL, exact: true })
    const runningChip = view.locator('[aria-label="1 background task running"]')

    let sessionId: string | null = null
    const resolveSessionId = async () => {
      sessionId ??= await page.evaluate(async (name) => {
        const agents = await window.api.dataApi.request({
          id: 'mp56-agents',
          method: 'GET',
          path: '/agents',
          params: { limit: 500 }
        })
        const agent = ((agents.data as { items: AgentEntity[] }).items ?? []).find((item) => item.name === name)
        if (!agent) return null
        const latest = await window.api.dataApi.request({
          id: 'mp56-latest-session',
          method: 'GET',
          path: '/agent-sessions/latest',
          params: { agentId: agent.id }
        })
        return latest.status === 200 ? ((latest.data as LatestAgentSessionResponse).session?.id ?? null) : null
      }, agentName)
      return sessionId
    }
    const backgroundTasks = async () => {
      const id = await resolveSessionId()
      if (!id) return []
      return page.evaluate(async (key) => {
        const entry = (await window.api.cache.getAllShared())[key]
        return (entry?.value as AgentSessionBackgroundTasks | undefined) ?? []
      }, AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY(id))
    }
    const taskEvents = async () => {
      const id = await resolveSessionId()
      if (!id) return {}
      return page.evaluate(async (key) => {
        const entry = (await window.api.cache.getAllShared())[key]
        return (entry?.value as AgentSessionTaskEvents | undefined) ?? {}
      }, AGENT_SESSION_TASK_EVENTS_CACHE_KEY(id))
    }
    const taskStatus = async (marker: string) =>
      Object.values(await taskEvents()).find(
        (event) => event.title?.includes(marker) || event.description?.includes(marker)
      )?.status
    const toolCallCount = async () => {
      const id = await resolveSessionId()
      if (!id) return 0
      const result = await page.evaluate(
        (sessionId) =>
          window.api.dataApi.request({
            id: 'mp56-history',
            method: 'GET',
            path: `/agent-sessions/${sessionId}/messages`,
            params: { limit: 200 }
          }),
        id
      )
      if (result.status !== 200) throw new Error('Cannot read the case session history')
      const data = result.data as CursorPaginationResponse<AgentSessionMessageEntity>
      expect(data.nextCursor, 'The case conversation must fit in one history page').toBeUndefined()
      return countToolCalls(data.items)
    }
    const openOverview = async () => {
      if (!(await overviewDialog.isVisible())) await overviewToggle.click()
      await expect(overviewDialog).toBeVisible()
    }
    const closeOverview = async () => {
      if (await overviewDialog.isVisible()) await overviewToggle.click()
      await expect(overviewDialog).toBeHidden()
    }
    const processEvidence = async (label: string) => {
      const { marker } = launched.at(-1)!
      const matching = listProcessesContaining(marker, platform)
      await attachJson(label, {
        marker,
        matchingProcesses: matching,
        'ps aux | grep <workspace>': listProcessesContaining(app.paths.workspace, platform)
      })
      return matching
    }
    /** Sends the launch prompt; `quick` stops the task the moment its Stop button exists, before the turn ends. */
    const launch = async (quick: boolean): Promise<LaunchedTask> => {
      const marker = `MP56-${randomUUID().slice(0, 8)}`
      const task: LaunchedTask = {
        marker,
        startFile: join(app.paths.workspace, `${marker}.started.json`),
        exitFile: join(app.paths.workspace, `${marker}.exited`),
        command: '',
        toolCallsBefore: await toolCallCount(),
        timeline: { sentAt: 0, registeredAt: 0 }
      }
      task.command = `node "${shellPath(sleeperPath)}" ${marker} "${shellPath(task.startFile)}" "${shellPath(task.exitFile)}"`
      launched.push(task)
      await composer.fill(
        `Use the Bash tool exactly once to run this exact command in the background: \`${task.command}\` with the description ${marker}. Do not wait for it, poll it, or stop it. After the tool result reply with MP56_LAUNCHED.`
      )
      task.timeline.sentAt = Date.now()
      await send.click()
      if (quick) await openOverview()
      await expect
        .poll(() => backgroundTasks().then((tasks) => tasks.some((item) => item.description.includes(marker))), {
          timeout: 180_000,
          intervals: [250]
        })
        .toBe(true)
      task.timeline.registeredAt = Date.now()
      if (quick) {
        await expect(stopButtonFor(marker)).toBeVisible({ timeout: 60_000 })
        task.timeline.stoppableAt = Date.now()
      } else {
        await expect.poll(() => sleeperPid(task), { timeout: 60_000, intervals: [250] }).toBeGreaterThan(0)
      }
      return task
    }

    const verifyStopped = async (task: LaunchedTask, step: string) => {
      const { marker } = task
      const row = rowFor(marker)
      await expect(
        row.getByRole('img', { name: 'Cancelled', exact: true }),
        `${step}: status becomes stopped`
      ).toBeVisible({ timeout: 30_000 })
      await expect(row, `${step}: the stopped task keeps its row`).toHaveCount(1)
      await expect(
        row.getByRole('img', { name: 'Running', exact: true }),
        `${step}: status leaves running`
      ).toHaveCount(0)
      await expect(row.getByRole('button', { name: STOP_LABEL, exact: true }), `${step}: no second stop`).toHaveCount(0)
      await expect
        .poll(() => backgroundTasks().then((tasks) => tasks.some((item) => item.description.includes(marker))), {
          timeout: 30_000
        })
        .toBe(false)
      await expect.poll(() => taskStatus(marker), { timeout: 30_000 }).toBe('stopped')
      // The runtime must take the process tree down with the task. A late spawn (stop racing the launch)
      // or a natural exit (which writes the exit file) must not pass as a cleanup.
      await page.waitForTimeout(2_000)
      const pid = await sleeperPid(task)
      expect(await fileExists(task.exitFile), `${step}: the sleeper must be stopped, not time out`).toBe(false)
      await expect
        .poll(async () => listProcessesContaining(marker, platform).length + (pid > 0 && isAlive(pid) ? 1 : 0), {
          timeout: 10_000,
          intervals: [250]
        })
        .toBe(0)
      await expect(pause, `${step}: the input recovers`).toBeHidden({ timeout: 180_000 })
      await expect(send, `${step}: the input recovers`).toBeVisible()
      expect(await toolCallCount(), `${step}: no tool calls after the stop`).toBe(task.toolCallsBefore + 1)
      await expect(runningChip, `${step}: the composer no longer reports a running task`).toBeHidden()
      await screenshot(`${marker} stopped`)
    }

    // Step 2: stop a detached background task from the right status panel.
    const first = await launch(false)
    await expect(pause, 'the launch turn finishes').toBeHidden({ timeout: 180_000 })
    await expect(messages.filter({ has: page.getByText('MP56_LAUNCHED', { exact: true }) }).first()).toBeVisible()
    await expect(runningChip).toBeVisible()
    await expect(runningChip).toContainText(first.marker)
    await openOverview()
    await expect(rowFor(first.marker).getByRole('img', { name: 'Running', exact: true })).toBeVisible()
    await expect(stopButtonFor(first.marker)).toBeVisible()
    const firstPid = await sleeperPid(first)
    expect(isAlive(firstPid)).toBe(true)
    const running = await processEvidence('background process while the task runs')
    expect(running.some((owned) => owned.pid === firstPid && owned.command.includes(first.marker))).toBe(true)
    await screenshot('task running before Stop task')
    first.timeline.clickedAt = Date.now()
    await stopButtonFor(first.marker).click()
    await verifyStopped(first, 'Stop task button')
    await processEvidence('background process after Stop task')

    // Step 4: the session stays usable right after the stop, without a "task already running" error.
    await composer.fill('MP56 send a normal follow-up message: reply with MP56_FOLLOWUP_OK.')
    await send.click()
    await expect(messages.filter({ has: page.getByText('MP56_FOLLOWUP_OK', { exact: true }) })).toBeVisible({
      timeout: 120_000
    })
    await expect(pause).toBeHidden()
    await expect(send).toBeVisible()

    // Step 5: stop as soon as the task is stoppable, right after the background process started.
    const quick = await launch(true)
    const quickStop = stopButtonFor(quick.marker)
    const clickMark = `${quick.marker}-stop-click`
    await quickStop.evaluate((button, mark) => {
      button.addEventListener('click', () => performance.mark(mark), { capture: true, once: true })
    }, clickMark)
    await expect.poll(() => sleeperPid(quick), { timeout: 10_000, intervals: [50] }).toBeGreaterThan(0)
    const start = await readSleeperStart(quick)
    if (!start) throw new Error('Quick-stop sleeper did not record its start')
    expect(isAlive(start.pid)).toBe(true)
    await quickStop.click()
    quick.timeline.clickedAt = await page.evaluate((mark) => {
      const click = performance.getEntriesByName(mark, 'mark')[0]
      if (!click) throw new Error('Quick-stop button did not receive the click')
      performance.clearMarks(mark)
      return performance.timeOrigin + click.startTime
    }, clickMark)
    const elapsed = quick.timeline.clickedAt - start.startedAt
    await attachJson('quick stop timeline', {
      ...quick.timeline,
      processStartedAt: start.startedAt,
      elapsedMs: elapsed,
      launchTurnStillRunning: await pause.isVisible()
    })
    expect(elapsed, 'Stop task is issued after the background process starts').toBeGreaterThanOrEqual(0)
    expect(elapsed, 'Stop task is issued within a second of the background process starting').toBeLessThan(1_000)
    await verifyStopped(quick, 'Stop task right after launch')
    await processEvidence('background process after the quick stop')

    // Step 6: this build has no Escape-to-stop-task entry point; record what Escape does, then stop via the button.
    const escapeRun = await launch(false)
    await expect(pause, 'the launch turn finishes').toBeHidden({ timeout: 180_000 })
    await closeOverview()
    await composer.focus()
    await page.keyboard.press('Escape')
    await page.waitForTimeout(2_000)
    const escapeState = { taskStatus: await taskStatus(escapeRun.marker), chipVisible: await runningChip.isVisible() }
    await attachJson('task state after Escape', escapeState)
    testInfo.annotations.push({
      type: 'uncovered',
      description:
        'Step 6 (stop via Esc): the Agent composer has no Escape-to-stop-task entry point in this build; the Stop task ' +
        `button is the only control. Observed after Escape: ${JSON.stringify(escapeState)}. The task was then stopped through the button.`
    })
    await openOverview()
    await expect(stopButtonFor(escapeRun.marker)).toBeVisible()
    await stopButtonFor(escapeRun.marker).click()
    await verifyStopped(escapeRun, 'Stop task after Escape')
    await processEvidence('background process after Escape then Stop task')

    // Step 7: stop while the app window is in the background.
    const background = await launch(false)
    await expect(pause, 'the launch turn finishes').toBeHidden({ timeout: 180_000 })
    await openOverview()
    const blurred = await setOwnedMainWindowFocus(app.record, false)
    expect(blurred.focused, 'the main window leaves the foreground').toBe(false)
    await expect.poll(() => page.evaluate(() => document.hasFocus()), { timeout: 10_000 }).toBe(false)
    try {
      const backgroundRow = rowFor(background.marker)
      await expect(backgroundRow.getByRole('img', { name: 'Running', exact: true })).toBeVisible()
      expect(isAlive(await sleeperPid(background))).toBe(true)
      // Chromium's CDP input injector focuses the page before every injected mouse event, so a Playwright click
      // would flip document.hasFocus() on every platform; a DOM click keeps the real focus state observable.
      await backgroundRow
        .getByRole('button', { name: STOP_LABEL, exact: true })
        .evaluate((button: HTMLElement) => button.click())
      await expect(backgroundRow.getByRole('img', { name: 'Cancelled', exact: true })).toBeVisible({ timeout: 30_000 })
      expect(await page.evaluate(() => document.hasFocus()), 'the window stays in the background during the stop').toBe(
        false
      )
    } finally {
      await setOwnedMainWindowFocus(app.record, true)
    }
    await expect.poll(() => page.evaluate(() => document.hasFocus()), { timeout: 10_000 }).toBe(true)
    await verifyStopped(background, 'Stop task while backgrounded')
    await processEvidence('background process after Stop task in the background')
    await closeOverview()

    // Step 3 evidence for a reviewer: the per-platform process listings above stand in for Activity Monitor.
    testInfo.annotations.push({
      type: 'uncovered',
      description:
        'Step 3 (manual Activity Monitor / ps aux check): CI cannot open Activity Monitor. Verified instead with a ' +
        'command-line scan for the task marker plus the sleeper PID; see the "background process ..." JSON attachments.'
    })
    const recorded = await toastEntries()
    await attachJson('toasts', recorded)
    expect(
      recorded.filter((entry) => entry.role === 'alert'),
      'no error toast during the whole flow'
    ).toEqual([])
    expect(recorded.filter((entry) => /Failed to stop task|already running/i.test(entry.text))).toEqual([])
    expect(await toolCallCount(), 'exactly one launch per task and nothing after any stop').toBe(launched.length)
  } finally {
    await page
      .evaluate((state) => (window as unknown as ToastRecorders)[state]?.stop(), TOAST_STATE)
      .catch(() => undefined)
    // Restored first so a throwing cleanup step below cannot skip it; a restore failure joins the cleanup errors
    // instead of masking the original failure.
    const namingErrors = await page
      .evaluate((enabled) => window.api.preference.set('topic.naming.enabled', enabled), previousNaming)
      .then<string[], string[]>(
        () => [],
        (error: unknown) => [`Cannot restore topic naming preference: ${String(error)}`]
      )
    const cleanupErrors = await page
      .evaluate(async (name) => {
        const errors: string[] = []
        const agents = await window.api.dataApi.request({
          id: 'mp56-cleanup-agents',
          method: 'GET',
          path: '/agents',
          params: { limit: 500 }
        })
        if (agents.status !== 200) return ['Cannot list case agents for cleanup']
        const ownedAgents = ((agents.data as { items: AgentEntity[] }).items ?? []).filter(
          (agent) => agent.name === name
        )
        const sessions = await window.api.dataApi.request({
          id: 'mp56-cleanup-sessions',
          method: 'GET',
          path: '/agent-sessions',
          params: { limit: 200 }
        })
        if (sessions.status !== 200) return ['Cannot list case sessions for cleanup']
        const ownedSessions = ((sessions.data as { items: AgentSessionEntity[] }).items ?? []).filter((session) =>
          ownedAgents.some((agent) => agent.id === session.agentId)
        )
        for (const session of ownedSessions) {
          const stopped = (await window.api.ipcApi.request('ai.stream.abort', {
            topicId: `agent-session:${session.id}`
          })) as IpcResult<void>
          if (!stopped.ok) errors.push(`Cannot stop case session ${session.id}`)
        }
        for (const agent of ownedAgents) {
          const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
            agentId: agent.id,
            deleteSessions: true
          })) as IpcResult<{ deleted: boolean }>
          if (!deleted.ok || !deleted.data.deleted) errors.push(`Cannot delete case agent ${agent.id}`)
        }
        const remaining = await window.api.dataApi.request({
          id: 'mp56-verify-cleanup',
          method: 'GET',
          path: '/agents',
          params: { limit: 500 }
        })
        if (
          remaining.status !== 200 ||
          ((remaining.data as { items: AgentEntity[] }).items ?? []).some((agent) => agent.name === name)
        )
          errors.push('Cleanup left the case agent active')
        return errors
      }, agentName)
      .catch((error: unknown) => [String(error)])
    cleanupErrors.unshift(...namingErrors)
    if (workspaceId) {
      const workspaceErrors = await page
        .evaluate(async (workspaceId) => {
          const deleted = (await window.api.ipcApi.request('ai.agent.workspace.delete', { workspaceId })) as IpcResult<{
            deletedIds: string[]
          }>
          if (!deleted.ok) return [`Cannot delete case workspace ${workspaceId}: ${deleted.error.message}`]
          const remaining = await window.api.dataApi.request({
            id: 'mp56-verify-workspace-cleanup',
            method: 'GET',
            path: `/agent-workspaces/${workspaceId}`
          })
          return remaining.status === 404 ? [] : [`Case workspace ${workspaceId} was not confirmed deleted`]
        }, workspaceId)
        .catch((error: unknown) => [`Cannot clean up case workspace: ${String(error)}`])
      cleanupErrors.push(...workspaceErrors)
    }
    // Deleting the agent closes its runtime; anything still carrying a case marker is an orphan.
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 3_000))
    for (const task of launched) {
      for (const orphan of listProcessesContaining(task.marker, platform)) {
        cleanupErrors.push(`Orphaned background task process ${orphan.pid}: ${orphan.command}`)
        terminateExactProcess(orphan.pid, platform)
      }
      const pid = await sleeperPid(task)
      if (pid > 0 && !(await waitForExit(pid, 10_000))) cleanupErrors.push(`Sleeper ${pid} survived cleanup`)
      for (const file of [task.startFile, task.exitFile]) await rm(file, { force: true }).catch(() => undefined)
    }
    await rm(sleeperPath, { force: true }).catch(() => undefined)
    expect(cleanupErrors, 'cleanup leaves no case agents, sessions, workspace registration, or processes').toEqual([])
  }
}
