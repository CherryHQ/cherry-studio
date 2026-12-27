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
import { createAgent, openAgentFiles } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const TOOLBAR = 'agent-workbench-toolbar'
const RIGHT_TOGGLE = 'agent-workbench-toggle'
const BOTTOM_TOGGLE = 'agent-workbench-bottom-toggle'
const RIGHT_HEADER = 'agent-resource-header'
const BOTTOM_HEADER = 'agent-bottom-resource-header'
/** The right header's own close button before PR #28711; it duplicated the chat toggle. */
const LEGACY_CLOSE_BUTTON = 'workbench-close-button'

/** en-us labels; the regression fixture pins the English locale. */
const RIGHT_PANEL = en['agent.workbench.toggle_label']
const CLOSE_SIDEBAR = en['common.close_sidebar']
const BOTTOM_PANEL = en['settings.shortcuts.workbench_toggle_bottom']
const OVERVIEW = en['agent.right_pane.tabs.details']
const FILES = en['agent.right_pane.tabs.files']
const NO_PROJECT = en['agent.session.workspace_selector.no_project']
const MOVE_RIGHT = en['agent.workbench.move_tab_right']
const MOVE_BOTTOM = en['agent.workbench.move_tab_bottom']

/**
 * The docks need a main region of at least 740 px wide (WORKBENCH_RIGHT_MIN_WIDTH + WORKBENCH_RIGHT_CONVERSATION_MIN_WIDTH) and
 * 460 px high (WORKBENCH_BOTTOM_MIN_HEIGHT + WORKBENCH_BOTTOM_CONVERSATION_MIN_HEIGHT). Hosted runners clamp the window below the
 * product's 1440×900 default (960 px wide leaves about 670 px), so a smaller window is raised to that size.
 */
const DEFAULT_WINDOW_WIDTH = 1440
const DEFAULT_WINDOW_HEIGHT = 900

type ToggleHost = 'chat toolbar' | 'workbench header'
interface DockState {
  readonly right: boolean
  readonly bottom: boolean
}

/** Relative layout only: the pair must be adjacent and to the right of every other button of its host. */
interface TrailingGeometry {
  readonly bottomLeftOfRight: boolean
  readonly othersEndBeforeBottom: boolean
}

function readTrailingGeometry(host: HTMLElement): TrailingGeometry {
  // Evaluated in the page: module constants are not visible there, so keep the test ids inline.
  const buttons = Array.from(host.querySelectorAll('button'))
  const bottom = buttons.find((node) => node.getAttribute('data-testid') === 'agent-workbench-bottom-toggle')
  const right = buttons.find((node) => node.getAttribute('data-testid') === 'agent-workbench-toggle')
  if (!bottom || !right) return { bottomLeftOfRight: false, othersEndBeforeBottom: false }
  const bottomRect = bottom.getBoundingClientRect()
  const rightRect = right.getBoundingClientRect()
  return {
    bottomLeftOfRight: bottomRect.width > 0 && rightRect.width > 0 && bottomRect.right <= rightRect.left + 0.5,
    othersEndBeforeBottom: buttons
      .filter((node) => node !== bottom && node !== right)
      .every((node) => node.getBoundingClientRect().right <= bottomRect.left + 0.5)
  }
}

/** Where each toggle is, for the evidence attachment. */
function describeToggles(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(
    ({ toggles, toolbar, headers }) => {
      const describe = (node: HTMLElement) => ({
        host: node.closest(`[data-testid="${toolbar}"]`)
          ? 'chat toolbar'
          : (headers.find((header) => node.closest(`[data-testid="${header}"]`)) ?? 'other'),
        ariaPressed: node.getAttribute('aria-pressed'),
        ariaLabel: node.getAttribute('aria-label'),
        tagName: node.tagName,
        tabIndex: node.tabIndex,
        focused: document.activeElement === node
      })
      return Object.fromEntries(
        toggles.map((testId) => [
          testId,
          Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)).map(describe)
        ])
      )
    },
    { toggles: [RIGHT_TOGGLE, BOTTOM_TOGGLE], toolbar: TOOLBAR, headers: [RIGHT_HEADER, BOTTOM_HEADER] }
  )
}

