import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'

import type { Page } from '@playwright/test'

import {
  AgentWorkspaceCreateDefaultsSchema,
  AgentWorkspaceEntitySchema
} from '../../../src/shared/data/api/schemas/agentWorkspaces'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

function samePath(left: string, right: string) {
  const canonical = (value: string) => {
    try {
      return realpathSync.native(value.trim())
    } catch {
      return value.trim()
    }
  }
  const a = canonical(left)
  const b = canonical(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

async function listWorkspaces(page: Page) {
  const result = await page.evaluate(() =>
    window.api.dataApi.request({ id: crypto.randomUUID(), method: 'GET', path: '/agent-workspaces' })
  )
  return AgentWorkspaceEntitySchema.array()
    .parse(result.data)
    .map(({ id, name, path }) => ({ id, name, path }))
}

test('Project section header action opens the shared Create project dialog and lists the created project', async ({
  mainWindow: page
}) => {
  test.setTimeout(240_000)
  const profile = process.env.CS_DEV_PROFILE_ROOT
  expect(profile, 'Run with an isolated CS_DEV_PROFILE_ROOT').toBeTruthy()

  const previous = await page.evaluate(async () => ({
    displayMode: await window.api.preference.get('agent.session.display_mode'),
    language: await window.api.preference.get('app.language'),
    policyVersion: await window.api.preference.get('app.privacy.policy_version'),
    providerSetup: await window.api.preference.get('app.onboarding.provider_setup.status')
  }))
  const suffix = randomUUID().slice(0, 8)
  const seedProject = `Seed project ${suffix}`
  const createdProject = `Smoke project ${suffix}`
  // Section headers only render once the list holds more than one section, so a session custom group
  // supplies the second section next to Project; the seed folder gives Project a group of its own.
  const seedDir = mkdtempSync(join(profile!, 'project-section-seed-'))

  try {
    await page.evaluate(async (version) => {
      await window.api.preference.set('app.privacy.policy_version', version)
      await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
      await window.api.preference.set('app.language', 'en-US')
      await window.api.preference.set('agent.session.display_mode', 'workdir')
    }, LATEST_PRIVACY_POLICY_VERSION)
    const seeded = await page.evaluate(
      async ({ path, name, group }) => {
        const workspace = await window.api.ipcApi.request('ai.agent.workspace.register', { path, name })
        const created = await window.api.dataApi.request({
          id: crypto.randomUUID(),
          method: 'POST',
          path: '/groups',
          body: { entityType: 'session', name: group }
        })
        return { workspace, groupStatus: created.status }
      },
      { path: seedDir, name: seedProject, group: `Smoke group ${suffix}` }
    )
    expect(seeded.workspace).toMatchObject({ ok: true })
    expect(seeded.groupStatus).toBe(201)
    const defaultsResult = await page.evaluate(() =>
      window.api.ipcApi.request('ai.agent.workspace.get_create_defaults')
    )
    expect(defaultsResult).toMatchObject({ ok: true })
    const defaults = AgentWorkspaceCreateDefaultsSchema.parse((defaultsResult as { data: unknown }).data)

    await page.reload()
    await expect(uiLocator(page, 'app.shell').first()).toBeVisible({ timeout: 90_000 })
    await selectSidebarApp(page, 'Work')
    const view = uiLocator(page, 'agent.view').filter({ visible: true }).first()
    await expect(view).toBeVisible()
    const projectSection = view.getByRole('button', { name: 'Project', exact: true })
    await expect(projectSection).toBeVisible()
    await expect(view.getByRole('button', { name: seedProject, exact: true })).toBeVisible()

    const createProject = projectSection.locator('..').getByRole('button', { name: 'Create project', exact: true })
    await projectSection.hover()
    await expect(createProject).toBeVisible()
    await expect(createProject.locator('..')).toHaveCSS('opacity', '1')
    await expect(view.getByRole('button', { name: createdProject, exact: true })).toHaveCount(0)

    await createProject.click()
    const dialog = page.getByRole('dialog', { name: 'Create project', exact: true })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('tab', { name: 'Local folder', exact: true })).toBeVisible()
    await expect(dialog.getByRole('tab', { name: 'Empty project', exact: true })).toBeVisible()

    await dialog.getByRole('tab', { name: 'Empty project', exact: true }).click()
    await expect(dialog.getByText(defaults.defaultProjectsDir, { exact: true })).toBeVisible()
    await dialog.getByLabel('Project name').fill(createdProject)
    const submit = dialog.getByRole('button', { name: 'Create', exact: true })
    await expect(submit).toBeEnabled()
    await submit.click()
    await expect(dialog).toBeHidden()
    await expect(view.getByRole('button', { name: createdProject, exact: true })).toBeVisible()

    const rows = await listWorkspaces(page)
    expect(rows.map((row) => row.name).sort()).toEqual([seedProject, createdProject].sort())
    const created = rows.find((row) => row.name === createdProject)!
    const expectedPath = join(realpathSync(defaults.defaultProjectsDir), createdProject)
    expect(samePath(created.path, expectedPath), `created=${created.path} expected=${expectedPath}`).toBe(true)
    expect(statSync(created.path).isDirectory()).toBe(true)
    expect(existsSync(join(created.path, '.git'))).toBe(defaults.gitAvailable)
  } finally {
    await page.evaluate(async (prefs) => {
      await window.api.preference.set('agent.session.display_mode', prefs.displayMode)
      await window.api.preference.set('app.language', prefs.language)
      await window.api.preference.set('app.privacy.policy_version', prefs.policyVersion)
      await window.api.preference.set('app.onboarding.provider_setup.status', prefs.providerSetup)
    }, previous)
  }
})
