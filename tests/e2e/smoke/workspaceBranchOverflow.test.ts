import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'

import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { agentWorkspaceTrigger } from '../regression/helpers/agents'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

test('a narrow workspace bar keeps the long branch and New worktree controls usable', async ({ mainWindow: page }) => {
  const profile = process.env.CS_DEV_PROFILE_ROOT
  if (!profile) throw new Error('Expected an isolated smoke profile')
  const project = 'Project for branch layout'
  const branch = 'feature/a-long-branch-name-that-cannot-fit-in-a-narrow-workspace-bar'
  const repo = mkdtempSync(join(profile, 'branch-layout-'))
  execFileSync('git', ['init', '--initial-branch', branch], { cwd: repo })
  execFileSync(
    'git',
    ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.com', 'commit', '--allow-empty', '-m', 'Initial'],
    {
      cwd: repo
    }
  )

  await page.evaluate(async (version) => {
    await window.api.preference.setMultiple({
      'app.privacy.policy_version': version,
      'app.onboarding.provider_setup.status': 'skipped',
      'app.language': 'en-US',
      'app.zoom_factor': 1.25
    })
  }, LATEST_PRIVACY_POLICY_VERSION)
  const plugin = await page.evaluate(() =>
    window.api.ipcApi.request('plugin.set_enabled', { pluginId: 'builtin.vcs', enabled: true })
  )
  expect(plugin).toMatchObject({ ok: true })
  const workspace = await page.evaluate((input) => window.api.ipcApi.request('ai.agent.workspace.register', input), {
    path: repo,
    name: project
  })
  expect(workspace).toMatchObject({ ok: true })

  await page.reload()
  await expect(uiLocator(page, 'app.shell')).toBeVisible()
  await selectSidebarApp(page, 'Work')
  const view = uiLocator(page, 'agent.view').filter({ visible: true })
  await agentWorkspaceTrigger(view).click()
  await page.getByRole('option', { name: project, exact: true }).click()
  await page.setViewportSize({ width: 900, height: 760 })

  const toggle = view.getByRole('checkbox', { name: 'New worktree', exact: true })
  const label = view.getByText('New worktree', { exact: true })
  await expect(toggle).toBeVisible()
  expect(await label.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)

  async function checkBranchPicker(name: string) {
    const picker = view.getByRole('button', { name, exact: true })
    const branchText = picker.getByText(name, { exact: true })
    await expect(picker).toBeVisible()
    // #30024 regressed when the selector stopped passing the host's shrink rule to the real button.
    await expect
      .poll(async () => {
        const [labelBox, pickerBox] = await Promise.all([label.boundingBox(), picker.boundingBox()])
        if (!labelBox || !pickerBox) return undefined
        return pickerBox.x - labelBox.x - labelBox.width
      })
      .toBeGreaterThanOrEqual(0)
    await expect(branchText).toHaveCSS('text-overflow', 'ellipsis')
    expect(await branchText.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeGreaterThan(0)

    const search = page.getByRole('textbox', { name: 'Search branches…' })
    await picker.click()
    await expect(search).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(search).toBeHidden()
  }

  await checkBranchPicker(branch)
  await label.click()
  await expect(toggle).toBeChecked()
  await checkBranchPicker(`Based on ${branch}`)
})
