import { spawnSync } from 'node:child_process'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

import { expect, type JSHandle, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import vcsEn from '../../../../plugins/vcs/src/locales/en-us.json'
import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { test } from '../fixture'
import { createAgent } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const MAIN = 'main'
const FEATURE = 'feature'
const FAILED_TITLE = vcsEn['branch.switch.failed']
const switchedTitle = (branch: string) => vcsEn['branch.switch.success'].replace('{{branch}}', branch)
const CURRENT_TAG = vcsEn['worktree.ref.current']
const DIRTY_TITLE = vcsEn['branch.switch.dirty_title']
const NO_PROJECT = en['agent.session.workspace_selector.no_project']
const CLOSE = en['common.close']
const TRIGGER = '[data-testid="git-branch-switcher-trigger"]'
const POPOVER = '[data-slot="popover-content"]'
const NOTIFICATIONS = '[aria-label="notifications"]'
/** Git dies with this message when `.git/index` is shorter than its header, for example after truncation. */
const INDEX_ERROR = /index file/i
const VCS_PLUGIN_ID = 'builtin.vcs'

type ToastEntry = { role: string; text: string }
type ToastLog = JSHandle<{ entries: ToastEntry[]; stop: () => void }>
type DisabledLog = JSHandle<{ states: boolean[]; stop: () => void }>
type PluginSummary = { id: string; installState: string; runtimeState: string; lastError?: string }

/** The pill only mounts while the built-in Git plugin is enabled, which a fresh profile does not do. */
const setVcsPluginEnabled = (page: Page, enabled: boolean): Promise<PluginSummary> =>
  page.evaluate(
    async ({ pluginId, enabled }) => {
      // Same request as the Settings → Plugins switch; the broadcast activates the UI plugin in every window.
      const result = (await window.api.ipcApi.request('plugin.set_enabled', {
        pluginId,
        enabled
      })) as IpcResult<PluginSummary>
      if (!result.ok) throw new Error(`plugin.set_enabled(${pluginId}, ${enabled}) failed: ${result.error.message}`)
      return result.data
    },
    { pluginId: VCS_PLUGIN_ID, enabled }
  )

const readVcsPlugin = (page: Page): Promise<PluginSummary | undefined> =>
  page.evaluate(async (pluginId) => {
    const result = (await window.api.ipcApi.request('plugin.list')) as IpcResult<PluginSummary[]>
    if (!result.ok) throw new Error(`plugin.list failed: ${result.error.message}`)
    return result.data.find((item) => item.id === pluginId)
  }, VCS_PLUGIN_ID)

/** Toasts auto-dismiss; record each one as it mounts so a transient error cannot escape the absence check. */
const recordToasts = (page: Page): Promise<ToastLog> =>
  page.evaluateHandle((selector) => {
    const entries: ToastEntry[] = []
    const known = new Map<Element, number>()
    const record = () => {
      for (const node of document.querySelectorAll<HTMLElement>(selector)) {
        let index = known.get(node)
        if (index === undefined) {
          index = entries.length
          known.set(node, index)
          entries.push({ role: node.getAttribute('role') ?? '', text: '' })
        }
        entries[index].text = (node.textContent ?? '').trim()
      }
    }
    const observer = new MutationObserver(record)
    observer.observe(document.documentElement, { childList: true, subtree: true })
    return { entries, stop: () => observer.disconnect() }
  }, `${NOTIFICATIONS} [role="status"], ${NOTIFICATIONS} [role="alert"]`)

/**
 * Records every `disabled` state of the picker trigger. The pill disables its trigger while the
 * inspection RPC is in flight, so `[…, true, false]` is the only DOM-visible proof that the
 * re-selection finished, which an absence-of-toast check has to wait for.
 */
const recordTriggerDisabled = (page: Page): Promise<DisabledLog> =>
  page.evaluateHandle((selector) => {
    const states: boolean[] = [document.querySelector(selector)?.hasAttribute('disabled') ?? false]
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (!(record.target instanceof Element) || !record.target.matches(selector)) continue
        const was = record.oldValue !== null
        if (states.at(-1) !== was) states.push(was)
        const now = record.target.hasAttribute('disabled')
        if (states.at(-1) !== now) states.push(now)
      }
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['disabled'],
      attributeOldValue: true,
      subtree: true
    })
    return { states, stop: () => observer.disconnect() }
  }, TRIGGER)

