import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AgentEntitySchema, type ScheduledTaskEntity } from '@shared/data/api/schemas/agents'
import { AgentSessionEntitySchema, type AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentSessionWorkspaceSource, AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { AgentEntity } from '@shared/data/types/agent'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { test } from '../fixture'
import { ensureCustomChatProvider } from '../helpers/models'
import { openLaunchpadApp } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const SCHEDULED_TASKS = 'Scheduled Tasks'
/** en-us labels; the regression fixture pins the English locale. */
const CREATE_TITLE = en['settings.scheduledTasks.createTitle']
const ADD_TASK = en['scheduledTasks.add']
const BIND_AGENT = en['agent.channels.bindAgent']
const NAME = en['agent.tasks.name.label']
const SAVE = en['agent.tasks.save']
const RUN_MODE = en['agent.tasks.runMode.label']
const EXISTING_SESSION = en['agent.tasks.runMode.existing.label']
const NEW_SESSION = en['agent.tasks.runMode.new.label']
const SESSION = en['agent.tasks.runMode.conversation.label']
const CREATE_ON_FIRST_RUN = en['agent.tasks.runMode.conversation.new']
const PROJECT = en['agent.session.display.workdir']
const NO_PROJECT = en['agent.session.workspace_selector.no_project']
const UNNAMED = en['common.unnamed']
const SHOW_SIDEBAR = 'Show Sidebar'
const INTERVAL_MINUTES = 24 * 60

/**
 * MP-222: the scheduled task form picks the conversation a task is bound to (PR #28008).
 *
 * "Each run" defaults to "New session", which has no conversation picker. "Use existing session" shows the
 * "Session" picker, which defaults to "Create one on the first run" and lists only the chosen Agent's own
 * conversations by name (an untitled one as "Unnamed"); another Agent's conversation is absent. Choosing one and
 * saving stores it as the task's `reuseSessionId`, and the task follows the conversation's project, which locks
 * the Project selector while any conversation is chosen, a project-less one included ("No project"). Choosing
 * "Create one on the first run" unbinds the conversation and unlocks the Project selector. After picking another
 * project, the task saves with `reuseSession` on, no `reuseSessionId` and the picked project.
 */
export async function scheduledTaskBoundConversation(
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
        'The project, both Agents and their conversations are seeded through IpcApi and DataApi; the custom chat ' +
        'provider of the run only gives the Agents a model, and no turn runs. The Scheduled Tasks form, the Session ' +
        'picker, the Project selector, the saved tasks and the bound-conversation read model are real Electron UI, ' +
        'IPC and persisted data.'
    },
    {
      type: 'uncovered',
      description:
        'Entry point: Agent configuration → Scheduled Tasks → New task → Create manually opens the same form with the ' +
        'Agent fixed; only the Scheduled Tasks app\'s "Add scheduled task" entry is exercised. A run delivering its ' +
        'result to the chosen conversation needs a model turn and is covered by MP-145 and MP-198; this case stops ' +
        'at the persisted binding.'
    }
  )
  const ownerName = app.resourceName('Bound Session Agent')
  const outsiderName = app.resourceName('Outsider Agent')
  const inboxName = app.resourceName('Inbox')
  const hubName = app.resourceName('Project hub')
  const foreignName = app.resourceName('Foreign conversation')
  const boundTaskName = app.resourceName('Bound to project hub')
  const clearedTaskName = app.resourceName('Unbound with another project')
  const promptOf = (marker: string) => `Reply with one sentence that mentions ${marker} (MP-222).`
  const agentIds: string[] = []
  const taskRefs: Array<{ agentId: string; id: string }> = []
  let ownerId = ''
  let workspaceId: string | undefined
  let hubId = ''
  const read = (path: string, params?: Record<string, number>) =>
    page.evaluate(({ path, params }) => window.api.dataApi.request({ id: 'mp222-read', method: 'GET', path, params }), {
      path,
      params
    })
  const showSidebar = page.getByRole('button', { name: SHOW_SIDEBAR, exact: true })
  const addTask = page.getByRole('button', { name: ADD_TASK, exact: true })
  const dialog = page.getByRole('dialog', { name: CREATE_TITLE, exact: true })
  const runMode = dialog.getByRole('radiogroup', { name: RUN_MODE, exact: true })
  const existingRadio = runMode.getByRole('radio', { name: new RegExp(`^${EXISTING_SESSION}`) })
  const newRadio = runMode.getByRole('radio', { name: new RegExp(`^${NEW_SESSION}`) })
  const sessionPicker = dialog.getByRole('combobox', { name: SESSION, exact: true })
  const projectTrigger = dialog.getByRole('button', { name: PROJECT, exact: true })
  /** The open Session picker: the one listbox that offers the create-on-first-run choice. */
  const sessionOptions = () =>
    page.getByRole('listbox').filter({ has: page.getByRole('option', { name: CREATE_ON_FIRST_RUN, exact: true }) })
  /** Opens the create form for the case Agent, the way a user does through the Agent picker. */
  const openCreateForm = async (): Promise<void> => {
    // Selecting a saved task collapses the list pane; its toggle brings "Add scheduled task" back.
    await expect(addTask.or(showSidebar)).toBeVisible()
    if (await showSidebar.isVisible()) await showSidebar.click()
    await addTask.click()
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: BIND_AGENT, exact: true }).click()
    await page.getByRole('option').filter({ hasText: ownerName }).first().click()
    await expect(dialog.getByRole('button', { name: BIND_AGENT, exact: true })).toHaveText(ownerName)
    await expect(runMode).toBeVisible()
  }
  const fillAndSave = async (name: string, prompt: string): Promise<void> => {
    await dialog.getByRole('textbox', { name: NAME, exact: true }).fill(name)
    await dialog.locator('[contenteditable="true"]').first().fill(prompt)
    // Keep both enabled tasks from running while the scenario checks their bindings.
    await dialog.getByRole('combobox', { name: en['agent.tasks.frequency.label'], exact: true }).click()
    await page.getByRole('option', { name: en['agent.tasks.schedule.interval'], exact: true }).click()
    await dialog
      .getByRole('spinbutton', { name: en['agent.tasks.schedule.intervalMinutes'], exact: true })
      .fill(String(INTERVAL_MINUTES))
    await dialog.getByRole('button', { name: SAVE, exact: true }).click()
    await expect(dialog).toBeHidden()
  }
  /** The persisted task called `name`: exactly one, once the create has reached the task list. */
  const findTask = async (name: string): Promise<ScheduledTaskEntity> => {
    let found: ScheduledTaskEntity[] = []
    await expect
      .poll(
        async () => {
          const response = await read('/agent-tasks', { limit: 500 })
          if (response.status !== 200) return -1
          found = ((response.data as { items: ScheduledTaskEntity[] } | undefined)?.items ?? []).filter(
            (task) => task.name === name
          )
          return found.length
        },
        { message: `task "${name}" is listed exactly once` }
      )
      .toBe(1)
    return found[0]!
  }
  const boundTasks = async (): Promise<ScheduledTaskEntity[]> => {
    const response = await read('/agent-task-conversations')
    expect(response.status).toBe(200)
    return (response.data as ScheduledTaskEntity[] | undefined) ?? []
  }
  try {
    await test.step('1) Seed a project, the owning Agent, another Agent and their conversations', async () => {
      const registered = (await page.evaluate(
        ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
        { path: app.paths.workspace, name: app.workspaceName }
      )) as IpcResult<AgentWorkspaceEntity>
      if (!registered.ok) {
        throw new Error(`Project "${app.workspaceName}" was not registered: ${registered.error.message}`)
      }
      workspaceId = registered.data.id
      const providerId = await ensureCustomChatProvider(app, page)
      await closeSettings(page)
      const createAgent = async (name: string): Promise<string> => {
        const created = (await page.evaluate(
          ({ name, model }) =>
            window.api.ipcApi.request('ai.agent.create', {
              name,
              model,
              type: 'pi-durable',
              configuration: { permission_mode: 'bypassPermissions' }
            }),
          { name, model: createUniqueModelId(providerId, app.config.customProvider.chatModel) }
        )) as IpcResult<unknown>
        if (!created.ok) throw new Error(`Agent "${name}" was not created: ${created.error.message}`)
        const id = AgentEntitySchema.parse(created.data).id
        agentIds.push(id)
        return id
      }
      const createSession = async (
        agentId: string,
        name: string,
        workspace: AgentSessionWorkspaceSource
      ): Promise<AgentSessionEntity> => {
        const response = await page.evaluate(
          ({ agentId, name, workspace }) =>
            window.api.dataApi.request({
              id: 'mp222-session',
              method: 'POST',
              path: '/agent-sessions',
              body: { agentId, name, workspace }
            }),
          { agentId, name, workspace }
        )
        expect(response.status, `conversation "${name}" of ${agentId} must be created`).toBe(201)
        return AgentSessionEntitySchema.parse(response.data)
      }
      ownerId = await createAgent(ownerName)
      const outsiderId = await createAgent(outsiderName)
      // The owner keeps three conversations: one without a project, one in the case project, one untitled.
      await createSession(ownerId, inboxName, { type: 'system' })
      const hub = await createSession(ownerId, hubName, { type: 'user', workspaceId })
      hubId = hub.id
      await createSession(ownerId, '', { type: 'system' })
      await createSession(outsiderId, foreignName, { type: 'system' })
      expect(hub, 'the project conversation belongs to the owner and the case project').toMatchObject({
        agentId: ownerId,
        workspaceId,
        workspace: { type: 'user', id: workspaceId }
      })
      // Seeded rows reach SQLite without a change broadcast the mounted Agent picker follows, so the page
      // reloads before its UI reads them.
      await page.reload()
      await expect(page.locator('html')).toHaveAttribute('lang', 'en-US')
      await openLaunchpadApp(page, SCHEDULED_TASKS)
    })

    await test.step('2) "Each run" shows the Session picker only for "Use existing session", listing just the Agent\'s own conversations', async () => {
      await openCreateForm()
      await expect(newRadio).toBeChecked()
      await expect(existingRadio).not.toBeChecked()
      await expect(sessionPicker, 'a new session per run has nothing to pick').toHaveCount(0)
      await screenshot('MP-222 new task form defaults to a new session per run')

      await existingRadio.click()
      await expect(existingRadio).toBeChecked()
      await expect(sessionPicker).toBeVisible()
      await expect(sessionPicker).toBeEnabled()
      await expect(sessionPicker, 'nothing is bound until a conversation is chosen').toHaveText(CREATE_ON_FIRST_RUN)
      await screenshot('MP-222 existing session shows the picker with its default')

      await newRadio.click()
      await expect(sessionPicker, '"New session" hides the picker').toHaveCount(0)

      await existingRadio.click()
      await sessionPicker.click()
      const options = sessionOptions()
      await expect(options).toBeVisible()
      await expect(options.getByRole('option', { name: hubName, exact: true })).toBeVisible()
      await expect(options.getByRole('option', { name: UNNAMED, exact: true })).toBeVisible()
      const listed = (await options.getByRole('option').allTextContents()).map((text) => text.trim()).sort()
      expect(listed, "only the chosen Agent's conversations, by name, plus the create-on-first-run choice").toEqual(
        [CREATE_ON_FIRST_RUN, UNNAMED, hubName, inboxName].sort()
      )
      expect(listed, "another Agent's conversation is not offered").not.toContain(foreignName)
      await screenshot("MP-222 session picker lists the Agent's own conversations only")
    })

    await test.step('3) A chosen conversation brings its project and locks the selector; the saved task is bound', async () => {
      await sessionOptions().getByRole('option', { name: hubName, exact: true }).click()
      await expect(sessionPicker).toHaveText(hubName)
      await expect(projectTrigger, 'the run works where the chosen conversation works').toHaveText(app.workspaceName)
      await expect(projectTrigger, 'a chosen conversation keeps its own project').toBeDisabled()
      await screenshot('MP-222 chosen conversation brings its project and locks the selector')

      await fillAndSave(boundTaskName, promptOf('bound'))
      const task = await findTask(boundTaskName)
      taskRefs.push({ agentId: task.agentId, id: task.id })
      expect(task, 'the task stores the chosen conversation and follows its project').toMatchObject({
        agentId: ownerId,
        enabled: true,
        status: 'active',
        reuseSession: true,
        reuseSessionId: hubId,
        workspace: { type: 'user', workspaceId }
      })
      expect(
        (await boundTasks()).filter(({ id }) => id === task.id),
        'the bound-conversation read model lists the task with its conversation'
      ).toEqual([expect.objectContaining({ id: task.id, agentId: ownerId, reuseSessionId: hubId })])
    })

    await test.step('4) Unbinding the conversation frees the Project selector; another project keeps reuse without a binding', async () => {
      await openCreateForm()
      await existingRadio.click()
      await sessionPicker.click()
      await sessionOptions().getByRole('option', { name: inboxName, exact: true }).click()
      await expect(sessionPicker).toHaveText(inboxName)
      await expect(projectTrigger, 'a conversation without a project works in no project').toHaveText(NO_PROJECT)
      await expect(projectTrigger, 'a chosen conversation locks the selector even without a project').toBeDisabled()
      await screenshot('MP-222 conversation without a project shows no project and keeps the selector locked')

      await sessionPicker.click()
      await sessionOptions().getByRole('option', { name: CREATE_ON_FIRST_RUN, exact: true }).click()
      await expect(sessionPicker, 'create on the first run unbinds the conversation').toHaveText(CREATE_ON_FIRST_RUN)
      await expect(projectTrigger, 'unbinding leaves the task where the conversation worked').toHaveText(NO_PROJECT)
      await expect(projectTrigger, 'no chosen conversation leaves the selector free').toBeEnabled()
      await screenshot('MP-222 create on the first run frees the project selector')

      await projectTrigger.click()
      await page.locator(`[data-option-id="${workspaceId}"]`).first().click()
      await expect(projectTrigger).toHaveText(app.workspaceName)
      await expect(sessionPicker, 'another project keeps no conversation chosen').toHaveText(CREATE_ON_FIRST_RUN)
      await expect(projectTrigger, 'without a chosen conversation the picked project stays editable').toBeEnabled()
      await screenshot('MP-222 another project is picked with the conversation unbound')

      await fillAndSave(clearedTaskName, promptOf('cleared'))
      const task = await findTask(clearedTaskName)
      taskRefs.push({ agentId: task.agentId, id: task.id })
      expect(task, 'reuse stays on while no conversation is bound; the picked project is kept').toMatchObject({
        agentId: ownerId,
        enabled: true,
        status: 'active',
        reuseSession: true,
        reuseSessionId: null,
        workspace: { type: 'user', workspaceId }
      })
    })

    await test.step('5) Only the task with a chosen conversation is bound', async () => {
      const response = await read('/agent-tasks', { limit: 500 })
      expect(response.status).toBe(200)
      const own = ((response.data as { items: ScheduledTaskEntity[] } | undefined)?.items ?? []).filter(
        (task) => task.agentId === ownerId
      )
      expect(own.map(({ name }) => name).sort()).toEqual([boundTaskName, clearedTaskName].sort())
      for (const task of own) {
        expect(
          Date.parse(task.nextRun ?? ''),
          `Next run for "${task.name}" is outside the test window`
        ).toBeGreaterThan(Date.now() + 3_600_000)
      }
      const bound = (await boundTasks()).filter((task) => task.agentId === ownerId)
      expect(
        bound.map(({ name }) => name),
        'the task saved without a conversation is not bound'
      ).toEqual([boundTaskName])
    })
  } finally {
    // Every step runs and reports: a throwing cleanup step would skip the rest and replace the step
    // that failed first with its own error, so the verdict is a soft assertion after everything ran.
    const cleanupErrors: string[] = []
    cleanupErrors.push(
      ...(await page
        .evaluate(
          async ({ agentIds, taskRefs, workspaceId, agentNames, taskNames }) => {
            const errors: string[] = []
            const failure = (result: Extract<IpcResult<unknown>, { ok: false }>) =>
              `${result.error.code}: ${result.error.message}`
            // Deleting a task cancels its pending and running jobs, so no run outlives the case.
            for (const { agentId, id } of taskRefs) {
              const removed = (await window.api.ipcApi.request('ai.agent.task.delete', {
                agentId,
                taskId: id
              })) as IpcResult<void>
              if (!removed.ok) errors.push(`Cannot delete case task ${id} (${failure(removed)})`)
            }
            if (agentIds.length > 0) {
              const sessions = await window.api.dataApi.request({
                id: 'mp222-cleanup-sessions',
                method: 'GET',
                path: '/agent-sessions',
                params: { limit: 200 }
              })
              if (sessions.status !== 200) errors.push(`Cannot list case sessions for cleanup (${sessions.status})`)
              const owned = ((sessions.data as { items: AgentSessionEntity[] } | undefined)?.items ?? []).filter(
                (session) => agentIds.includes(session.agentId ?? '')
              )
              // A run the mock model never answered (or still in flight) holds its Session: the purge drains it,
              // but only after the stream is aborted.
              for (const session of owned) {
                const stopped = (await window.api.ipcApi.request('ai.stream.abort', {
                  topicId: `agent-session:${session.id}`
                })) as IpcResult<void>
                if (!stopped.ok) errors.push(`Cannot stop case session ${session.id} (${failure(stopped)})`)
              }
            }
            for (const agentId of agentIds) {
              const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
                agentId,
                deleteSessions: true
              })) as IpcResult<{ deleted: boolean }>
              if (!deleted.ok) errors.push(`Cannot delete case agent ${agentId} (${failure(deleted)})`)
              else if (!deleted.data.deleted)
                errors.push(`Case agent ${agentId} was not active, so the purge removed nothing`)
            }
            if (workspaceId) {
              const removed = (await window.api.ipcApi.request('ai.agent.workspace.delete', {
                workspaceId
              })) as IpcResult<{ deletedIds: string[] }>
              if (!removed.ok) errors.push(`Cannot delete case project (${failure(removed)})`)
            }
            const agents = await window.api.dataApi.request({
              id: 'mp222-verify-agents',
              method: 'GET',
              path: '/agents',
              params: { limit: 500 }
            })
            if (
              agents.status !== 200 ||
              ((agents.data as { items: AgentEntity[] } | undefined)?.items ?? []).some((agent) =>
                agentNames.includes(agent.name)
              )
            )
              errors.push('Cleanup left a case agent active')
            const tasks = await window.api.dataApi.request({
              id: 'mp222-verify-tasks',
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
            if (workspaceId) {
              const workspaces = await window.api.dataApi.request({
                id: 'mp222-verify-workspaces',
                method: 'GET',
                path: '/agent-workspaces'
              })
              if (
                workspaces.status !== 200 ||
                ((workspaces.data as AgentWorkspaceEntity[] | undefined) ?? []).some(
                  (workspace) => workspace.id === workspaceId
                )
              )
                errors.push('Cleanup left the case project registered')
            }
            if (agentIds.length > 0) {
              const remaining = await window.api.dataApi.request({
                id: 'mp222-verify-sessions',
                method: 'GET',
                path: '/agent-sessions',
                params: { limit: 200 }
              })
              if (
                remaining.status !== 200 ||
                ((remaining.data as { items: AgentSessionEntity[] } | undefined)?.items ?? []).some((session) =>
                  agentIds.includes(session.agentId ?? '')
                )
              )
                errors.push('Cleanup left case sessions active')
            }
            return errors
          },
          {
            agentIds,
            taskRefs,
            workspaceId,
            agentNames: [ownerName, outsiderName],
            taskNames: [boundTaskName, clearedTaskName]
          }
        )
        .catch((error: unknown) => [String(error)]))
    )
    expect.soft(cleanupErrors, 'Case cleanup must not leave resources or mask the original failure').toEqual([])
  }
}
