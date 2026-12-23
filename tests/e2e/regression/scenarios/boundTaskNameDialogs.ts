import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { ScheduledTaskEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AgentSessionEntitySchema } from '@shared/data/api/schemas/agentSessions'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { builtinAssistantAgent } from '../helpers/agents'
import { selectSidebarApp } from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

/** Names carrying the markup, interpolation and entity characters i18next used to parse or interpolate. */
const LITERAL = {
  conversation: 'Inbox <b>{name}</b> & more',
  tasks: ['Daily <i>digest</i> {x}', 'Weekly </name> report <review>'],
  singleConversation: 'Chat </name> < review >',
  singleTask: 'Solo {task} & <digest>'
} as const

const TASK_HINT = "The task and its run history will be deleted. Restoring the conversation won't bring them back."
const TASKS_HINT = "The tasks and their run history will be deleted. Restoring the conversation won't bring them back."

/**
 * Matches the description paragraph of either bound-task wording, singular or plural. The anchor holds for the
 * paragraph only: a dialog's text starts with its title, so filtering the dialog by this regex never matches.
 */
const BOUND_DESCRIPTION = /^This conversation is bound to scheduled tasks? /

const descriptionOf = (dialog: Locator) => dialog.locator('p').filter({ hasText: BOUND_DESCRIPTION })

/** Tag name of every element below `node`; a name parsed as markup would add elements to the text-only parts. */
const elementTags = (node: Locator) =>
  node.evaluate((element) => [...element.querySelectorAll('*')].map((child) => child.tagName))

/** The archive title names the conversation verbatim as its only element, in bold. */
async function expectArchiveTitle(dialog: Locator, conversationName: string): Promise<void> {
  const heading = dialog.getByRole('heading')
  await expect(heading).toHaveCount(1)
  expect(await elementTags(heading), 'a conversation name parsed as markup would add elements').toEqual(['STRONG'])
  expect(await heading.locator('strong').textContent(), 'the conversation name is bold and verbatim').toBe(
    conversationName
  )
  expect(await heading.evaluate((element) => element.textContent)).toBe(`Archive ${conversationName}?`)
}

/**
 * `BoundTaskDeleteOption` of the archive and the permanent delete dialog: every bound task name is verbatim,
 * bold and the only element of the description; the en-US conjunction stays outside the bold names.
 */
async function expectBoundTaskOption(dialog: Locator, taskNames: readonly string[]): Promise<Locator> {
  const several = taskNames.length > 1
  const description = descriptionOf(dialog)
  await expect(description).toHaveCount(1)
  expect(await elementTags(description), 'a task name parsed as markup would add elements').toEqual(
    taskNames.map(() => 'STRONG')
  )
  expect(await description.locator('strong').allTextContents(), 'each task name is bold and verbatim').toEqual(
    taskNames
  )
  // en-US joins a list with " and ".
  const list = taskNames.join(' and ')
  expect(await description.evaluate((element) => element.textContent)).toBe(
    several
      ? `This conversation is bound to scheduled tasks ${list}. Each task you keep starts a new conversation on its next run.`
      : `This conversation is bound to scheduled task ${list}. If you keep the task, its next run starts a new conversation.`
  )
  const checkbox = dialog.getByRole('checkbox', {
    name: several ? 'Also delete these scheduled tasks' : 'Also delete this scheduled task',
    exact: true
  })
  await expect(checkbox).toBeEnabled()
  await expect(checkbox).not.toBeChecked()
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeEnabled()
  return checkbox
}

/**
 * MP-189: archiving or permanently deleting a conversation that scheduled tasks are bound to asks first, and
 * the dialog shows the conversation name (archive title) and every bound task name (description) verbatim.
 * Literal `<...>`, `{...}` and `&` in a name used to be parsed as markup or interpolated by `Trans`; now each
 * name is one bold text node, several names are joined by the list conjunction, and the "also delete the task"
 * option with the Archive / Cancel buttons keep working.
 */