/**
 * MP-205: in the Git branch picker of a project conversation, re-selecting the branch that is already
 * Current is a silent no-op even when the Git index cannot be read (a truncated `.git/index` makes
 * `git status` fail with "index file smaller than expected"). No "Failed to switch branch" toast
 * appears and HEAD and the working tree stay as they were. Switching to another branch while the index
 * is unreadable still reports the real failure; once the index is readable again, switching succeeds
 * and uncommitted changes still open the confirmation dialog.
 *
 * Built-in Git is disabled in a fresh profile, so the scenario enables it through the same
 * `plugin.set_enabled` request as the Settings → Plugins switch and disables it again in cleanup.
 */
export async function gitBranchReselectCurrentBranch(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Real Electron UI, IPC and Git plugin RPC over the real git executable on a case-owned local ' +
      'repository. The built-in Git plugin is enabled through its Settings switch request and restored. ' +
      'No model is contacted: the Agent exists only to open an empty project conversation and no message ' +
      'is sent.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'The Carry changes and Stash & switch actions of the uncommitted-changes dialog are opened and ' +
      'cancelled only; their stash and checkout behaviour stays covered by the Git plugin server tests ' +
      '(as in PR #28773). Remote-tracking branches and linked worktrees are not exercised.'
  })
  const previousDisplayMode = await page.evaluate(() => window.api.preference.get('agent.session.display_mode'))
  const vcsPluginWasDisabled = (await readVcsPlugin(page))?.installState === 'installed-disabled'
  const stamp = Date.now()
  const repoPath = join(app.paths.workspace, `mp205-repo-${stamp}`)
  const projectName = app.resourceName('Project')
  const agentName = app.resourceName('Git Branch Agent')
  let workspaceId: string | undefined
  let toasts: ToastLog | undefined
  let disabled: DisabledLog | undefined

  const gitEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
    LC_ALL: 'C',
    LANG: 'C',
    LC_MESSAGES: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Cherry Regression',
    GIT_AUTHOR_EMAIL: 'regression@cherry.invalid',
    GIT_COMMITTER_NAME: 'Cherry Regression',
    GIT_COMMITTER_EMAIL: 'regression@cherry.invalid'
  }
  const gitResult = (...args: string[]) =>
    spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-C', repoPath, ...args], {
      encoding: 'utf8',
      timeout: 30_000,
      env: gitEnv
    })
  const git = (...args: string[]) => {
    const result = gitResult(...args)
    if (result.status !== 0) {
      throw new Error(`git ${args.join(' ')} exited with ${result.status}: ${result.stderr.trim()}`)
    }
    return result.stdout
  }
  const readHead = async () => (await readFile(join(repoPath, '.git', 'HEAD'), 'utf8')).trim()
  const readIndexSize = async () => (await stat(join(repoPath, '.git', 'index'))).size
  const readWorktree = async () => {
    const files = new Map<string, string>()
    for (const entry of await readdir(repoPath, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const path = join(entry.parentPath, entry.name)
      if (relative(repoPath, path).split(sep)[0] === '.git') continue
      files.set(relative(repoPath, path), await readFile(path, 'utf8'))
    }
    return Object.fromEntries([...files].sort(([a], [b]) => a.localeCompare(b)))
  }
  const toastEntries = async () => (await toasts?.evaluate(({ entries }) => entries.slice())) ?? []
  const disabledStates = async () => (await disabled?.evaluate(({ states }) => states.slice())) ?? []
  /** The pill is disabled while inspecting and re-enabled once the RPC settled; a selection without this round trip proves nothing. */
  const expectInspectionFinished = () =>
    expect
      .poll(
        async () => {
          const states = await disabledStates()
          return states.includes(true) && states.at(-1) === false
        },
        { message: 'The picker must finish inspecting the selected branch', timeout: 20_000 }
      )
      .toBe(true)
  const alerts = () => page.locator(`${NOTIFICATIONS} [role="alert"]`)
  const statuses = () => page.locator(`${NOTIFICATIONS} [role="status"]`)
  const closeToast = async (toast: Locator) => {
    await toast.getByRole('button', { name: CLOSE, exact: true }).click()
    await expect(toast).toHaveCount(0)
  }

  try {
    await test.step('1) Enable built-in Git, create a two-branch local repository, register it as a project and open an empty conversation on it', async () => {
      const enabled = await setVcsPluginEnabled(page, true)
      expect(enabled, 'the built-in Git plugin must be enabled and its server runtime active').toMatchObject({
        installState: 'installed-enabled',
        runtimeState: 'active'
      })
      await mkdir(repoPath, { recursive: true })
      git('init', '--quiet')
      git('symbolic-ref', 'HEAD', `refs/heads/${MAIN}`)
      await writeFile(join(repoPath, 'README.md'), 'MP-205 main')
      git('add', 'README.md')
      git('commit', '--quiet', '-m', 'MP-205 main')
      git('checkout', '--quiet', '-b', FEATURE)
      await writeFile(join(repoPath, 'feature.txt'), 'MP-205 feature')
      git('add', 'feature.txt')
      git('commit', '--quiet', '-m', 'MP-205 feature')
      git('checkout', '--quiet', MAIN)
      expect(await readHead()).toBe(`ref: refs/heads/${MAIN}`)
      expect(git('branch', '--format=%(refname:lstrip=2)').trim().split('\n').sort()).toEqual([FEATURE, MAIN])

      const providerId = await ensureCustomChatProvider(app, page)
      await closeSettings(page)
      const registered = (await page.evaluate(
        ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
        { path: repoPath, name: projectName }
      )) as IpcResult<AgentWorkspaceEntity>
      if (!registered.ok) throw new Error(`Project "${projectName}" was not registered: ${registered.error.message}`)
      workspaceId = registered.data.id
      await createAgent(page, {
        name: agentName,
        runtime: 'Pi',
        permission: 'Full Access',
        model: app.config.customProvider.chatModel,
        providerId
      })
      const view = page.locator('[data-ui~="agent.view"]:visible').first()
      await view.getByRole('button', { name: NO_PROJECT, exact: true }).last().click()
      await page.locator(`[data-option-id="${workspaceId}"]`).click()
      await expect(view.getByRole('button', { name: projectName, exact: true }).last()).toBeVisible()
      await expect(view.getByTestId('git-branch-switcher-trigger'), {
        message: 'The enabled Git plugin must mount its branch pill once the project is selected'
      }).toHaveCount(1)
    })

    await test.step('2) The picker marks the checked-out branch as Current and selected', async () => {
      const view = page.locator('[data-ui~="agent.view"]:visible').first()
      const trigger = view.getByTestId('git-branch-switcher-trigger')
      await expect(trigger, 'The Git plugin must resolve git and show the current branch').toHaveText(MAIN)
      await expect(trigger).toBeEnabled()
      await trigger.click()
      const popover = page.locator(`${POPOVER}:visible`)
      await expect(popover).toHaveCount(1)
      const current = popover.locator(`button[title="${MAIN}"]`)
      const other = popover.locator(`button[title="${FEATURE}"]`)
      await expect(current).toHaveAttribute('aria-pressed', 'true')
      await expect(current).toContainText(CURRENT_TAG)
      await expect(other).toHaveAttribute('aria-pressed', 'false')
      await expect(other).not.toContainText(CURRENT_TAG)
      await screenshot('MP-205 picker with the Current branch selected')
      await page.keyboard.press('Escape')
      await expect(popover).toHaveCount(0)
      expect(await readHead()).toBe(`ref: refs/heads/${MAIN}`)
    })

    await test.step('3) Re-select the Current branch while the Git index is unreadable', async () => {
      // Truncating the index below its header makes every `git status` fail; refs and HEAD stay readable.
      await writeFile(join(repoPath, '.git', 'index'), '')
      expect(await readIndexSize()).toBe(0)
      const status = gitResult('status', '--porcelain=v1', '-z', '--untracked-files=all')
      expect(status.error, 'git must run from the test process').toBeUndefined()
      expect(status.status, 'git status must fail on the truncated index').not.toBe(0)
      expect(status.stderr).toMatch(INDEX_ERROR)

      const view = page.locator('[data-ui~="agent.view"]:visible').first()
      const trigger = view.getByTestId('git-branch-switcher-trigger')
      // Any earlier notification is gone, so the recorder starts from a clean slate.
      await expect(page.locator(`${NOTIFICATIONS} [role="status"], ${NOTIFICATIONS} [role="alert"]`)).toHaveCount(0)
      toasts = await recordToasts(page)
      disabled = await recordTriggerDisabled(page)
      await trigger.click()
      const popover = page.locator(`${POPOVER}:visible`)
      await expect(popover).toHaveCount(1)
      await popover.locator(`button[title="${MAIN}"]`).click()
      await expect(popover).toHaveCount(0)
      await expectInspectionFinished()
    })

    await test.step('4) The re-selection is a silent no-op: no failure toast, HEAD, index and working tree unchanged', async () => {
      // A toast mounts synchronously with the inspection result; allow a frame budget before judging absence.
      await page.waitForTimeout(1_500)
      const entries = await toastEntries()
      expect(
        entries.filter((entry) => entry.role === 'alert'),
        'no error toast'
      ).toEqual([])
      expect(
        entries.filter(
          (entry) =>
            entry.text.includes(FAILED_TITLE) ||
            entry.text.includes(switchedTitle(MAIN)) ||
            INDEX_ERROR.test(entry.text)
        ),
        'no switch toast and no index error'
      ).toEqual([])
      expect(await readHead()).toBe(`ref: refs/heads/${MAIN}`)
      expect(git('rev-parse', 'HEAD')).toBe(git('rev-parse', `refs/heads/${MAIN}`))
      expect(await readIndexSize(), 'the index file is never touched').toBe(0)
      expect(await readWorktree()).toEqual({ 'README.md': 'MP-205 main' })
      const trigger = page.locator('[data-ui~="agent.view"]:visible').first().getByTestId('git-branch-switcher-trigger')
      await expect(trigger).toHaveText(MAIN)
      await expect(trigger).toBeEnabled()
      await screenshot('MP-205 re-selected Current branch with an unreadable index shows no error')
    })

    await test.step('5) Selecting another branch while the index is unreadable still reports the real failure', async () => {
      const trigger = page.locator('[data-ui~="agent.view"]:visible').first().getByTestId('git-branch-switcher-trigger')
      await trigger.click()
      const popover = page.locator(`${POPOVER}:visible`)
      await expect(popover).toHaveCount(1)
      await popover.locator(`button[title="${FEATURE}"]`).click()
      await expect(popover).toHaveCount(0)
      const alert = alerts().filter({ hasText: FAILED_TITLE })
      await expect(alert).toBeVisible()
      await expect(alert).toContainText(INDEX_ERROR)
      await screenshot('MP-205 switching to another branch reports the index failure')
      expect(await readHead()).toBe(`ref: refs/heads/${MAIN}`)
      expect(await readWorktree()).toEqual({ 'README.md': 'MP-205 main' })
      await expect(trigger).toHaveText(MAIN)
      await closeToast(alert)
      expect((await toastEntries()).filter((entry) => entry.role === 'alert')).toHaveLength(1)
    })

    await test.step('6) With a readable index the switch to the other branch succeeds', async () => {
      await rm(join(repoPath, '.git', 'index'))
      git('reset', '--quiet')
      expect(git('status', '--porcelain=v1', '-z', '--untracked-files=all')).toBe('')
      const trigger = page.locator('[data-ui~="agent.view"]:visible').first().getByTestId('git-branch-switcher-trigger')
      await trigger.click()
      const popover = page.locator(`${POPOVER}:visible`)
      await expect(popover).toHaveCount(1)
      await popover.locator(`button[title="${FEATURE}"]`).click()
      await expect(popover).toHaveCount(0)
      const status = statuses().filter({ hasText: switchedTitle(FEATURE) })
      await expect(status).toBeVisible()
      await expect(trigger).toHaveText(FEATURE)
      expect(await readHead()).toBe(`ref: refs/heads/${FEATURE}`)
      expect(await readWorktree()).toEqual({ 'README.md': 'MP-205 main', 'feature.txt': 'MP-205 feature' })
      await closeToast(status)
      await screenshot('MP-205 switch succeeds after the index is readable again')
    })

    await test.step('7) Uncommitted changes still open the confirmation dialog for the other branch', async () => {
      await writeFile(join(repoPath, 'uncommitted.txt'), 'MP-205 uncommitted')
      const trigger = page.locator('[data-ui~="agent.view"]:visible').first().getByTestId('git-branch-switcher-trigger')
      await trigger.click()
      const popover = page.locator(`${POPOVER}:visible`)
      await expect(popover).toHaveCount(1)
      await expect(popover.locator(`button[title="${FEATURE}"]`)).toHaveAttribute('aria-pressed', 'true')
      await popover.locator(`button[title="${MAIN}"]`).click()
      await expect(popover).toHaveCount(0)
      const dialog = page.getByRole('dialog', { name: DIRTY_TITLE, exact: true })
      await expect(dialog).toBeVisible()
      await expect(dialog.getByTestId('git-branch-switch-carry')).toBeVisible()
      await expect(dialog.getByTestId('git-branch-switch-stash')).toBeVisible()
      await screenshot('MP-205 uncommitted changes dialog still opens')
      await dialog.getByRole('button', { name: vcsEn['branch.switch.cancel'], exact: true }).click()
      await expect(dialog).toBeHidden()
      expect(await readHead()).toBe(`ref: refs/heads/${FEATURE}`)
      expect((await toastEntries()).filter((entry) => entry.role === 'alert')).toHaveLength(1)
    })
  } finally {
    await toasts?.evaluate(({ stop }) => stop()).catch(() => undefined)
    await disabled?.evaluate(({ stop }) => stop()).catch(() => undefined)
    await toasts?.dispose().catch(() => undefined)
    await disabled?.dispose().catch(() => undefined)
    const cleanup = page.evaluate(
      async ({ agentName, workspaceId, previousDisplayMode, vcsPluginWasDisabled, vcsPluginId }) => {
        const agents = await window.api.dataApi.request({
          id: 'mp205-cleanup-agents',
          method: 'GET',
          path: '/agents',
          params: { search: agentName, limit: 500 }
        })
        if (agents.status !== 200) throw new Error('Could not list the case Agent for cleanup')
        for (const agent of (agents.data as { items: { id: string; name: string }[] }).items) {
          if (agent.name !== agentName) continue
          const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
            agentId: agent.id,
            deleteSessions: true
          })) as IpcResult<{ deleted: boolean }>
          if (!deleted.ok || !deleted.data.deleted) throw new Error('Case Agent cleanup failed')
        }
        if (workspaceId) {
          const removed = (await window.api.ipcApi.request('ai.agent.workspace.delete', {
            workspaceId
          })) as IpcResult<{ deletedIds: string[] }>
          if (!removed.ok) throw new Error('Case project cleanup failed')
        }
        if (vcsPluginWasDisabled) {
          const restored = (await window.api.ipcApi.request('plugin.set_enabled', {
            pluginId: vcsPluginId,
            enabled: false
          })) as IpcResult<PluginSummary>
          if (!restored.ok) throw new Error('Built-in Git plugin cleanup failed')
        }
        if (typeof previousDisplayMode === 'string') {
          await window.api.preference.set('agent.session.display_mode', previousDisplayMode)
        }
      },
      { agentName, workspaceId, previousDisplayMode, vcsPluginWasDisabled, vcsPluginId: VCS_PLUGIN_ID }
    )
    await cleanup.finally(() =>
      // The harness owns the run directory; only the registration above is shared state.
      rm(repoPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 1_000 }).catch(() => undefined)
    )
  }
}
