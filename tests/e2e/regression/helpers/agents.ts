import { rmSync } from 'node:fs'
import { join } from 'node:path'

import type { Locator, Page } from '@playwright/test'
import { expect } from '@playwright/test'

import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { AgentEntity } from '@shared/data/types/agent'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import {
  type BuiltinAssistantAgent,
  type BuiltinAssistantAgentIdentity,
  resolveBuiltinAssistantAgent
} from '../../../../scripts/e2e/regression/builtinAgents'
import { chooseNativeFile } from '../../../../scripts/e2e/regression/systemAutomation'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import type { RegressionApp } from '../RegressionApp'
import { selectConversationListOption, selectSidebarApp } from './navigation'
import { revealVirtualized } from './virtualList'

/**
 * Resolve the seeded built-in assistant Agent by identity rather than by its
 * display name: the seeder names it after the system language ("Cherry 小助手"
 * for Chinese systems) and switching the UI language does not rename the row.
 */
export async function builtinAssistantAgent(page: Page): Promise<BuiltinAssistantAgent> {
  const agents = await page.evaluate(() =>
    window.api.dataApi.request({
      id: 'builtin-assistant-agent',
      method: 'GET',
      path: '/agents',
      params: { limit: 500 }
    })
  )
  expect(agents.status).toBe(200)
  return resolveBuiltinAssistantAgent(
    agents.data as { page: number; total: number; items: BuiltinAssistantAgentIdentity[] }
  )
}

async function showAgentList(page: Page): Promise<Locator> {
  await selectSidebarApp(page, 'Work')
  const view = page.locator('[data-ui~="agent.view"]:visible')
  await expect(view).toHaveCount(1, { timeout: 30_000 })
  const showSidebar = view.getByRole('button', { name: 'Show Sidebar', exact: true })
  if (await showSidebar.isVisible()) await showSidebar.click()
  if ((await page.evaluate(() => window.api.preference.get('agent.session.display_mode'))) !== 'agent') {
    await selectConversationListOption(view, 'Group by', 'Agent')
  }
  return view
}

export async function selectAgent(page: Page, name: string): Promise<void> {
  const view = await showAgentList(page)
  const entry = view
    .locator('div[class~="group/resource-list-group"]')
    .filter({
      has: page.getByRole('button', {
        name,
        exact: true
      })
    })
    .filter({
      has: page.getByRole('button', {
        name: 'New task',
        exact: true,
        includeHidden: true
      })
    })
  await revealVirtualized(page, view.locator('[data-virtual-scrolling]').first(), entry)
  await expect(entry).toHaveCount(1)
  const header = entry.getByRole('button', {
    name,
    exact: true
  })
  await expect(header).toHaveCount(1)
  await header.click({ noWaitAfter: true })
}

export async function startNewAgentTask(page: Page, name: string): Promise<void> {
  await selectAgent(page, name)
  const view = page.locator('[data-ui~="agent.view"]:visible')
  await expect(view).toHaveCount(1, { timeout: 30_000 })
  const entry = view.locator('div[class~="group/resource-list-group"]').filter({
    has: page.getByRole('button', {
      name,
      exact: true
    })
  })
  await expect(entry).toHaveCount(1)
  const header = entry.getByRole('button', {
    name,
    exact: true
  })
  await expect(header).toHaveCount(1)
  await header.hover()
  const newTask = entry.getByRole('button', {
    name: 'New task',
    exact: true
  })
  await expect(newTask).toBeVisible()
  await newTask.click()

  await expect(page.locator('[data-ui~="chat.message"]:visible')).toHaveCount(0, { timeout: 30_000 })
}

export async function openAgentPane(page: Page, name: 'Session details'): Promise<void> {
  const toggle = page.locator('[data-ui~="agent.view"]:visible').getByRole('button', { name, exact: true })
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
}

export async function openAgentFiles(page: Page): Promise<Locator> {
  const view = page.locator('[data-ui~="agent.view"]:visible')
  const toggle = view.getByTestId('agent-workbench-toggle')
  const pane = view.locator('[data-right-pane]')
  const header = pane.getByTestId('agent-resource-header')
  const files = header.getByRole('tab', { name: 'Files', exact: true })
  const pin = view.getByTestId('workbench-pin-files')
  if (!(await files.isVisible()) && (await pin.isVisible()) && (await pin.getAttribute('aria-pressed')) === 'false') {
    await pin.click()
  } else {
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
    await expect(header).toBeVisible({ timeout: 20_000 })
    if (await files.isVisible()) {
      if ((await files.getAttribute('aria-selected')) !== 'true') await files.click()
    } else {
      const tile = pane.getByTestId('workbench-tool-tile-files')
      const plus = header.getByTestId('agent-resources-plus')
      if (!(await tile.isVisible()) && (await plus.isVisible())) await plus.click()
      await tile.click()
    }
  }
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await expect(pane).toHaveAttribute('data-right-pane-mode', 'docked')
  await expect(header).toBeVisible()
  await expect(files).toHaveAttribute('aria-selected', 'true')
  return pane
}