export async function boundTaskNameDialogs(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Two conversations of the built-in assistant and three scheduled tasks bound to them are seeded through ' +
      'DataApi and IpcApi; their one-time triggers lie a day ahead, so no run and no model request happens. The ' +
      'session list, context menu, popup dialogs and the archived or deleted records are real.'
  })
  const preferences = await page.evaluate(async () => ({
    mode: await window.api.preference.get('agent.session.display_mode'),
    menuMode: await window.api.preference.get('menu.presentation_mode')
  }))
  const agent = await builtinAssistantAgent(page)
  const multi = {
    name: app.resourceName(LITERAL.conversation),
    tasks: [app.resourceName(LITERAL.tasks[0]), app.resourceName(LITERAL.tasks[1])] as [string, string]
  }
  const single = { name: app.resourceName(LITERAL.singleConversation), task: app.resourceName(LITERAL.singleTask) }
  const sessions: string[] = []
  const tasks: Array<{ id: string; agentId: string }> = []
  const read = (path: string) =>
    page.evaluate((path) => window.api.dataApi.request({ id: 'mp189-read', method: 'GET', path }), path)
  const statusOf = async (path: string) => (await read(path)).status
  const boundTasks = async (): Promise<ScheduledTaskEntity[]> => {
    const response = await read('/agent-task-conversations')
    expect(response.status).toBe(200)
    return response.data as ScheduledTaskEntity[]
  }
  try {
    // Step 1: two conversations; two tasks bind the first, one task binds the second.
    await page.evaluate(() =>
      window.api.preference.setMultiple({ 'agent.session.display_mode': 'agent', 'menu.presentation_mode': 'cherry' })
    )
    const createSession = async (name: string): Promise<AgentSessionEntity> => {
      const response = await page.evaluate(
        ({ agentId, name }) =>
          window.api.dataApi.request({
            id: 'mp189-session',
            method: 'POST',
            path: '/agent-sessions',
            body: { agentId, name, workspace: { type: 'system' } }
          }),
        { agentId: agent.id, name }
      )
      expect(response.status, `conversation "${name}" must be created`).toBe(201)
      const session = AgentSessionEntitySchema.parse(response.data)
      sessions.push(session.id)
      return session
    }
    const bindTask = async (name: string, sessionId: string): Promise<ScheduledTaskEntity> => {
      const result = (await page.evaluate(
        ({ agentId, name, sessionId, at }) =>
          window.api.ipcApi.request('ai.agent.task.create', {
            agentId,
            name,
            prompt: `Report the current time in one sentence (${name}).`,
            trigger: { kind: 'once', at },
            workspace: { type: 'system' },
            timeoutMinutes: 2,
            reuseSession: true,
            reuseSessionId: sessionId
          }),
        { agentId: agent.id, name, sessionId, at: Date.now() + 24 * 60 * 60 * 1000 }
      )) as IpcResult<ScheduledTaskEntity>
      expect(result.ok, `task "${name}" must bind the conversation`).toBe(true)
      if (!result.ok) throw new Error(result.error.message)
      tasks.push({ id: result.data.id, agentId: result.data.agentId })
      return result.data
    }
    const multiSession = await createSession(multi.name)
    const singleSession = await createSession(single.name)
    const [firstTask, secondTask, singleTask] = [
      await bindTask(multi.tasks[0], multiSession.id),
      await bindTask(multi.tasks[1], multiSession.id),
      await bindTask(single.task, singleSession.id)
    ]
    expect([firstTask.reuseSessionId, secondTask.reuseSessionId, singleTask.reuseSessionId]).toEqual([
      multiSession.id,
      multiSession.id,
      singleSession.id
    ])
    const bound = await boundTasks()
    const boundToMulti = bound.filter((task) => task.reuseSessionId === multiSession.id).map((task) => task.name)
    expect([...boundToMulti].sort()).toEqual([...multi.tasks].sort())
    expect(bound.filter((task) => task.reuseSessionId === singleSession.id).map((task) => task.name)).toEqual([
      single.task
    ])
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-US')
    await selectSidebarApp(page, 'Work')
    const view = page.locator('[data-ui~="agent.view"]:visible')
    const showSidebar = view.getByRole('button', { name: 'Show Sidebar', exact: true })
    if (await showSidebar.isVisible()) await showSidebar.click()
    const list = page.getByTestId('resource-list-session').filter({ visible: true }).last()
    const row = (name: string) => list.getByTestId('agent-session-row').filter({ hasText: name })
    const agentGroup = list
      .locator('div[class~="group/resource-list-group"]')
      .filter({ has: page.getByRole('button', { name: agent.name, exact: true }) })
      .filter({ has: page.getByRole('button', { name: 'New task', exact: true, includeHidden: true }) })
    const revealRow = async (name: string) => {
      await revealVirtualized(page, list.getByRole('listbox'), agentGroup)
      await expect(agentGroup).toHaveCount(1)
      // A collapsed agent group hides its conversations; the chevron keeps that state.
      const expand = agentGroup.getByRole('button', { name: 'Expand', exact: true })
      if (await expand.isVisible()) await expand.click()
      await revealVirtualized(page, list.getByRole('listbox'), row(name))
      await expect(row(name)).toHaveCount(1)
      await expect(row(name)).toBeVisible()
    }
    /**
     * "Delete Permanently" carries its shortcut as assistive text, so its name is a prefix match. A dialog is named
     * by its title (aria-labelledby), so the exact title selects it whatever its description says.
     */
    const openDialog = async (name: string, action: RegExp, title: string) => {
      await row(name).click({ button: 'right' })
      await page.getByRole('menuitem', { name: action }).click()
      const dialog = page.getByRole('dialog', { name: title, exact: true })
      await expect(dialog).toBeVisible()
      return dialog
    }

    // Step 2: archiving the conversation bound to two tasks asks first.
    await revealRow(multi.name)
    const dialog = await openDialog(multi.name, /^Archive$/, `Archive ${multi.name}?`)

    // Step 3: the title and the description show every name verbatim, each name bold and joined by "and".
    await expectArchiveTitle(dialog, multi.name)
    const checkbox = await expectBoundTaskOption(dialog, boundToMulti)
    const archive = dialog.getByRole('button', { name: 'Archive', exact: true })
    await expect(archive).toBeEnabled()
    await screenshot('MP-189 archive dialog with two bound tasks')

    // Step 4: the option and the buttons keep working; Cancel keeps the conversation and its tasks.
    await checkbox.check()
    await expect(dialog.getByText(TASKS_HINT, { exact: true })).toBeVisible()
    await screenshot('MP-189 archive dialog with the task deletion checked')
    await checkbox.uncheck()
    await expect(dialog.getByText(TASKS_HINT, { exact: true })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(await statusOf(`/agent-sessions/${multiSession.id}`)).toBe(200)
    expect(await statusOf(`/agent-tasks/${firstTask.id}`)).toBe(200)
    expect(await statusOf(`/agent-tasks/${secondTask.id}`)).toBe(200)

    // The permanent delete dialog shares the task option; its title is a plain string too. Cancel keeps everything.
    const deleteTitle = `Permanently delete "${multi.name}"?`
    const deleteDialog = await openDialog(multi.name, /^Delete Permanently/, deleteTitle)
    await expect(deleteDialog.getByRole('heading')).toHaveText(deleteTitle)
    const deleteCheckbox = await expectBoundTaskOption(deleteDialog, boundToMulti)
    await deleteCheckbox.check()
    await expect(deleteDialog.getByText(TASKS_HINT, { exact: true })).toBeVisible()
    await deleteDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(deleteDialog).toBeHidden()
    expect(await statusOf(`/agent-sessions/${multiSession.id}`)).toBe(200)

    // One bound task reads in the singular; Archive with the option deletes that task with the conversation.
    await revealRow(single.name)
    const singleDialog = await openDialog(single.name, /^Archive$/, `Archive ${single.name}?`)
    await expectArchiveTitle(singleDialog, single.name)
    const singleCheckbox = await expectBoundTaskOption(singleDialog, [single.task])
    await singleCheckbox.check()
    await expect(singleDialog.getByText(TASK_HINT, { exact: true })).toBeVisible()
    await screenshot('MP-189 archive dialog with one bound task checked')
    await singleDialog.getByRole('button', { name: 'Archive', exact: true }).click()
    await expect(singleDialog).toBeHidden()
    await expect(row(single.name)).toHaveCount(0)
    await expect
      .poll(() => statusOf(`/agent-sessions/${singleSession.id}`), {
        message: 'Archive moves the conversation to the Recycle Bin'
      })
      .toBe(404)
    await expect
      .poll(() => statusOf(`/agent-tasks/${singleTask.id}`), { message: 'the checked option deletes the bound task' })
      .toBe(404)
    const deletedByUi = tasks.findIndex(({ id }) => id === singleTask.id)
    if (deletedByUi >= 0) tasks.splice(deletedByUi, 1)
    expect(await statusOf(`/agent-tasks/${firstTask.id}`), 'an unchecked task of another conversation stays').toBe(200)
    expect(await statusOf(`/agent-sessions/${multiSession.id}`)).toBe(200)
    expect((await boundTasks()).some((task) => task.reuseSessionId === singleSession.id)).toBe(false)
  } finally {
    // Every step runs and reports: a throwing cleanup step would skip the rest and replace the step
    // that failed first with its own error, so the verdict is a soft assertion after everything ran.
    const cleanupErrors: string[] = []
    let cleanupPage = page
    await app
      .mainWindow()
      .then((current) => {
        cleanupPage = current
      })
      .catch(() => undefined)
    try {
      cleanupErrors.push(
        ...(await cleanupPage
          .evaluate(
            async ({ tasks, sessions, taskNames }) => {
              const errors: string[] = []
              const failure = (result: Extract<IpcResult<unknown>, { ok: false }>) =>
                `${result.error.code}: ${result.error.message}`
              for (const { agentId, id } of tasks) {
                const removed = (await window.api.ipcApi.request('ai.agent.task.delete', {
                  agentId,
                  taskId: id
                })) as IpcResult<void>
                if (!removed.ok) errors.push(`Cannot delete case task ${id} (${failure(removed)})`)
              }
              const active = (await window.api.ipcApi.request('ai.agent.session.delete_permanently', {
                sessionIds: sessions
              })) as IpcResult<{ deletedIds: string[] }>
              if (!active.ok) errors.push(`Cannot delete case conversations (${failure(active)})`)
              const trashed = (await window.api.ipcApi.request('ai.agent.session.delete', {
                sessionIds: sessions,
                permanent: true
              })) as IpcResult<{ deletedIds: string[] }>
              if (!trashed.ok) errors.push(`Cannot purge archived case conversations (${failure(trashed)})`)
              const purged = new Set([
                ...(active.ok ? active.data.deletedIds : []),
                ...(trashed.ok ? trashed.data.deletedIds : [])
              ])
              for (const id of sessions) if (!purged.has(id)) errors.push(`Cannot purge case conversation ${id}`)
              const remaining = await window.api.dataApi.request({
                id: 'mp189-cleanup-tasks',
                method: 'GET',
                path: '/agent-tasks',
                params: { limit: 500 }
              })
              if (
                remaining.status !== 200 ||
                ((remaining.data as { items: ScheduledTaskEntity[] } | undefined)?.items ?? []).some((task) =>
                  taskNames.includes(task.name)
                )
              )
                errors.push('Cleanup left case tasks active')
              return errors
            },
            { tasks, sessions, taskNames: [...multi.tasks, single.task] }
          )
          .catch((error: unknown) => [String(error)]))
      )
    } finally {
      try {
        await cleanupPage.evaluate(
          (preferences) =>
            window.api.preference.setMultiple({
              'agent.session.display_mode': preferences.mode,
              'menu.presentation_mode': preferences.menuMode
            }),
          preferences
        )
      } catch (error) {
        cleanupErrors.push(`Cannot restore list preferences: ${String(error)}`)
      }
    }
    expect.soft(cleanupErrors, 'Case cleanup must not leave resources or mask the original failure').toEqual([])
  }
}
