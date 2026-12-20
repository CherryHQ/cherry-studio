import { realpathSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AgentEntitySchema } from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import { AgentSessionEntitySchema } from '@shared/data/api/schemas/agentSessions'
import { AgentWorkspaceEntitySchema, type AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { selectAgent, selectAgentWorkspace } from '../helpers/agents'
import { ensureCustomChatProvider, selectVisibleModel } from '../helpers/models'
import { dismissOnboarding, selectConversationListOption, selectSidebarApp } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const inaccessibleWarning = (path: string) => `Workspace path is not accessible: ${path}`
/** Served by the run-level mock for the Pi runtime; the reply is the bare marker. */
const MARKER_PROMPT = 'Reply with only MP19_RECEIVED; do not use tools.'
const MARKER = 'MP19_RECEIVED'

/** Deletes the case Agent with its sessions and its work-directory registration; returns the failures. */
async function removeCaseResources(page: Page, agentName: string, workspaceName: string) {
  return page.evaluate(
    async ({ agentName, workspaceName }) => {
      const failures: string[] = []
      const agents = await window.api.dataApi.request({
        id: 'mp49-cleanup-agents',
        method: 'GET',
        path: '/agents',
        params: { search: agentName, limit: 500 }
      })
      if (agents.status !== 200) return ['Cannot list Agents for cleanup']
      for (const agent of (agents.data as { items: { id: string; name: string }[] }).items) {
        if (agent.name !== agentName) continue
        const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
          agentId: agent.id,
          deleteSessions: true
        })) as IpcResult<{ deleted: boolean }>
        if (!deleted.ok || !deleted.data.deleted) failures.push(`Cannot delete case Agent ${agent.id}`)
      }
      const workspaces = await window.api.dataApi.request({
        id: 'mp49-cleanup-workspaces',
        method: 'GET',
        path: '/agent-workspaces'
      })
      if (workspaces.status !== 200) return [...failures, 'Cannot list work directories for cleanup']
      for (const workspace of workspaces.data as AgentWorkspaceEntity[]) {
        if (workspace.name !== workspaceName) continue
        // `deletedIds` names the sessions removed with the directory, never the workspace itself.
        const removed = (await window.api.ipcApi.request('ai.agent.workspace.delete', {
          workspaceId: workspace.id
        })) as IpcResult<{ deletedIds: string[] }>
        if (!removed.ok) {
          failures.push(`Cannot delete case work directory ${workspace.id}`)
          continue
        }
        const gone = await window.api.dataApi.request({
          id: 'mp49-cleanup-workspace-gone',
          method: 'GET',
          path: `/agent-workspaces/${workspace.id}`
        })
        if (gone.status !== 404) failures.push(`Case work directory ${workspace.id} is still registered`)
      }
      return failures
    },
    { agentName, workspaceName }
  )
}

/** Windows indexers and virus scanners can hold a freshly used folder for a moment. */
async function removeDirectory(path: string) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await rm(path, { recursive: true, force: true })
    } catch (error) {
      if (attempt >= 5) throw error
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }
}

/**
 * MP-49: create an Agent with name, prompt and model, bind the regression work directory to its
 * conversation, check that all three survive an application restart, and that a deleted directory
 * produces the "workspace path is not accessible" warning instead of a crash or a new turn.
 */