export async function createAgent(
  page: Page,
  options: {
    name: string
    runtime: 'Claude Agent' | 'Pi'
    model: string
    providerId: string
    permission: 'Full Access' | 'Ask Before Acting'
  }
): Promise<void> {
  const agents = await page.evaluate(() =>
    window.api.dataApi.request({
      id: 'existing-regression-agent',
      method: 'GET',
      path: '/agents',
      params: { limit: 500 }
    })
  )
  expect(agents.status).toBe(200)
  if ((agents.data as { items: { name: string }[] }).items.some(({ name }) => name === options.name)) {
    await startNewAgentTask(page, options.name)
    return
  }

  const model = createUniqueModelId(options.providerId, options.model)
  const created = (await page.evaluate((input) => window.api.ipcApi.request('ai.agent.create', input), {
    name: options.name,
    type: options.runtime === 'Claude Agent' ? ('claude-code' as const) : ('pi-durable' as const),
    model,
    ...(options.runtime === 'Claude Agent' ? { planModel: model, smallModel: model } : {}),
    configuration: {
      permission_mode: options.permission === 'Full Access' ? ('bypassPermissions' as const) : ('default' as const)
    }
  })) as IpcResult<AgentEntity>
  expect(created.ok, JSON.stringify(created)).toBe(true)
  await page.reload()
  await startNewAgentTask(page, options.name)
}

export async function selectAgentWorkspace(app: RegressionApp, page: Page): Promise<void> {
  const current = page.getByRole('button', { name: new RegExp(`No work directory|${app.workspaceName}`), exact: true })
  if ((await current.textContent())?.includes(app.workspaceName)) return
  await current.click()
  const existing = page.getByText(app.workspaceName, { exact: true })
  if (await existing.isVisible().catch(() => false)) {
    await existing.click()
  } else {
    await page.getByText('Add new work directory', { exact: true }).click()
    chooseNativeFile(app.record.platform, app.paths, app.paths.workspace)
  }
  await expect(page.getByRole('button', { name: app.workspaceName, exact: true })).toBeVisible({ timeout: 30_000 })
}

/**
 * Binds an already registered project to the open task through the composer's project trigger. Unlike
 * `selectAgentWorkspace`, which waits for the pre-rename "No work directory" trigger, this picks the
 * registered project by id and never opens the native file chooser.
 */
export async function selectRegisteredProject(
  page: Page,
  workspace: Pick<AgentWorkspaceEntity, 'id' | 'name'>
): Promise<void> {
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const trigger = view
    .getByRole('button', { name: en['agent.session.workspace_selector.no_project'], exact: true })
    .or(view.getByRole('button', { name: workspace.name, exact: true }))
    .last()
  await trigger.click()
  await page.locator(`[data-option-id="${workspace.id}"]`).click()
  await expect(view.getByRole('button', { name: workspace.name, exact: true }).last()).toBeVisible()
}

export async function runAgentFileTask(
  app: RegressionApp,
  page: Page,
  fileName: string,
  approve: boolean,
  timeout = 5 * 60_000
): Promise<void> {
  const output = join(app.paths.workspace, fileName)
  rmSync(output, { force: true })
  const promptPath = output.replaceAll('\\', '/')
  const prompt = `Create the file at the exact absolute path ${JSON.stringify(promptPath)} containing only AGENT_FILE_TASK_PASS, with no extra text or trailing newline.`
  const composer = page.locator('[data-ui~="chat.composer"]:visible [contenteditable="true"]').first()
  const messages = page.locator('[data-ui~="chat.message"]:visible')

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const retryPrefix = attempt === 0 ? '' : 'The previous task completed without creating the required file. '
    await composer.fill(`${retryPrefix}${prompt}`)
    await page.getByRole('button', { name: 'Send', exact: true }).click()

    let created = false
    await expect
      .poll(
        async () => {
          if (approve) {
            const allow = page.getByRole('button', { name: /Allow/ }).first()
            if (await allow.isVisible().catch(() => false)) await allow.click()
          }
          try {
            const { validateFileEvidence } = await import('../../../../scripts/e2e/regression/fileEvidence')
            await validateFileEvidence(output, { exactText: 'AGENT_FILE_TASK_PASS', type: 'text' })
            created = true
          } catch {
            created = false
          }
          return await messages
            .last()
            .getByTestId('completed-process-trigger')
            .isVisible()
            .catch(() => false)
        },
        { timeout }
      )
      .toBe(true)
    if (created) {
      return
    }
  }

  const { validateFileEvidence } = await import('../../../../scripts/e2e/regression/fileEvidence')
  await validateFileEvidence(output, { exactText: 'AGENT_FILE_TASK_PASS', type: 'text' })
}
