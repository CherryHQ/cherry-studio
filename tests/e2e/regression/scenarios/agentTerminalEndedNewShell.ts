import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { LatestAgentSessionResponse } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { AgentEntity } from '@shared/data/types/agent'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { TerminalReceipt, TerminalResourceView } from '@shared/types/terminal'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { test } from '../fixture'
import { createAgent, selectRegisteredProject } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

/** en-us labels; the regression fixture pins the English locale. */
const ENDED = en['terminal.ended']
const NEW_TERMINAL = en['terminal.new_terminal']
const OUTPUT = en['terminal.output']
const INPUT = en['terminal.input']
const TERMINAL = en['terminal.title']
/** Workbench tab rows carry their key, dock group and active flag as data attributes. */
const TERMINAL_TAB = '[data-workbench-tab-key^="terminal:"]'
const TAB_KEY_PREFIX = 'terminal:'
/**
 * Every text a stale rejected-input or unavailable warning would show. Once the shell has ended the pane must show
 * the ended status instead of any of them.
 */
const STALE_WARNINGS = [
  'stale_generation',
  en['terminal.error.rejected'].split('{{reason}}')[0],
  en['terminal.unavailable'],
  en['terminal.error.view_changed']
]

/** The terminal opens in the right workbench dock, which needs the same 1440×900 window as MP-209. */
const DEFAULT_WINDOW_WIDTH = 1440
const DEFAULT_WINDOW_HEIGHT = 900

type ListedResources = { resources: TerminalResourceView[]; truncated: boolean }

/** The pty shells of the session as Main reports them through terminal.list. */
async function listShells(page: Page, sessionId: string): Promise<TerminalResourceView[]> {
  const listed = (await page.evaluate((args) => window.api.ipcApi.request('terminal.list', args), {
    sessionId
  })) as IpcResult<ListedResources>
  if (!listed.ok) throw new Error(`terminal.list failed: ${listed.error.message}`)
  return listed.data.resources.filter((resource) => resource.kind === 'pty')
}

/** One resource per line, for the evidence attachments. */
function describeShells(resources: TerminalResourceView[]): unknown[] {
  return resources.map((resource) => ({
    id: resource.id,
    shell: resource.shell,
    process: resource.process,
    cleanup: resource.cleanup,
    control: resource.control,
    controlRevision: resource.controlRevision,
    screenAvailable: resource.screenAvailable ?? null,
    stopReason: resource.stopReason ?? null
  }))
}

/** The terminal resource id behind a workbench tab row. */
async function tabResourceId(tab: Locator): Promise<string> {
  const key = await tab.getAttribute('data-workbench-tab-key')
  if (!key?.startsWith(TAB_KEY_PREFIX)) throw new Error(`Not a terminal tab row: ${String(key)}`)
  return key.slice(TAB_KEY_PREFIX.length)
}

/**
 * MP-217: the Agent right-pane terminal keeps its last output after the shell exits, shows "Terminal ended" with a
 * "New terminal" button, and the button opens a fresh shell in the same dock while the ended tab stays (PR #28120).
 *
 * A user terminal is opened from the workbench launcher, runs two echo commands and exits. The ended pane shows
 * one "Terminal ended" status, the "New terminal" button and the last output, with no rejected-input or stale
 * warning left over. "New terminal" appends a second terminal tab to the right dock, makes it active and keeps the
 * ended tab; the fresh shell accepts keyboard input and answers a command without any manual resize. After it exits
 * too, switching back to the first tab shows its retained output and ended status again. `echo` and `exit` are
 * builtins of zsh, bash and PowerShell, so one script covers the macOS (zsh) and Windows (PowerShell) runners.
 */