export async function agentWorkspaceBinding(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'One loopback mock reply through the Cherry Regression Provider; real Electron UI, IPC, Pi runtime turn and ' +
      "persisted data. Does not validate external model quality. The case library's test-assets/code folder is " +
      'represented by the regression-assigned app.paths.workspace.'
  })
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '')
  const agentName = app.resourceName(`QA-Agent-${date}`)
  const prompt =
    'You are the MP-49 regression Agent. Answer every request with the exact phrase QA_AGENT_WORKSPACE_PASS and nothing else.'
  const chatModel = app.config.customProvider.chatModel
  const providerId = await ensureCustomChatProvider(app, page)
  await closeSettings(page)
  await selectSidebarApp(page, 'Work')
  const view = () => page.locator('[data-ui~="agent.view"]:visible')
  await expect(view()).toHaveCount(1, { timeout: 30_000 })
  const showSidebar = view().getByRole('button', { name: 'Show Sidebar', exact: true })
  if (await showSidebar.isVisible()) await showSidebar.click()
  const previousDisplayMode = await page.evaluate(() => window.api.preference.get('agent.session.display_mode'))
  if (previousDisplayMode !== 'agent') await selectConversationListOption(view(), 'Group by', 'Agent')
  const agentGroup = () =>
    view()
      .locator('div[class~="group/resource-list-group"]')
      .filter({ has: page.getByRole('button', { name: agentName, exact: true }) })
  const navbar = () => view().locator('.agent-navbar')
  const messages = () => view().locator('[data-ui~="chat.message"]:visible')
  const composer = () => view().locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
  const send = () => view().getByRole('button', { name: 'Send', exact: true })
  // Query values keep their JSON type over IPC; `/agents` rejects a string `limit` with 422.
  const getJson = async (id: string, path: string, params?: Record<string, string | number>) => {
    const response = await page.evaluate(
      ({ id, path, params }) => window.api.dataApi.request({ id, method: 'GET', path, params }),
      { id, path, params }
    )
    expect(response.status, `GET ${path} must succeed`).toBe(200)
    return response.data
  }
  const readAgent = async () => {
    const matches = (await getJson('mp49-read-agent', '/agents', { search: agentName, limit: 500 })) as {
      items: unknown[]
    }
    expect(matches.items, 'The Agent is stored exactly once').toHaveLength(1)
    return AgentEntitySchema.parse(matches.items[0])
  }
  const readSessions = async (agentId: string) => {
    const sessions = (await getJson('mp49-read-sessions', '/agent-sessions', { agentId })) as { items: unknown[] }
    return sessions.items.map((item) => AgentSessionEntitySchema.parse(item))
  }
  const readMessages = async (sessionId: string) =>
    (
      (await getJson('mp49-read-messages', `/agent-sessions/${sessionId}/messages`)) as {
        items: AgentSessionMessageEntity[]
      }
    ).items
  const readWorkspace = async () => {
    const matches = ((await getJson('mp49-read-workspaces', '/agent-workspaces')) as AgentWorkspaceEntity[]).filter(
      ({ name }) => name === app.workspaceName
    )
    expect(matches, 'The work directory is registered exactly once').toHaveLength(1)
    return AgentWorkspaceEntitySchema.parse(matches[0])
  }
  const errors: string[] = []
  try {
    // A failed earlier attempt may have left the same-named resources behind.
    expect(await removeCaseResources(page, agentName, app.workspaceName)).toEqual([])

    // 1) Work sidebar → Add Agent: name, model and prompt through the real dialog.
    await view().getByRole('button', { name: 'Add Agent', exact: true }).first().click()
    const dialog = page.getByRole('dialog', { name: 'New Agent', exact: true })
    await expect(dialog).toBeVisible()
    await dialog.getByPlaceholder('Name your agent', { exact: true }).fill(agentName)
    await dialog.getByRole('button', { name: 'Manual create', exact: true }).click()
    const currentStep = dialog.locator('[aria-current="step"]')
    await expect(currentStep).toHaveText(/Basic info$/)
    await dialog.locator('[aria-label="Model"]').click()
    await selectVisibleModel(page, chatModel, providerId)
    const next = dialog.getByRole('button', { name: 'Next', exact: true })
    for (const step of ['Tools', 'Skills', 'Knowledge', 'MCP', 'Channels', 'Advanced']) {
      await next.click()
      await expect(currentStep).toHaveText(new RegExp(`${step}$`))
    }
    await dialog.getByRole('button', { name: 'Agent Prompt', exact: true }).click()
    const edit = dialog.getByRole('button', { name: 'Edit', exact: true })
    const editor = dialog.locator('.cm-content[contenteditable="true"]')
    await expect(edit.or(editor).first()).toBeVisible()
    if (await edit.isVisible()) await edit.click()
    await expect(editor).toBeVisible()
    await editor.fill(prompt)
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    const result = page.getByRole('dialog', { name: 'Agent created', exact: true })
    await expect(result).toBeVisible()
    await screenshot('MP-49 agent created')
    await result.getByRole('button', { name: 'Start conversation', exact: true }).click()
    await expect(result).toBeHidden()

    // The Agent is listed and stored with the typed name, the prompt and the chosen model.
    await expect(agentGroup()).toHaveCount(1, { timeout: 30_000 })
    const created = await readAgent()
    expect(created).toMatchObject({
      name: agentName,
      instructions: prompt,
      model: createUniqueModelId(providerId, chatModel)
    })

    // 2) Bind the regression work directory to the conversation opened by "Start conversation".
    await selectAgentWorkspace(app, page)
    const workspace = await readWorkspace()
    expect(workspace.type).toBe('user')
    expect(basename(workspace.path)).toBe(app.workspaceName)
    expect(realpathSync.native(workspace.path)).toBe(realpathSync.native(app.paths.workspace))
    const sessions = await readSessions(created.id)
    expect(sessions).toHaveLength(1)
    expect(sessions[0].environment ?? null).toBeNull()
    expect(sessions[0]).toMatchObject({
      agentId: created.id,
      workspaceId: workspace.id,
      workspace: { path: workspace.path }
    })
    await screenshot('MP-49 work directory bound')

    // Once the conversation has a turn, the directory is shown at the top of the conversation.
    await composer().fill(MARKER_PROMPT)
    await send().click()
    await expect(send()).toBeVisible({ timeout: 90_000 })
    await expect(messages().last().getByText(MARKER, { exact: true })).toBeVisible({ timeout: 90_000 })
    await expect(navbar().getByRole('button', { name: app.workspaceName, exact: true })).toBeVisible()
    const messageCount = (await readMessages(sessions[0].id)).length
    expect(messageCount).toBeGreaterThanOrEqual(2)

    // 3) A full application restart must keep the name, the model and the work directory.
    // With a model chosen, the composer picker is named after the model, not "Select Model".
    const modelControl = () =>
      view()
        .getByRole('button', { name: 'Select Model', exact: true })
        .or(view().locator('button[data-composer-model-picker], button:has(span[title*=" | "])'))
        .first()
    await expect(modelControl()).toBeVisible()
    const modelLabelBefore = ((await modelControl().textContent()) ?? '').trim()
    expect(modelLabelBefore.toLowerCase()).toContain(chatModel.toLowerCase())
    page = await app.restart('authenticated')
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('crash', () => errors.push('renderer crashed'))
    await dismissOnboarding(page)
    await selectAgent(page, agentName)
    await expect(agentGroup()).toHaveCount(1)
    await expect(messages().last().getByText(MARKER, { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(navbar().getByRole('button', { name: app.workspaceName, exact: true })).toBeVisible()
    await expect(modelControl()).toHaveText(modelLabelBefore)
    expect(await readAgent()).toMatchObject({
      id: created.id,
      name: agentName,
      instructions: prompt,
      model: created.model
    })
    const persistedSessions = await readSessions(created.id)
    expect(persistedSessions).toHaveLength(1)
    expect(persistedSessions[0]).toMatchObject({
      id: sessions[0].id,
      workspaceId: workspace.id,
      workspace: { path: workspace.path }
    })
    await screenshot('MP-49 after restart')

    // 4) A deleted directory shows the warning instead of crashing or starting a turn in it.
    await removeDirectory(app.paths.workspace)
    await page.reload()
    await dismissOnboarding(page)
    await selectAgent(page, agentName)
    const warning = inaccessibleWarning(workspace.path)
    const flagged = navbar().getByRole('button', { name: app.workspaceName, exact: true })
    await expect(flagged).toHaveClass(/text-warning/, { timeout: 30_000 })
    await flagged.hover()
    await expect(page.getByRole('tooltip').filter({ hasText: warning })).toBeVisible()
    await screenshot('MP-49 work directory not accessible')
    const visibleMessages = await messages().count()
    await composer().fill(MARKER_PROMPT)
    await send().click()
    await expect(page.locator('[aria-label="notifications"] [role="alert"]')).toContainText(warning)
    await expect(messages()).toHaveCount(visibleMessages)
    expect(await readMessages(sessions[0].id)).toHaveLength(messageCount)
    await expect(page.locator('#root')).toBeVisible()
    const alive = await page.evaluate(() => window.api.ipcApi.request('window.get_init_data'))
    expect(alive).toMatchObject({ ok: true })
    expect(errors, 'The missing work directory must not crash the renderer').toEqual([])
  } finally {
    const failures = await removeCaseResources(page, agentName, app.workspaceName).catch((error: unknown) => [
      String(error)
    ])
    // The harness owns the directory layout; only the content was the scenario's business.
    await mkdir(app.paths.workspace, { recursive: true }).catch((error: unknown) => failures.push(String(error)))
    if (previousDisplayMode !== 'agent') {
      await page
        .evaluate((mode) => window.api.preference.set('agent.session.display_mode', mode), previousDisplayMode)
        .catch((error: unknown) => failures.push(String(error)))
    }
    expect.soft(failures, 'Case cleanup must leave no resources or preferences behind').toEqual([])
  }
}
