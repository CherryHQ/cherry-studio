import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { expect, type Page, type TestInfo } from '@playwright/test'
import { v7 as uuidv7 } from 'uuid'

import type { AgentTaskRunListItem, ScheduledTaskEntity } from '@shared/data/api/schemas/agents'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { OutputFor } from '@shared/ipc/types'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { isPathInside } from '../../../../scripts/e2e/regression/paths'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { builtinAssistantAgent } from '../helpers/agents'
import { openLaunchpadApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

const SCHEDULED_TASKS = 'Scheduled Tasks'
/** `scheduledTasks.recent.title`. */
const RECENT_RUNS = 'Recent runs'
/** `scheduledTasks.recent.more`. */
const SHOW_MORE = 'Show more'
/** `agent.tasks.logs.missed`. */
const MISSED = 'Missed'
/** A day of a run list: the sidebar's task groups are labelled `h2` and the upcoming block has no `aria-label`. */
const DAY_SECTIONS = 'section[aria-label]:has(> h3)'
const DAY_ROWS = `${DAY_SECTIONS} > div`

type RunKey = 'A' | 'B' | 'C' | 'D'
type SeededRun = {
  /** Planned fire time (`scheduled_at`). */
  scheduledAt: Date
  /** Actual start (`started_at`); null for a run that never started. */
  startedAt: Date | null
  finishedAt: Date | null
  status: 'completed' | 'missed'
  summary: string | null
}

/** Local wall-clock time `days` back from `today`; every date of the case shares that one reference day. */
const daysAgo = (today: Date, days: number, hour: number, minute = 0) => {
  const date = new Date(today)
  date.setDate(date.getDate() - days)
  date.setHours(hour, minute, 0, 0)
  return date
}

/**
 * MP-213: the Recent runs list and a task's own run list group runs by their actual local start day, falling back
 * to the planned time for a run that never started, with one header per day, days newest first and the runs of a
 * day newest first.
 *
 * Run A is planned for the newest day at 23:50 but started on the day before, B on the newest day, C on the
 * oldest day, and D never started (planned for the middle day). Ordered by planned time while grouping by actual
 * start (the defect), A would open the middle day, B would reopen the newest one and D would reopen the middle
 * one; served by effective start, the order is B, D, A, C: the newest day, then the middle day with D above A,
 * then the oldest. The days lie a few days back: never Today or Yesterday, and recent enough to outlive the daily
 * sweep that purges audit records older than 180 days. The scheduler only records real starts and no API writes a
 * historical run, so the four audit records are inserted into `agent_task_run` of the run-owned database; the
 * task, the DataApi reads, the page and both lists are real.
 */
export async function scheduledRunDayGrouping(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Real Electron UI, DataApi reads and SQLite audit table. The task is created through IpcApi for the built-in ' +
      'assistant Agent with a one-time trigger a day ahead, so nothing runs and no model is involved; the four run ' +
      'records are inserted into agent_task_run of the run-owned database while the app is running and read back ' +
      'through /agent-task-runs before the page is reloaded to show them.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'The renderer regrouping a page whose rows arrive interleaved (a run appended through includeRunId beyond ' +
      'the first page). With the real API order the days of a page are contiguous, so only the renderer unit test ' +
      'covers that path.'
  })
  const stamp = Date.now()
  const taskName = app.resourceName(`Day grouping ${stamp}`)
  const summaryOf = (key: RunKey) => `MP-213 run ${key} ${stamp}`
  const completed = (scheduledAt: Date, startedAt: Date, key: RunKey): SeededRun => ({
    scheduledAt,
    startedAt,
    finishedAt: new Date(startedAt.getTime() + 4 * 60_000),
    status: 'completed',
    summary: summaryOf(key)
  })
  /** The three days of the case, counted back from today. */
  const today = new Date()
  const latest = 3
  const middle = 4
  const oldest = 5
  const runs = new Map<RunKey, SeededRun>([
    ['A', completed(daysAgo(today, latest, 23, 50), daysAgo(today, middle, 10), 'A')],
    ['B', completed(daysAgo(today, latest, 9), daysAgo(today, latest, 9), 'B')],
    ['C', completed(daysAgo(today, oldest, 12), daysAgo(today, oldest, 12), 'C')],
    [
      'D',
      { scheduledAt: daysAgo(today, middle, 20), startedAt: null, finishedAt: null, status: 'missed', summary: null }
    ]
  ])
  /** The completed runs, by the summary their row shows. */
  const summaries: Array<[RunKey, string]> = [
    ['A', summaryOf('A')],
    ['B', summaryOf('B')],
    ['C', summaryOf('C')]
  ]
  /** Both lists are served newest effective start first: A follows D because it started on the middle day. */
  const expectedOrder: RunKey[] = ['B', 'D', 'A', 'C']
  /** The runs under each header, newest first: the latest day, the middle day (the missed D above A), the oldest. */
  const expectedDays: Array<{ ago: number; runs: RunKey[] }> = [
    { ago: latest, runs: ['B'] },
    { ago: middle, runs: ['D', 'A'] },
    { ago: oldest, runs: ['C'] }
  ]

  const agent = await builtinAssistantAgent(page)
  let task: ScheduledTaskEntity | undefined
  const runIds = new Map<string, RunKey>()
  const info = (await page.evaluate(() => window.api.ipcApi.request('app.get_info'))) as IpcResult<
    OutputFor<'app.get_info'>
  >
  if (!info.ok) throw new Error(`app.get_info failed: ${info.error.message}`)
  const databasePath = join(info.data.appDataPath, 'Data', 'cherrystudio.sqlite')
  expect(isPathInside(app.paths.profiles, databasePath), 'SQLite file must belong to the run profile').toBe(true)
  /** The app holds its own connection in WAL mode; a short transaction waits for the app's write lock. */
  const withDatabase = async <T>(work: (database: DatabaseSync) => T): Promise<T> => {
    const database = new DatabaseSync(databasePath)
    try {
      database.exec('PRAGMA foreign_keys = ON')
      database.exec('PRAGMA busy_timeout = 5000')
      return work(database)
    } finally {
      database.close()
    }
  }
  const listRuns = async (params: Record<string, string | number>) => {
    const response = await page.evaluate(
      (params) => window.api.dataApi.request({ id: 'mp213-runs', method: 'GET', path: '/agent-task-runs', params }),
      params
    )
    expect(response.status).toBe(200)
    return response.data as { items: AgentTaskRunListItem[]; total: number }
  }
  const keyOf = (item: AgentTaskRunListItem): RunKey | undefined => runIds.get(item.id)
  const daySections = page.locator(DAY_SECTIONS)
  /** The header of a day, formatted with the renderer's own locale. */
  const dayLabel = (ago: number): Promise<string> =>
    page.evaluate(
      (date) => new Date(date).toLocaleDateString(undefined, { month: 'long', day: 'numeric', weekday: 'short' }),
      daysAgo(today, ago, 12).toISOString()
    )
  /**
   * Every day section with the case's runs under it, in display order. Recent runs shows other tasks' rows too,
   * so `scoped` keeps only the rows naming the case's task; a completed run is known by its summary, the missed
   * one by its label.
   */
  const readGroups = async (scoped: boolean): Promise<Array<{ label: string | null; keys: Array<RunKey | null> }>> => {
    const sections = await daySections.all()
    return Promise.all(
      sections.map(async (section) => ({
        label: await section.getAttribute('aria-label'),
        keys: await section.locator(':scope > div').evaluateAll(
          (elements, { summaries, taskName, scoped, missed }) =>
            elements.flatMap((element) => {
              const text = (element as HTMLElement).textContent ?? ''
              if (scoped && !text.includes(taskName)) return []
              const summary = summaries.find(([, summary]) => text.includes(summary))
              return [summary ? summary[0] : text.includes(missed) ? 'D' : null]
            }),
          { summaries, taskName, scoped, missed: MISSED }
        )
      }))
    )
  }
  const expectGrouping = async (view: string, scoped: boolean): Promise<void> => {
    const groups = await readGroups(scoped)
    const labels = groups.map(({ label }) => label)
    expect(new Set(labels).size, `${view}: each day has one header`).toBe(labels.length)
    const positions: number[] = []
    for (const { ago, runs } of expectedDays) {
      const label = await dayLabel(ago)
      const matching = groups.filter((group) => group.label === label)
      expect(matching, `${view}: one header for ${label}`).toHaveLength(1)
      positions.push(labels.indexOf(label))
      expect(matching[0]!.keys, `${view}: runs under ${label}, newest first`).toEqual(runs)
    }
    expect(positions, `${view}: days from newest to oldest`).toEqual([...positions].sort((a, b) => a - b))
  }
  try {
    // Step 1: a task due a day ahead, then its four run records with the planned and actual times of the case.
    const created = (await page.evaluate(
      ({ agentId, name, at }) =>
        window.api.ipcApi.request('ai.agent.task.create', {
          agentId,
          name,
          prompt: `Report the current time in one sentence (${name}).`,
          trigger: { kind: 'once', at },
          workspace: { type: 'system' },
          timeoutMinutes: 2
        }),
      { agentId: agent.id, name: taskName, at: Date.now() + 24 * 60 * 60_000 }
    )) as IpcResult<ScheduledTaskEntity>
    expect(created.ok, JSON.stringify(created)).toBe(true)
    if (!created.ok) throw new Error(created.error.message)
    const createdTask = created.data
    task = createdTask
    expect(createdTask).toMatchObject({ agentId: agent.id, enabled: true, status: 'active' })
    await withDatabase((database) => {
      const insert = database.prepare(`INSERT INTO agent_task_run
        (id, task_id, agent_id, job_id, trigger, status, missed_count, scheduled_at, started_at, finished_at,
         report, summary, created_at, updated_at)
        VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'none', ?, ?, ?)`)
      database.exec('BEGIN IMMEDIATE')
      try {
        for (const [key, run] of runs) {
          const id = uuidv7()
          insert.run(
            id,
            createdTask.id,
            agent.id,
            run.status === 'missed' ? 'missed' : 'schedule',
            run.status,
            run.status === 'missed' ? 1 : null,
            run.scheduledAt.getTime(),
            run.startedAt?.getTime() ?? null,
            run.finishedAt?.getTime() ?? null,
            run.summary,
            run.scheduledAt.getTime(),
            run.scheduledAt.getTime()
          )
          runIds.set(id, key)
        }
        database.exec('COMMIT')
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
    })

    // Step 2: both run feeds page by effective start, so A sits between D and C.
    const ofTask = await listRuns({ taskId: createdTask.id, limit: 50 })
    expect(ofTask.total).toBe(runs.size)
    expect(ofTask.items.map(keyOf)).toEqual(expectedOrder)
    for (const item of ofTask.items) {
      const run = runs.get(keyOf(item)!)!
      expect(Date.parse(item.startedAt), `run ${keyOf(item)} is placed at its start, or its planned time`).toBe(
        (run.startedAt ?? run.scheduledAt).getTime()
      )
    }
    const ofEveryTask = await listRuns({ limit: 500 })
    expect(ofEveryTask.items.filter((item) => item.scheduleId === createdTask.id).map(keyOf)).toEqual(expectedOrder)
    await testInfo.attach('MP-213 seeded runs', {
      body: JSON.stringify({ task: createdTask.id, runs: ofTask.items }, null, 2),
      contentType: 'application/json'
    })

    // Step 3: Recent runs: one header per day, days newest first, each run under the day it started.
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-US')
    await openLaunchpadApp(page, SCHEDULED_TASKS)
    await expect(page.getByRole('heading', { level: 1, name: RECENT_RUNS, exact: true })).toBeVisible()
    const caseRows = page.locator(DAY_ROWS).filter({ hasText: taskName })
    const showMore = page.getByRole('button', { name: SHOW_MORE, exact: true })
    const allRows = page.locator(DAY_ROWS)
    await expect
      .poll(async () => (await caseRows.count()) > 0 || (await showMore.isVisible()), {
        message: 'the Recent runs list shows the seeded runs or a Show more button'
      })
      .toBe(true)
    // Earlier cases may leave runs in the shared profile; the case's runs are the oldest, so widen the page.
    for (let pages = 0; pages < 9 && (await caseRows.count()) < runs.size; pages++) {
      await expect(showMore, 'more runs can be loaded').toBeVisible()
      const before = await allRows.count()
      await showMore.click()
      await expect
        .poll(async () => await allRows.count(), { message: 'the run list widens after Show more' })
        .toBeGreaterThan(before)
    }
    await expect(caseRows).toHaveCount(runs.size)
    await expectGrouping('Recent runs', true)
    await screenshot('MP-213 recent runs grouped by actual start day')

    // Step 4: the task's own run list groups the same way.
    const showSidebar = page.getByRole('button', { name: 'Show Sidebar', exact: true })
    if (await showSidebar.isVisible()) await showSidebar.click()
    const taskRow = page
      .getByRole('region', { name: 'Active', exact: true })
      .getByRole('button')
      .filter({ hasText: taskName })
    await expect(taskRow).toHaveCount(1)
    await taskRow.click()
    await expect(page.getByRole('heading', { level: 1, name: taskName, exact: true })).toBeVisible()
    await expect(daySections).toHaveCount(expectedDays.length)
    await expectGrouping('The task run list', false)
    await screenshot('MP-213 task run list grouped by actual start day')
  } finally {
    const cleanupErrors: string[] = []
    if (task) {
      const { id: taskId, agentId } = task
      const removed = await page
        .evaluate(({ agentId, taskId }) => window.api.ipcApi.request('ai.agent.task.delete', { agentId, taskId }), {
          agentId,
          taskId
        })
        .then(
          (result) => result as IpcResult<void>,
          (error: unknown) => ({ ok: false, error: { code: 'CLEANUP', message: String(error) } }) as IpcResult<void>
        )
      if (!removed.ok) cleanupErrors.push(`Cannot delete case task: ${removed.error.message}`)
      // Deleting the task cascades its run records; remove any survivor so the case leaves no history behind.
      const survivors = await withDatabase((database) => {
        const { count } = database
          .prepare('SELECT count(*) AS count FROM agent_task_run WHERE task_id = ?')
          .get(taskId) as { count: number }
        database.prepare('DELETE FROM agent_task_run WHERE task_id = ?').run(taskId)
        return count
      }).catch((error: unknown) => {
        cleanupErrors.push(`Cannot remove case run records: ${String(error)}`)
        return 0
      })
      if (survivors !== 0) cleanupErrors.push(`${survivors} run records outlived the task delete`)
    }
    expect.soft(cleanupErrors, 'Case cleanup must not leave resources or mask the original failure').toEqual([])
  }
}