/**
 * The single pair of dock toggles lives in exactly one header: the chat toolbar while the right workbench is closed,
 * otherwise the right edge of the workbench's own header (PR #28711).
 */
async function expectTogglePair(page: Page, host: ToggleHost, state: DockState): Promise<void> {
  const location = host === 'chat toolbar' ? page.getByTestId(TOOLBAR) : page.getByTestId(RIGHT_HEADER)
  const other = host === 'chat toolbar' ? page.getByTestId(RIGHT_HEADER) : page.getByTestId(TOOLBAR)
  const otherName = host === 'chat toolbar' ? 'workbench header' : 'chat toolbar'
  const rightLabel = state.right ? CLOSE_SIDEBAR : RIGHT_PANEL
  await expect(location, `${host}: the hosting header is visible`).toBeVisible()
  await expect(page.getByTestId(RIGHT_TOGGLE), `${host}: one right toggle in the page`).toHaveCount(1)
  await expect(page.getByTestId(BOTTOM_TOGGLE), `${host}: one bottom toggle in the page`).toHaveCount(1)
  await expect(location.getByTestId(RIGHT_TOGGLE), `${host}: the right toggle lives here`).toBeVisible()
  await expect(location.getByTestId(BOTTOM_TOGGLE), `${host}: the bottom toggle lives here`).toBeVisible()
  await expect(other.getByTestId(RIGHT_TOGGLE), `${otherName}: no duplicate right toggle`).toHaveCount(0)
  await expect(other.getByTestId(BOTTOM_TOGGLE), `${otherName}: no duplicate bottom toggle`).toHaveCount(0)
  await expect(page.getByTestId(LEGACY_CLOSE_BUTTON), 'the pre-#28711 header close button is gone').toHaveCount(0)
  const right = location.getByRole('button', { name: rightLabel, exact: true })
  const bottom = location.getByRole('button', { name: BOTTOM_PANEL, exact: true })
  await expect(right, `${host}: the right toggle keeps its role and label`).toHaveAttribute('data-testid', RIGHT_TOGGLE)
  await expect(bottom, `${host}: the bottom toggle keeps its role and label`).toHaveAttribute(
    'data-testid',
    BOTTOM_TOGGLE
  )
  await expect(right).toHaveAttribute('aria-pressed', String(state.right))
  await expect(bottom).toHaveAttribute('aria-pressed', String(state.bottom))
  await expect(location.getByTestId(RIGHT_TOGGLE)).toHaveAttribute('aria-label', rightLabel)
  await expect(location.getByTestId(BOTTOM_TOGGLE)).toHaveAttribute('aria-label', BOTTOM_PANEL)
  await expect(location.locator('button').last(), `${host}: the right toggle is the last button`).toHaveAttribute(
    'data-testid',
    RIGHT_TOGGLE
  )
  await expect(location.locator('button').nth(-2), `${host}: the bottom toggle precedes it`).toHaveAttribute(
    'data-testid',
    BOTTOM_TOGGLE
  )
  await expect
    .poll(() => location.evaluate(readTrailingGeometry), `${host}: the pair sits at the right edge`)
    .toEqual({ bottomLeftOfRight: true, othersEndBeforeBottom: true })
}

/**
 * The shared `selectAgentWorkspace` still waits for the pre-rename "No work directory" trigger, so this case opens
 * the composer's project trigger itself and picks the registered project by id (as MP-205 does).
 */
async function selectRegisteredProject(
  page: Page,
  workspace: Pick<AgentWorkspaceEntity, 'id' | 'name'>
): Promise<void> {
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const trigger = view
    .getByRole('button', { name: NO_PROJECT, exact: true })
    .or(view.getByRole('button', { name: workspace.name, exact: true }))
    .last()
  await trigger.click()
  await page.locator(`[data-option-id="${workspace.id}"]`).click()
  await expect(view.getByRole('button', { name: workspace.name, exact: true }).last()).toBeVisible()
}

