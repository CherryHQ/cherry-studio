import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import {
  ScheduledTaskEntitySchema,
  type ScheduledTaskDetail,
  type ScheduledTaskEntity
} from '@shared/data/api/schemas/agents'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { builtinAssistantAgent } from '../helpers/agents'
import { openLaunchpadApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

const SCHEDULED_TASKS = 'Scheduled Tasks'
const SHOW_SIDEBAR = 'Show Sidebar'
/** en-US labels; the regression fixture pins the English locale. */
const EDIT_TITLE = en['settings.scheduledTasks.editTitle']
const EDIT = en['common.edit']
const SAVE = en['agent.tasks.save']
const FREQUENCY = en['agent.tasks.frequency.label']
const CUSTOM_INTERVAL = en['agent.tasks.schedule.interval']
const INTERVAL = en['agent.tasks.schedule.intervalMinutes']
const PAUSED = en['agent.tasks.status.paused']
const intervalSummary = (minutes: string) => en['agent.tasks.schedule.summary.interval'].replace('{{count}}', minutes)
const TWO_MINUTES = 120_000

/**
 * Saved sub-minute intervals that rounding to whole minutes turned into "2", each with the exact minutes the
 * editor must show (at most five decimal places).
 */
const INTERVALS = [
  { label: 'Every 90 seconds', ms: 90_000, minutes: '1.5' },
  { label: 'Nearly two minutes', ms: 119_999, minutes: '1.99998' }
] as const

type SeededTask = { id: string; agentId: string; name: string; ms: number; minutes: string }

/**
 * MP-242 (PR #26293): the scheduled task edit dialog shows a saved Custom interval that is not a whole number of
 * minutes with its exact minutes (90000 ms as 1.5, 119999 ms as 1.99998) instead of rounding it to 2, saving
 * without any change keeps the stored trigger, and changing the value to 2 saves 120000 ms.
 */
export async function scheduledTaskIntervalPrecision(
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
        'Two Custom interval tasks of the built-in assistant Agent are seeded through IpcApi with the sub-minute ' +
        'trigger the Agent cron tool persists for `every: "1m30s"` (90000 ms) and with 119999 ms, then paused at ' +
        'once so neither fires and no model request happens. The Scheduled Tasks list, the edit dialog, the task ' +
        'commands and the persisted triggers are real Electron UI, IPC and data.'
    },
    {
      type: 'uncovered',
      description:
        'Creating the 90-second task through a live Agent cron tool call and the cron tool result card, which also ' +
        'shows the minutes: both need a model turn, and MP-145 covers the tool path. The tasks stay paused during ' +
        'the case; the edit dialog is the same for an active task.'
    }
  )
  const agent = await builtinAssistantAgent(page)
  const tasks: SeededTask[] = []
  /**
   * `GET /agent-tasks/:taskId` answers the task detail, which adds `runSummary` and `recentOutcomes` to the keys
   * the strict `ScheduledTaskEntitySchema` accepts, so the response is cast, as the other task scenarios do.
   */
  const readTask = async (taskId: string): Promise<ScheduledTaskDetail> => {
    const response = await page.evaluate(
      (taskId) => window.api.dataApi.request({ id: 'mp242-read', method: 'GET', path: `/agent-tasks/${taskId}` }),
      taskId
    )
    expect(response.status, `task ${taskId} must be readable`).toBe(200)
    return response.data as ScheduledTaskDetail
  }
  try {
    // Step 1: seed one paused task per interval through the command the cron tool's task creation ends in.
    for (const { label, ms, minutes } of INTERVALS) {
      const name = app.resourceName(label)
      const created = (await page.evaluate(
        ({ agentId, name, ms }) =>
          window.api.ipcApi.request('ai.agent.task.create', {
            agentId,
            name,
            prompt: `Report the current time in one sentence (${name}).`,
            trigger: { kind: 'interval', ms },
            workspace: { type: 'system' },
            timeoutMinutes: null
          }),
        { agentId: agent.id, name, ms }
      )) as IpcResult<ScheduledTaskEntity>
      expect(created.ok, `task "${name}" must be created`).toBe(true)
      if (!created.ok) throw new Error(created.error.message)
      const task = ScheduledTaskEntitySchema.parse(created.data)
      expect(task.trigger).toEqual({ kind: 'interval', ms })
      tasks.push({ id: task.id, agentId: task.agentId, name, ms, minutes })
      const paused = (await page.evaluate(
        ({ agentId, taskId }) => window.api.ipcApi.request('ai.agent.task.pause', { agentId, taskId }),
        { agentId: task.agentId, taskId: task.id }
      )) as IpcResult<ScheduledTaskEntity>
      expect(paused.ok && paused.data.status === 'paused', `task "${name}" must be paused so it cannot fire`).toBe(true)
    }

    // Step 2: open the Scheduled Tasks app; the list pane may start collapsed.
    await page.reload()
    await openLaunchpadApp(page, SCHEDULED_TASKS)
    const showSidebar = page.getByRole('button', { name: SHOW_SIDEBAR, exact: true })
    const pausedGroup = page.getByRole('region', { name: PAUSED, exact: true })
    await expect(showSidebar.or(pausedGroup)).toBeVisible()
    if (await showSidebar.isVisible()) await showSidebar.click()
    const dialog = page.getByRole('dialog', { name: EDIT_TITLE, exact: true })
    const interval = dialog.getByRole('spinbutton', { name: INTERVAL, exact: true })
    const save = dialog.getByRole('button', { name: SAVE, exact: true })
    const card = (name: string): Locator => pausedGroup.getByRole('button').filter({ hasText: name })
    const heading = (name: string) => page.getByRole('heading', { level: 1, name, exact: true })
    /** The edit dialog of the selected task, opened from the detail toolbar. */
    const editFromToolbar = async (name: string): Promise<void> => {
      await heading(name).locator('..').getByRole('button', { name: EDIT, exact: true }).click()
      await expect(dialog).toBeVisible()
    }
    /** The edit dialog of a list row, opened from its More menu; the pane may have collapsed again. */
    const editFromRowMenu = async (name: string): Promise<void> => {
      if (await showSidebar.isVisible()) await showSidebar.click()
      await page.getByRole('button', { name: `More ${name}`, exact: true }).click()
      await page.getByRole('menuitem', { name: EDIT, exact: true }).click()
      await expect(dialog).toBeVisible()
    }

    // Step 3: both entry points show the exact minutes; an unchanged save keeps the stored interval.
    for (const [index, task] of tasks.entries()) {
      const row = card(task.name)
      await expect(row).toHaveCount(1)
      await expect(row, 'the list summary shows the exact minutes').toContainText(intervalSummary(task.minutes))
      await row.click()
      await expect(heading(task.name)).toBeVisible()
      const openEditor = index === 0 ? editFromToolbar : editFromRowMenu
      await openEditor(task.name)
      await expect(dialog.getByRole('combobox', { name: FREQUENCY, exact: true })).toContainText(CUSTOM_INTERVAL)
      await expect(interval, 'the editor shows the exact minutes, not the rounded 2').toHaveValue(task.minutes)
      await screenshot(`MP-242 editor shows ${task.minutes} minutes for a ${task.ms} ms interval`)

      // Step 4: saving without any change keeps the stored trigger.
      await save.click()
      await expect(dialog).toBeHidden()
      expect((await readTask(task.id)).trigger, 'an unchanged save keeps the stored interval').toEqual({
        kind: 'interval',
        ms: task.ms
      })

      // Step 5: changing the value to 2 saves a two-minute interval.
      await openEditor(task.name)
      await expect(interval).toHaveValue(task.minutes)
      await interval.fill('2')
      await expect(interval).toHaveValue('2')
      await save.click()
      await expect(dialog).toBeHidden()
      expect((await readTask(task.id)).trigger, 'entering 2 saves two minutes').toEqual({
        kind: 'interval',
        ms: TWO_MINUTES
      })
      await expect(row, 'the list summary follows the saved interval').toContainText(intervalSummary('2'))
      await screenshot(`MP-242 ${task.ms} ms interval saved as two minutes`)
    }
  } finally {
    // Every step runs and reports: a throwing cleanup step would skip the rest and replace the step
    // that failed first with its own error, so the verdict is a soft assertion after everything ran.
    const cleanupErrors = await page
      .evaluate(
        async ({ tasks }) => {
          const errors: string[] = []
          for (const { agentId, id } of tasks) {
            const removed = (await window.api.ipcApi.request('ai.agent.task.delete', {
              agentId,
              taskId: id
            })) as IpcResult<void>
            if (!removed.ok) errors.push(`Cannot delete case task ${id}: ${removed.error.message}`)
          }
          const remaining = await window.api.dataApi.request({
            id: 'mp242-cleanup',
            method: 'GET',
            path: '/agent-tasks',
            params: { limit: 500 }
          })
          if (remaining.status !== 200) errors.push(`Cannot list tasks after cleanup (status ${remaining.status})`)
          const names = new Set(tasks.map(({ name }) => name))
          for (const task of (remaining.data as { items: ScheduledTaskEntity[] } | undefined)?.items ?? [])
            if (names.has(task.name)) errors.push(`Cleanup left case task ${task.name} active`)
          return errors
        },
        { tasks }
      )
      .catch((error: unknown) => [String(error)])
    expect.soft(cleanupErrors, 'Case cleanup must not leave tasks or mask the original failure').toEqual([])
  }
}