export async function agentTerminalEndedNewShell(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const stamp = Date.now()
  const agentName = app.resourceName('Ended Terminal Agent')
  const first = `MP217-FIRST-${stamp}`
  const last = `MP217-LAST-${stamp}`
  const fresh = `MP217-FRESH-${stamp}`
  /** The shell prints the marker on a row of its own; the echoed command line shares its row with the prompt. */
  const outputLine = (marker: string) => new RegExp(`^${marker}[ \\t\\r]*$`, 'm')
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        `Real Electron UI on ${app.record.platform}: workbench launcher, right dock tabs and TerminalPane; a ` +
        'TerminalService pty resource running the default shell (the runner login shell); resource states read ' +
        'back through terminal.list. No model turn, mock provider reply, login or native dialog is involved.'
    },
    {
      type: 'uncovered',
      description:
        'Forcing a stale_generation rejection needs a keystroke to land between the Host being recycled and the ' +
        'renderer observing the exit; the test does not race it. It asserts the observable contract instead: ' +
        'after the exit the pane shows exactly one status (Terminal ended), no alert and none of the rejected or ' +
        'unavailable texts, before and after a tab switch. IME composition commits ' +
        '(terminal.error.view_changed) are not driven.'
    }
  )
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const rightToggle = view.getByTestId('agent-workbench-toggle')
  const rightPane = view.locator('[data-right-pane]')
  const rightHeader = page.getByTestId('agent-resource-header')
  const terminalTabs = rightHeader.locator(TERMINAL_TAB)
  const surface = rightPane.locator('[data-terminal-surface="true"]')
  const region = surface.getByRole('region', { name: TERMINAL, exact: true })
  const input = surface.getByLabel(INPUT, { exact: true })
  const output = surface.getByLabel(OUTPUT, { exact: true })
  // Command block headers also expose role=status (running / exit code), so match the ended banner by its text.
  const status = surface.getByRole('status').filter({ hasText: ENDED })
  const newTerminal = surface.getByRole('button', { name: NEW_TERMINAL, exact: true })
  const attachShells = async (step: string, sessionId: string) =>
    testInfo.attach(`${step} terminal resources`, {
      body: JSON.stringify(describeShells(await listShells(page, sessionId)), null, 2),
      contentType: 'application/json'
    })
  /** No alert and no stale or unavailable text anywhere in the terminal surface. */
  const expectNoStaleWarning = async (when: string) => {
    await expect(surface.getByRole('alert'), `${when}: no alert in the terminal surface`).toHaveCount(0)
    for (const fragment of STALE_WARNINGS)
      await expect(surface, `${when}: no stale warning "${fragment}"`).not.toContainText(fragment)
  }
  /** Clicks into the terminal like a user and waits until the shown shell takes keyboard input. */
  const focusInput = async (why: string) => {
    await expect(input, why).toBeEditable({ timeout: 60_000 })
    await region.click()
    await expect(input, 'a click focuses the terminal input').toBeFocused()
  }
  /** Types one echo line and waits until the shell has printed the marker on its own row. */
  const runEcho = async (marker: string) => {
    await page.keyboard.type(`echo ${marker}`)
    await page.keyboard.press('Enter')
    await expect(output, `"${marker}" is printed as its own output line`).toHaveText(outputLine(marker), {
      timeout: 60_000
    })
  }
  /** Types `exit` into the shown shell and waits for the ended status of the pane. */
  const exitShell = async () => {
    await focusInput('the running shell still takes input')
    await page.keyboard.type('exit')
    await page.keyboard.press('Enter')
    await expect(status, 'the exited shell shows one ended status').toHaveText(ENDED, { timeout: 60_000 })
    await expect(newTerminal, 'the ended pane offers New terminal').toBeVisible()
    await expect(newTerminal).toBeEnabled()
  }
  /** Waits until Main reports the shell as exited and fully released. */
  const expectReleased = async (sessionId: string, id: string) => {
    await expect
      .poll(
        async () => {
          const resource = (await listShells(page, sessionId)).find((item) => item.id === id)
          return resource?.process.kind === 'exited' && resource.cleanup === 'confirmed'
        },
        { timeout: 60_000, message: `shell ${id} exits and is released` }
      )
      .toBe(true)
  }
  const latestSessionId = async (id: string) =>
    page.evaluate(async (agentId) => {
      const response = await window.api.dataApi.request({
        id: 'mp217-session',
        method: 'GET',
        path: '/agent-sessions/latest',
        params: { agentId }
      })
      if (response.status !== 200) throw new Error('Cannot read the case session')
      return (response.data as LatestAgentSessionResponse | undefined)?.session?.id ?? null
    }, id)
  let agentId: string | undefined
  let sessionId = ''
  let originalViewport: { width: number; height: number } | undefined
  const previousHints = await page.evaluate(() => window.api.preference.get('agent.workbench.hints'))
  try {
    // Launcher and dock hints are popovers that do not close on an outside click; keep them out of the terminal pane.
    await page.evaluate(() =>
      window.api.preference.set('agent.workbench.hints', {
        launcherHintDismissed: true,
        terminalDockHintDismissed: true,
        hasMovedDock: false,
        tipsDisabled: true,
        seenToolIds: null
      })
    )

    await test.step('1) Create a Full Access Pi Agent on the mock provider, bind the case project and size the window', async () => {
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
      const agent = await page.evaluate(async (name) => {
        const agents = await window.api.dataApi.request({
          id: 'mp217-agents',
          method: 'GET',
          path: '/agents',
          params: { limit: 500 }
        })
        if (agents.status !== 200) throw new Error('Cannot list the case Agent')
        return ((agents.data as { items: AgentEntity[] } | undefined)?.items ?? []).find((item) => item.name === name)
      }, agentName)
      if (!agent) throw new Error(`Case Agent is missing: ${agentName}`)
      agentId = agent.id
      await selectRegisteredProject(page, { id: registered.data.id, name: app.workspaceName })
      let latest: string | null = null
      await expect
        .poll(async () => {
          latest = (await latestSessionId(agent!.id)) ?? latest
          return latest
        }, 'the new task has its own session')
        .toBeTruthy()
      sessionId = latest ?? ''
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
      // A new task may open its model popover over the composer; it must not cover the workbench.
      const modelSelector = page.locator('[data-testid="model-selector-content"]:visible')
      if (await modelSelector.isVisible().catch(() => false)) await page.keyboard.press('Escape')
    })

    const { firstTab, firstId } =
      await test.step('2) Open a user terminal from the workbench launcher: the shell takes keyboard input', async () => {
        if ((await rightToggle.getAttribute('aria-pressed')) !== 'true') await rightToggle.click()
        await expect(rightPane).toHaveAttribute('data-right-pane-mode', 'docked')
        await expect(rightHeader).toBeVisible({ timeout: 20_000 })
        const tile = rightPane.getByTestId('workbench-tool-tile-terminal')
        if (!(await tile.isVisible()) && (await terminalTabs.count()) === 0)
          await rightHeader.getByTestId('agent-resources-plus').click()
        await expect(tile, 'the launcher offers the terminal tool').toBeVisible()
        await tile.click()
        await expect(terminalTabs).toHaveCount(1)
        await expect(terminalTabs).toHaveAttribute('data-workbench-tab-active', 'true')
        await expect(terminalTabs).toHaveAttribute('data-workbench-dock-group', 'right')
        await expect(surface).toBeVisible()
        const tab = terminalTabs.first()
        const id = await tabResourceId(tab)
        await expect
          .poll(async () => {
            const resource = (await listShells(page, sessionId)).find((item) => item.id === id)
            return resource?.process.kind === 'running' && resource.control.kind === 'user'
          }, 'the user shell spawns and is controlled by the user')
          .toBe(true)
        // No resize is issued: the spawned shell must accept the keyboard once its view attached.
        await focusInput('the spawned shell accepts keyboard input without a manual resize')
        await attachShells('2) spawned', sessionId)
        return { firstTab: tab, firstId: id }
      })

    await test.step('3) Two commands run; their output stays in the pane and no stale warning is shown', async () => {
      await runEcho(first)
      await runEcho(last)
      await expect(output, 'the first output is still in the pane').toHaveText(outputLine(first))
      await expect(status, 'a running shell shows no ended status').toHaveCount(0)
      await expectNoStaleWarning('while the shell runs')
    })

    await test.step('4) `exit` keeps the last output, shows Terminal ended with New terminal and no stale warning', async () => {
      await exitShell()
      await expect(output, 'the last output stays in the ended terminal').toHaveText(outputLine(last))
      // The ended pane drops its input (or leaves it read-only), so it no longer takes keystrokes.
      await expect
        .poll(
          async () => {
            if ((await input.count()) === 0) return true
            return !(await input
              .first()
              .isEditable()
              .catch(() => false))
          },
          { message: 'the ended shell no longer takes input', timeout: 30_000 }
        )
        .toBe(true)
      await expectNoStaleWarning('after the shell ended')
      // Once Main has released the shell, the pane is served from the retained final screen.
      await expectReleased(sessionId, firstId)
      await expect(output, 'the retained final screen still carries the last output').toHaveText(outputLine(last))
      await expect(status, 'the ended status survives the release').toHaveText(ENDED)
      await expect(newTerminal).toBeEnabled()
      await attachShells('4) ended', sessionId)
      await screenshot('MP-217 ended terminal with New terminal')
    })

    const { freshTab, freshId } =
      await test.step('5) New terminal opens an inputtable shell in the same right dock while the ended tab stays', async () => {
        await newTerminal.click()
        await expect(terminalTabs).toHaveCount(2)
        await expect(firstTab, 'the ended terminal keeps its tab').toHaveCount(1)
        await expect(firstTab).toHaveAttribute('data-workbench-dock-group', 'right')
        await expect(firstTab).toHaveAttribute('data-workbench-tab-active', 'false')
        const tab = rightHeader.locator(`${TERMINAL_TAB}:not([data-workbench-tab-key="${TAB_KEY_PREFIX}${firstId}"])`)
        await expect(tab).toHaveCount(1)
        await expect(tab, 'the fresh shell opens in the same right dock').toHaveAttribute(
          'data-workbench-dock-group',
          'right'
        )
        await expect(tab, 'the fresh shell becomes the active tab').toHaveAttribute('data-workbench-tab-active', 'true')
        await expect(rightPane).toHaveAttribute('data-right-pane-mode', 'docked')
        await expect(
          page.getByTestId('agent-workbench-bottom-group').locator(TERMINAL_TAB),
          'the bottom dock receives no terminal tab'
        ).toHaveCount(0)
        const id = await tabResourceId(tab)
        expect(id, 'the fresh shell is a new resource').not.toBe(firstId)
        await expect
          .poll(async () => {
            const resource = (await listShells(page, sessionId)).find((item) => item.id === id)
            return resource?.process.kind === 'running' && resource.control.kind === 'user'
          }, 'the fresh shell spawns and is controlled by the user')
          .toBe(true)
        await expect(surface.getByText(ENDED, { exact: true }), 'the active pane is not an ended view').toHaveCount(0)
        // Still no resize: the fresh shell must take the keyboard once its view attached.
        await focusInput('the fresh shell accepts keyboard input without a manual resize')
        await runEcho(fresh)
        await expect(output, 'the fresh shell shows its own output only').not.toContainText(last)
        await expect(status, 'the running fresh shell shows no ended status').toHaveCount(0)
        await expectNoStaleWarning('while the fresh shell runs')
        await attachShells('5) fresh', sessionId)
        await screenshot('MP-217 fresh terminal answered in the same dock')
        return { freshTab: tab, freshId: id }
      })

    await test.step('6) The fresh shell exits too; switching back to the first tab shows its retained output', async () => {
      await exitShell()
      await expect(output, 'the fresh shell keeps its own last output').toHaveText(outputLine(fresh))
      await expectReleased(sessionId, freshId)
      await expectNoStaleWarning('after the fresh shell ended')
      await firstTab.getByRole('tab').click()
      await expect(firstTab).toHaveAttribute('data-workbench-tab-active', 'true')
      await expect(freshTab).toHaveAttribute('data-workbench-tab-active', 'false')
      await expect(status, 'the first tab shows its ended status again').toHaveText(ENDED)
      await expect(output, 'the first tab shows its retained output').toHaveText(outputLine(last))
      await expect(output, 'the first tab does not show the fresh shell output').not.toContainText(fresh)
      await expect(newTerminal).toBeVisible()
      await expectNoStaleWarning('after switching back to the ended tab')
      await screenshot('MP-217 first terminal tab reopened with its retained output')
    })
  } finally {
    if (sessionId) await attachShells('final', sessionId).catch(() => undefined)
    if (
      originalViewport &&
      (originalViewport.width < DEFAULT_WINDOW_WIDTH || originalViewport.height < DEFAULT_WINDOW_HEIGHT)
    ) {
      await page.setViewportSize(originalViewport).catch(() => undefined)
    }
    const cleanupErrors: string[] = []
    try {
      cleanupErrors.push(
        ...(await page
          .evaluate(
            async ({ agentId, agentName, sessionId }) => {
              const errors: string[] = []
              const failure = (result: Extract<IpcResult<unknown>, { ok: false }>) =>
                `${result.error.code}: ${result.error.message}`
              if (sessionId) {
                const listed = (await window.api.ipcApi.request('terminal.list', {
                  sessionId
                })) as IpcResult<ListedResources>
                if (!listed.ok) errors.push(`Cannot list case terminals for cleanup (${failure(listed)})`)
                else
                  for (const resource of listed.data.resources.filter((item) => item.cleanup !== 'confirmed')) {
                    // A step that failed early may leave its shell running; stop it as the tab close button would.
                    const stopped = (await window.api.ipcApi.request('terminal.stop', {
                      ref: { id: resource.id, host: resource.host },
                      operationId: crypto.randomUUID(),
                      controlRevision: resource.controlRevision,
                      cancelRevision: resource.cancelRevision,
                      onlyIfIdle: false
                    })) as IpcResult<TerminalReceipt>
                    if (!stopped.ok) errors.push(`Cannot stop case terminal ${resource.id} (${failure(stopped)})`)
                    else if (stopped.data.kind === 'rejected')
                      errors.push(`Case terminal ${resource.id} refused to stop (${stopped.data.reason})`)
                  }
              }
              if (agentId) {
                const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
                  agentId,
                  deleteSessions: true
                })) as IpcResult<{ deleted: boolean }>
                if (!deleted.ok) errors.push(`Cannot delete case agent (${failure(deleted)})`)
                else if (!deleted.data.deleted) errors.push('Case agent was not active, so the purge removed nothing')
              }
              const agents = await window.api.dataApi.request({
                id: 'mp217-verify-agents',
                method: 'GET',
                path: '/agents',
                params: { limit: 500 }
              })
              if (
                agents.status !== 200 ||
                ((agents.data as { items: AgentEntity[] } | undefined)?.items ?? []).some(
                  (agent) => agent.name === agentName
                )
              )
                errors.push('Cleanup left the case agent active')
              return errors
            },
            { agentId, agentName, sessionId }
          )
          .catch((error: unknown) => [String(error)]))
      )
    } finally {
      try {
        await page.evaluate((hints) => window.api.preference.set('agent.workbench.hints', hints), previousHints)
      } catch (error) {
        cleanupErrors.push(`Cannot restore workbench hints preference: ${String(error)}`)
      }
    }
    expect.soft(cleanupErrors, 'Case cleanup must leave no shells, sessions or preferences behind').toEqual([])
  }
}