async function expectKeyboardReachable(toggle: Locator, label: string): Promise<void> {
  await toggle.focus()
  await expect(toggle, `${label}: a real focusable button`).toBeFocused()
  await expect(toggle, `${label}: part of the Tab order`).toHaveJSProperty('tabIndex', 0)
}

/**
 * MP-209: with the right workbench open, the bottom and right dock toggles move together to the right edge of the
 * workbench's own header and leave the chat toolbar, so chat keeps no second right-panel control; closing the
 * workbench returns the pair to chat, and the right and bottom docks stay independent (PR #28711).
 */
export async function agentWorkbenchDockToggles(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const agentName = app.resourceName('Dock Toggles Agent')
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const attachToggles = async (step: string) =>
    testInfo.attach(`${step} dock toggles`, {
      body: JSON.stringify(await describeToggles(page), null, 2),
      contentType: 'application/json'
    })
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const toolbar = page.getByTestId(TOOLBAR)
  const rightHeader = page.getByTestId(RIGHT_HEADER)
  const bottomHeader = page.getByTestId(BOTTOM_HEADER)
  const rightPane = view.locator('[data-right-pane]')
  const bottomPane = view.locator('[data-bottom-pane]')
  const filesTab = (host: Locator) => host.getByRole('tab', { name: FILES, exact: true })
  let originalViewport: { width: number; height: number } | undefined
  try {
    await test.step('1) Create an Agent session on the mock provider and locate the right-panel toggle in the chat header', async () => {
      const registered = (await page.evaluate(
        ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
        {
          path: app.paths.workspace,
          name: app.workspaceName
        }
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
      await testInfo.attach('MP-209 viewport', {
        body: JSON.stringify(
          await page.evaluate((original) => {
            const region = document.querySelector('[data-chat-app-shell-main-region]')?.getBoundingClientRect()
            return {
              original,
              applied: { width: innerWidth, height: innerHeight },
              mainRegionWidth: region?.width ?? null,
              mainRegionHeight: region?.height ?? null
            }
          }, originalViewport),
          null,
          2
        ),
        contentType: 'application/json'
      })
      await expect(bottomPane).toHaveAttribute('data-open', 'false')
      await expect(rightPane).toBeHidden()
      await expectTogglePair(page, 'chat toolbar', { right: false, bottom: false })
      await expect(toolbar.getByRole('button', { name: OVERVIEW, exact: true })).toBeVisible()
      await attachToggles('1) closed workbench')
    })

    await test.step('2) Open the right workbench from the chat toggle: the pair moves to the right edge of the workbench header', async () => {
      const chatToggle = toolbar.getByTestId(RIGHT_TOGGLE)
      await chatToggle.focus()
      await expect(chatToggle).toBeFocused()
      await chatToggle.click()
      await expect(rightPane).toHaveAttribute('data-right-pane-mode', 'docked')
      await expect(rightPane).toBeVisible()
      await expectTogglePair(page, 'workbench header', { right: true, bottom: false })
      // The chat toolbar itself stays (session details remain); only the dock pair left it.
      await expect(toolbar).toBeVisible()
      await expect(toolbar.getByRole('button', { name: OVERVIEW, exact: true })).toBeVisible()
      await expect(toolbar.getByRole('button', { name: RIGHT_PANEL, exact: true })).toHaveCount(0)
      await expect(toolbar.getByRole('button', { name: CLOSE_SIDEBAR, exact: true })).toHaveCount(0)
      // Focus follows the right toggle across the header change instead of dropping to the document.
      await expect(rightHeader.getByTestId(RIGHT_TOGGLE)).toBeFocused()
      await expect(rightHeader.getByTestId(BOTTOM_TOGGLE)).not.toHaveAttribute('aria-disabled', 'true')
      await attachToggles('2) right workbench open')
      await screenshot('MP-209 dock toggles in the workbench header')
    })

    await test.step('3) Open the Files tab: the pair stays at the right edge of the workbench header', async () => {
      const pane = await openAgentFiles(page)
      await expect(filesTab(pane.getByTestId(RIGHT_HEADER))).toHaveAttribute('aria-selected', 'true')
      await expect(pane.getByTestId('agent-workbench-launcher')).toHaveCount(0)
      await expectTogglePair(page, 'workbench header', { right: true, bottom: false })
    })

    await test.step('4) The bottom toggle opens an independent bottom dock while the right workbench stays open', async () => {
      const headerBottomToggle = rightHeader.getByTestId(BOTTOM_TOGGLE)
      await headerBottomToggle.click()
      await expect(bottomPane).toHaveAttribute('data-open', 'true')
      await expect(bottomHeader).toBeVisible()
      await expect(filesTab(rightHeader)).toHaveAttribute('aria-selected', 'true')
      await expectTogglePair(page, 'workbench header', { right: true, bottom: true })
      await expect(bottomHeader.getByTestId(RIGHT_TOGGLE), 'the bottom header hosts no dock toggle').toHaveCount(0)
      await expect(bottomHeader.getByTestId(BOTTOM_TOGGLE)).toHaveCount(0)
      await expect(bottomHeader.getByTestId('workbench-bottom-close-button')).toBeVisible()
      await attachToggles('4) both docks open')
      await screenshot('MP-209 both docks open with one toggle pair')
      await headerBottomToggle.click()
      await expect(bottomPane).toHaveAttribute('data-open', 'false')
      await expect(bottomHeader).toHaveCount(0)
      await expect(filesTab(rightHeader)).toHaveAttribute('aria-selected', 'true')
      await expectTogglePair(page, 'workbench header', { right: true, bottom: false })
    })

    await test.step('5) Move the Files tab to the bottom dock and back to the right dock from the header menus', async () => {
      await rightHeader.getByTestId('workbench-more-button').click()
      await expect(page.getByTestId('workbench-dock-right')).toHaveRole('menuitem')
      await expect(page.getByTestId('workbench-dock-right'), 'already docked on the right').toHaveAttribute(
        'aria-disabled',
        'true'
      )
      const moveBottom = page.getByTestId('workbench-move-tab-bottom')
      await expect(moveBottom).toHaveRole('menuitem')
      await expect(moveBottom).toContainText(MOVE_BOTTOM)
      await expect(moveBottom).not.toHaveAttribute('aria-disabled', 'true')
      await expect(
        page.getByTestId('workbench-dock-bottom'),
        'the bottom-header variant is not rendered here'
      ).toHaveCount(0)
      await expect(page.getByTestId('workbench-move-tab-right')).toHaveCount(0)
      await moveBottom.click()
      // Files was the right group's only tab, so Right collapses and the pair returns to chat with Bottom pressed.
      await expect(rightHeader).toHaveCount(0)
      await expect(rightPane).toBeHidden()
      await expect(bottomHeader).toBeVisible()
      await expect(bottomPane).toHaveAttribute('data-open', 'true')
      await expect(filesTab(bottomHeader)).toHaveAttribute('aria-selected', 'true')
      await expectTogglePair(page, 'chat toolbar', { right: false, bottom: true })
      await expect(bottomHeader.getByTestId(RIGHT_TOGGLE)).toHaveCount(0)
      await expect(bottomHeader.getByTestId(BOTTOM_TOGGLE)).toHaveCount(0)
      await attachToggles('5) Files docked at the bottom')
      await screenshot('MP-209 Files docked at the bottom with the pair back in chat')

      await bottomHeader.getByTestId('workbench-bottom-more-button').click()
      await expect(page.getByTestId('workbench-dock-bottom')).toHaveRole('menuitem')
      await expect(page.getByTestId('workbench-dock-bottom'), 'already docked at the bottom').toHaveAttribute(
        'aria-disabled',
        'true'
      )
      const moveRight = page.getByTestId('workbench-move-tab-right')
      await expect(moveRight).toHaveRole('menuitem')
      await expect(moveRight).toContainText(MOVE_RIGHT)
      await expect(moveRight).not.toHaveAttribute('aria-disabled', 'true')
      await expect(
        page.getByTestId('workbench-dock-right'),
        'the right-header variant is not rendered here'
      ).toHaveCount(0)
      await expect(page.getByTestId('workbench-move-tab-bottom')).toHaveCount(0)
      await moveRight.click()
      await expect(bottomHeader).toHaveCount(0)
      await expect(bottomPane).toHaveAttribute('data-open', 'false')
      await expect(rightPane).toBeVisible()
      await expect(filesTab(rightHeader)).toHaveAttribute('aria-selected', 'true')
      await expectTogglePair(page, 'workbench header', { right: true, bottom: false })
    })

    await test.step('6) With both docks open, closing the right workbench keeps the bottom pane and returns the pair to chat', async () => {
      await rightHeader.getByTestId(BOTTOM_TOGGLE).click()
      await expect(bottomHeader).toBeVisible()
      await expect(filesTab(rightHeader)).toHaveAttribute('aria-selected', 'true')
      await expectTogglePair(page, 'workbench header', { right: true, bottom: true })
      await rightHeader.getByTestId(RIGHT_TOGGLE).click()
      await expect(rightHeader).toHaveCount(0)
      await expect(rightPane).toBeHidden()
      await expect(bottomPane).toHaveAttribute('data-open', 'true')
      await expect(bottomHeader).toBeVisible()
      await expect(filesTab(bottomHeader)).toHaveCount(0)
      await expectTogglePair(page, 'chat toolbar', { right: false, bottom: true })
      // Focus follows the right toggle back into the chat toolbar.
      await expect(toolbar.getByTestId(RIGHT_TOGGLE)).toBeFocused()
      await attachToggles('6) right workbench closed, bottom kept')
      await screenshot('MP-209 right workbench closed, bottom pane kept, pair back in chat')
      await toolbar.getByTestId(BOTTOM_TOGGLE).click()
      await expect(bottomPane).toHaveAttribute('data-open', 'false')
      await expect(bottomHeader).toHaveCount(0)
      await expectTogglePair(page, 'chat toolbar', { right: false, bottom: false })
    })

    await test.step('7) The chat toggles are real focusable buttons and Enter drives the same header handoff', async () => {
      for (const [testId, label] of [
        [RIGHT_TOGGLE, RIGHT_PANEL],
        [BOTTOM_TOGGLE, BOTTOM_PANEL]
      ] as const) {
        const toggle = toolbar.getByRole('button', { name: label, exact: true })
        await expect(toggle).toHaveAttribute('data-testid', testId)
        await expectKeyboardReachable(toggle, `chat ${label} toggle`)
      }
      await toolbar.getByTestId(RIGHT_TOGGLE).focus()
      await page.keyboard.press('Enter')
      await expect(rightHeader).toBeVisible()
      await expect(filesTab(rightHeader)).toHaveAttribute('aria-selected', 'true')
      await expectTogglePair(page, 'workbench header', { right: true, bottom: false })
      await expect(rightHeader.getByTestId(RIGHT_TOGGLE)).toBeFocused()
      await expectKeyboardReachable(rightHeader.getByTestId(BOTTOM_TOGGLE), 'workbench Bottom panel toggle')
      await rightHeader.getByTestId(RIGHT_TOGGLE).focus()
      await page.keyboard.press('Enter')
      await expect(rightHeader).toHaveCount(0)
      await expect(rightPane).toBeHidden()
      await expectTogglePair(page, 'chat toolbar', { right: false, bottom: false })
      await expect(toolbar.getByTestId(RIGHT_TOGGLE)).toBeFocused()
      await attachToggles('7) keyboard round trip')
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
          id: 'mp209-cleanup-agents',
          method: 'GET',
          path: '/agents',
          params: { limit: 500 }
        })
        if (agents.status !== 200) return ['Cannot list case agents for cleanup']
        const ownedAgents = (agents.data as { items: AgentEntity[] }).items.filter((agent) => agent.name === name)
        const sessions = await window.api.dataApi.request({
          id: 'mp209-cleanup-sessions',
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
          id: 'mp209-verify-cleanup',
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
