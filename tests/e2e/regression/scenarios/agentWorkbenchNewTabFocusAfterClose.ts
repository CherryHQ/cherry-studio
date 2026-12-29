import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { AgentEntity } from '@shared/data/types/agent'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { test } from '../fixture'
import { createAgent, openAgentFiles, selectRegisteredProject } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const TOOLBAR = 'agent-workbench-toolbar'
const RIGHT_TOGGLE = 'agent-workbench-toggle'
const RIGHT_HEADER = 'agent-resource-header'
const LAUNCHER = 'agent-workbench-launcher'
const FILES_KEY = 'files'
const NEW_TAB_KEY = 'new-tab:right'
/** en-us labels; the regression fixture pins the English locale. */
const FILES = en['agent.right_pane.tabs.files']
const NEW_TAB = en['agent.workbench.new_tab']
const CLOSE_NEW_TAB = `${en['common.close']} ${NEW_TAB}`
const ALL_TABS = en['webview.tabs.all']
/**
 * Two tab slots must be visible in the right strip so Files can be re-activated by pointer once New tab is open.
 * Hosted runners clamp the window below the product's 1440×900 default, so a smaller window is raised to that size.
 */
const DEFAULT_WINDOW_WIDTH = 1440
const DEFAULT_WINDOW_HEIGHT = 900

/** Where keyboard focus is, by workbench surface: the tab trigger under `tab:<key>`, the launcher, the right toggle, or the bare tag. */
function describeFocus(page: Page): Promise<string> {
  return page.evaluate(
    ({ header, launcher, toggle }) => {
      const active = document.activeElement
      if (!active) return 'none'
      const row = active.closest('[data-workbench-tab-key]')
      if (active.getAttribute('role') === 'tab' && row && row.closest(`[data-testid="${header}"]`)) {
        return `tab:${row.getAttribute('data-workbench-tab-key')}`
      }
      if (active.closest(`[data-testid="${launcher}"]`)) return 'launcher'
      if (active.closest(`[data-testid="${toggle}"]`)) return 'toggle'
      return `${active.tagName.toLowerCase()}:${active.getAttribute('data-testid') ?? ''}`
    },
    { header: RIGHT_HEADER, launcher: LAUNCHER, toggle: RIGHT_TOGGLE }
  )
}

/** The focused element's identity, attached as evidence next to the screenshots. */
function describeActiveElement(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null
    if (!active) return { activeElement: null }
    const within = (testId: string) => active.closest(`[data-testid="${testId}"]`) !== null
    return {
      tag: active.tagName.toLowerCase(),
      role: active.getAttribute('role'),
      id: active.id,
      tabIndex: active.tabIndex,
      text: (active.textContent ?? '').trim(),
      ariaSelected: active.getAttribute('aria-selected'),
      tabKey: active.closest('[data-workbench-tab-key]')?.getAttribute('data-workbench-tab-key') ?? null,
      surfaces: [
        ...(within('agent-resource-header') ? ['right header'] : []),
        ...(within('agent-workbench-launcher') ? ['launcher'] : []),
        ...(within('agent-workbench-toolbar') ? ['chat toolbar'] : [])
      ]
    }
  })
}

/** React runs the post-close focus restoration in requestAnimationFrame; let two frames pass first. */
function settleFrames(page: Page): Promise<void> {
  return page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  )
}

/**
 * Makes Files the active tab again by pointer. When the strip only fits the active tab, Files sits in the overflow
 * menu, whose item activates the tab without focusing its trigger, so focus is placed on the trigger as Tab would.
 */
async function activateFilesByPointer(page: Page, header: Locator, filesTab: Locator): Promise<void> {
  if (await filesTab.isVisible()) {
    await filesTab.click()
  } else {
    await header.getByRole('button', { name: ALL_TABS, exact: true }).click()
    await page.getByRole('menuitem', { name: FILES, exact: true }).click()
    await expect(filesTab).toBeVisible()
    await filesTab.focus()
  }
  await expect(filesTab, 'the active Files tab holds keyboard focus, as when a keyboard user reaches it').toBeFocused()
}

