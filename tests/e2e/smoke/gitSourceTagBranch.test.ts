import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

import type { Page } from '@playwright/test'

import { AgentWorkspaceEntitySchema } from '../../../src/shared/data/api/schemas/agentWorkspaces'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

async function serveRepository(profile: string) {
  const repo = join(profile, 'demo.git')
  git(profile, 'init', '--bare', '--initial-branch=main', repo)
  const tree = git(repo, 'mktree')
  const commit = git(
    repo,
    '-c',
    'user.name=Smoke',
    '-c',
    'user.email=smoke@example.com',
    'commit-tree',
    tree,
    '-m',
    'Initial'
  )
  git(repo, 'update-ref', 'refs/heads/main', commit)
  git(repo, 'branch', 'feat/demo')
  git(repo, 'tag', 'qa-release')
  git(repo, 'update-server-info')

  // Serve only the files Git needs for a dumb HTTP clone.
  const server = createServer((req, res) => {
    const file = new URL(req.url!, 'http://localhost').pathname.slice(1)
    if (
      !/^demo\.git\/(HEAD|info\/refs|objects\/(info\/packs|[a-f0-9]{2}\/[a-f0-9]+))$/.test(file) ||
      !existsSync(join(profile, file))
    ) {
      res.writeHead(404).end()
      return
    }
    res.end(readFileSync(join(profile, file)))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing Git server port')
  return { server, url: `http://127.0.0.1:${address.port}/demo.git` }
}

async function workspaces(page: Page) {
  const result = await page.evaluate(() =>
    window.api.dataApi.request({ id: crypto.randomUUID(), method: 'GET', path: '/agent-workspaces' })
  )
  return AgentWorkspaceEntitySchema.array()
    .parse(result.data)
    .map(({ id, path }) => ({ id, path }))
}

test('Git project rejects a tag and reuses a real branch', async ({ mainWindow: page }, testInfo) => {
  await page.evaluate(async (version) => {
    await window.api.preference.set('app.privacy.policy_version', version)
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
    await window.api.preference.set('app.language', 'en-US')
  }, LATEST_PRIVACY_POLICY_VERSION)
  const plugin = await page.evaluate(() =>
    window.api.ipcApi.request('plugin.set_enabled', { pluginId: 'builtin.vcs', enabled: true })
  )
  expect(plugin).toMatchObject({ ok: true })
  await page.reload()
  await expect(uiLocator(page, 'app.shell')).toBeVisible()
  await selectSidebarApp(page, 'Work')
  await expect(uiLocator(page, 'agent.view').first()).toBeVisible()

  const profile = process.env.CS_DEV_PROFILE_ROOT
  if (!profile) throw new Error('Expected an isolated smoke profile')
  const root = join(profile, '.cherrystudio', 'repos')
  const entries = () => (existsSync(root) ? readdirSync(root) : [])

  const { server, url } = await serveRepository(profile)
  // The one-time project Overview coachmark is a radix popover with role="dialog"
  // (OnboardingGuideHost.tsx), so scope to the project-create dialog content.
  const dialog = page.locator('[data-slot="dialog-content"]')
  const branch = dialog.getByLabel('Branch (optional)')
  const submit = dialog.getByRole('button', { name: 'Create', exact: true })
  const alert = dialog.getByRole('alert')
  const project = page.getByRole('button', { name: 'demo', exact: true })
  async function openProject() {
    await page.getByRole('button', { name: /^(No project|demo)$/ }).click()
    await page.getByText('Add new project', { exact: true }).click()
    await dialog.getByRole('tab', { name: 'Git', exact: true }).click()
    await dialog.getByLabel('Repository URL').fill(url)
  }
  // The coachmark can appear once the create dialog closes; dismiss it so it cannot intercept clicks.
  async function dismissProjectGuide() {
    const guide = page.locator('[data-onboarding-guide]')
    if (await guide.isVisible().catch(() => false)) await guide.getByRole('button').first().click()
    await expect(guide).toBeHidden()
  }

  try {
    await openProject()
    await branch.fill('qa-release')
    await submit.click()
    // Capture either the inline rejection or a completed checkout before asserting the outcome.
    await alert.or(project).first().waitFor()
    await page.screenshot({
      path: testInfo.outputPath('tag-result.png'),
      animations: 'disabled',
      scale: 'css',
      maskColor: '#d1d5db',
      mask: [page.locator('[title*="repos"]')]
    })
    const current = await workspaces(page)
    for (const row of current) {
      console.log('Unexpected checkout after qa-release:', git(row.path, 'rev-parse', '--abbrev-ref', 'HEAD'))
    }
    await expect(alert).toContainText('is a Git tag, not a branch')
    await expect(dialog).toBeVisible()
    expect(current).toEqual([])
    expect(entries()).toEqual([])

    await branch.fill('feat/demo')
    await submit.click()
    await expect(dialog).toBeHidden()
    await dismissProjectGuide()
    await expect(project).toBeVisible()
    const created = await workspaces(page)
    expect(created).toHaveLength(1)
    const [checkout] = created
    expect(git(checkout.path, 'branch', '--show-current')).toBe('feat/demo')

    await openProject()
    await branch.fill('feat/demo')
    await submit.click()
    await expect(dialog).toBeHidden()
    await dismissProjectGuide()
    await expect(project).toBeVisible()
    expect(await workspaces(page)).toEqual(created)
    expect(git(checkout.path, 'branch', '--show-current')).toBe('feat/demo')
  } finally {
    server.close()
  }
})