/**
 * MP-219: closing the active workbench tab from the keyboard keeps the keyboard on the tab strip (PR #28455,
 * issue #28327). The remaining New tab trigger receives focus instead of the launcher or the document, so the next
 * tab key (Delete) closes it too and focus returns to the workbench toggle. A pointer close still leaves focus alone.
 */
export async function agentWorkbenchNewTabFocusAfterClose(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
  const agentName = app.resourceName('New Tab Focus Agent')
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const attachFocus = async (step: string) =>
    testInfo.attach(`${step} activeElement`, {
      body: JSON.stringify(await describeActiveElement(page), null, 2),
      contentType: 'application/json'
    })
  const focusOwner = () => describeFocus(page)
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const toolbar = view.getByTestId(TOOLBAR)
  const chatToggle = toolbar.getByTestId(RIGHT_TOGGLE)
  const rightPane = view.locator('[data-right-pane]')
  const rightHeader = view.getByTestId(RIGHT_HEADER)
  const filesRow = rightHeader.locator(`[data-workbench-tab-key="${FILES_KEY}"]`)
  const newTabRow = rightHeader.locator(`[data-workbench-tab-key="${NEW_TAB_KEY}"]`)
  const filesTab = filesRow.getByRole('tab', { name: FILES, exact: true })
  const newTab = newTabRow.getByRole('tab', { name: NEW_TAB, exact: true })
  const plus = rightHeader.getByTestId('agent-resources-plus')
  const launcher = view.getByTestId(LAUNCHER)
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'The bottom dock group shares WorkbenchGroupPaneInner but is not exercised here: it needs a bottom-feasible ' +
      'window and a bottom-docked tab, and the renderer test "bottom workbench tab focus" covers it. A kept-mounted ' +
      'closed dialog next to the strip is not combined with the keyboard close either; MP-185 covers that interplay ' +
      'for the launcher focus request.'
  })
  let originalViewport: { width: number; height: number } | undefined
  try {
    await test.step('1) Create an Agent task on the mock provider, bind the case project and size the window', async () => {
      const registered = (await page.evaluate(
        ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
        { path: app.paths.workspace, name: app.workspaceName }
      )) as IpcResult<AgentWorkspaceEntity>
      if (!registered.ok) {
        throw new Error(`Project "${app.workspaceName}" was not registered: ${registered.error.message}`)
      }
      const providerId = await ensureCustomChatProvider(app, page)
      await closeSettings(page)
      await createAgent(page, {
        name: agentName,
        runtime: 'Pi',
        providerId,
        model: app.config.customProvider.chatModel,
        permission: 'Full Access'
      })
      await selectRegisteredProject(page, { id: registered.data.id, name: app.workspaceName })
      // createAgent reloads the page, so the layout is sized once the session is open.
      originalViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
      const appliedViewport = {
        width: Math.max(originalViewport.width, DEFAULT_WINDOW_WIDTH),
        height: Math.max(originalViewport.height, DEFAULT_WINDOW_HEIGHT)
      }
      if (appliedViewport.width !== originalViewport.width || appliedViewport.height !== originalViewport.height) {
        await page.setViewportSize(appliedViewport)
      }
      await expect(rightPane).toBeHidden()
      await expect(chatToggle).toHaveAttribute('aria-pressed', 'false')
    })

    await test.step('2) Open Files, request New tab (+), then make Files the focused active tab again', async () => {
      await openAgentFiles(page)
      await expect(filesTab).toHaveAttribute('aria-selected', 'true')
      await expect(newTabRow).toHaveCount(0)
      await plus.click()
      await expect(newTabRow).toHaveAttribute('data-workbench-tab-active', 'true')
      await expect(newTab).toHaveAttribute('aria-selected', 'true')
      await expect(filesRow).toHaveAttribute('data-workbench-tab-active', 'false')
      await expect(launcher).toBeVisible()
      await activateFilesByPointer(page, rightHeader, filesTab)
      await expect(filesRow).toHaveAttribute('data-workbench-tab-active', 'true')
      await expect(newTabRow).toHaveAttribute('data-workbench-tab-active', 'false')
      await expect(launcher).toHaveCount(0)
      expect(await focusOwner()).toBe(`tab:${FILES_KEY}`)
      await attachFocus('2) before the keyboard close')
    })

    await test.step('3) Delete on the focused Files tab closes it and focus lands on the remaining New tab trigger', async () => {
      await page.keyboard.press('Delete')
      await expect(filesRow).toHaveCount(0)
      await expect(newTabRow).toHaveAttribute('data-workbench-tab-active', 'true')
      await expect(newTab).toHaveAttribute('aria-selected', 'true')
      await expect(launcher).toBeVisible()
      // Before the fix focus restoration skipped New tab keys: focus fell to the launcher or to the document.
      await expect
        .poll(focusOwner, { message: 'focus must land on the remaining New tab trigger on its own' })
        .toBe(`tab:${NEW_TAB_KEY}`)
      await expect(newTab).toBeFocused()
      await expect(newTab).toHaveAttribute('id', /-new-tab:right$/)
      await expect(newTab).toHaveJSProperty('tabIndex', 0)
      await expect(launcher, 'the launcher must not take the focus back').not.toBeFocused()
      await expect(chatToggle).toHaveCount(0)
      await attachFocus('3) after the keyboard close')
      await screenshot('MP-219 New tab focused after the keyboard close')
    })

    await test.step('4) The next Delete closes the New tab from the keyboard: the group collapses and focus returns to the right toggle', async () => {
      await page.keyboard.press('Delete')
      await expect(newTabRow).toHaveCount(0)
      await expect(rightHeader).toHaveCount(0)
      await expect(rightPane).toBeHidden()
      await expect(launcher).toHaveCount(0)
      await expect(chatToggle).toHaveAttribute('aria-pressed', 'false')
      await expect(chatToggle).toBeFocused()
      await attachFocus('4) after the second Delete')
      await screenshot('MP-219 New tab closed by the second Delete, focus on the workbench toggle')
    })

    await test.step('5) A pointer close of the New tab leaves focus where the pointer put it', async () => {
      await openAgentFiles(page)
      await expect(filesTab).toHaveAttribute('aria-selected', 'true')
      await plus.click()
      await expect(newTabRow).toHaveAttribute('data-workbench-tab-active', 'true')
      await newTabRow.getByRole('button', { name: CLOSE_NEW_TAB, exact: true }).click()
      await expect(newTabRow).toHaveCount(0)
      await expect(filesRow).toHaveAttribute('data-workbench-tab-active', 'true')
      await expect(filesTab).toHaveAttribute('aria-selected', 'true')
      await settleFrames(page)
      await expect(filesTab, 'a pointer close must not move focus to the active tab').not.toBeFocused()
      await attachFocus('5) after the pointer close')
    })
  } finally {
    if (
      originalViewport &&
      (originalViewport.width < DEFAULT_WINDOW_WIDTH || originalViewport.height < DEFAULT_WINDOW_HEIGHT)
    ) {
      await page.setViewportSize(originalViewport).catch(() => undefined)
    }
    const cleanupErrors = await page
      .evaluate(async (name) => {
        const errors: string[] = []
        const agents = await window.api.dataApi.request({
          id: 'mp219-cleanup-agents',
          method: 'GET',
          path: '/agents',
          params: { limit: 500 }
        })
        if (agents.status !== 200) return ['Cannot list case agents for cleanup']
        const ownedAgents = (agents.data as { items: AgentEntity[] }).items.filter((agent) => agent.name === name)
        const sessions = await window.api.dataApi.request({
          id: 'mp219-cleanup-sessions',
          method: 'GET',
          path: '/agent-sessions',
          params: { limit: 200 }
        })
        if (sessions.status !== 200) return ['Cannot list case sessions for cleanup']
        const ownedSessions = (sessions.data as { items: AgentSessionEntity[] }).items.filter((session) =>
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
          id: 'mp219-verify-cleanup',
          method: 'GET',
          path: '/agents',
          params: { limit: 500 }
        })
        if (
          remaining.status !== 200 ||
          (remaining.data as { items: AgentEntity[] }).items.some((agent) => agent.name === name)
        )
          errors.push('Cleanup left the case agent active')
        return errors
      }, agentName)
      .catch((error) => [String(error)])
    expect.soft(cleanupErrors, 'Case cleanup must not leave resources or mask the original failure').toEqual([])
  }
}
