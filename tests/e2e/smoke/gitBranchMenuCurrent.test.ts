import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { Page } from '@playwright/test'
import * as z from 'zod'

import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

const entity = z.object({ id: z.string().min(1) })
const entityResult = z.object({ ok: z.literal(true), data: z.union([entity, z.object({ data: entity })]) })

function entityId(result: unknown) {
  const { data } = entityResult.parse(result)
  return 'id' in data ? data.id : data.data.id
}

async function openWorkspace(page: Page, repoDir: string) {
  const shell = uiLocator(page, 'app.shell').first()
  const ready = shell.or(page.locator('[data-onboarding-language-select]')).filter({ visible: true }).first()
  await expect(ready).toBeVisible({ timeout: 60_000 })
  await page.evaluate(async () => {
    await window.api.preference.set('app.privacy.policy_version', '20261126')
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
    await window.api.preference.set('app.language', 'en-US')
  })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(ready).toBeVisible({ timeout: 30_000 })

  const registered = await page.evaluate(
    (dir) => window.api.ipcApi.request('ai.agent.workspace.register', { path: dir }),
    repoDir
  )
  const workspaceId = entityId(registered)
  const providerId = `branch-smoke-${Date.now()}`
  const modelId = 'branch-model'
  const agentName = 'Branch smoke agent'
  const sessionName = 'Branch smoke session'
  const provider = await page.evaluate(
    (providerId) =>
      window.api.dataApi.request({
        id: `${providerId}-create`,
        method: 'POST',
        path: '/providers',
        body: {
          providerId,
          name: 'Branch smoke mock',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: { 'openai-chat-completions': { baseUrl: 'http://127.0.0.1:9/v1' } },
          apiKeys: [{ id: 'mock-key', key: 'mock-key', isEnabled: true }]
        }
      }),
    providerId
  )
  expect(provider.status).toBe(201)
  const enabled = await page.evaluate(
    (providerId) =>
      window.api.dataApi.request({
        id: `${providerId}-enable`,
        method: 'PATCH',
        path: `/providers/${providerId}`,
        body: { isEnabled: true }
      }),
    providerId
  )
  expect(enabled.status).toBe(200)
  const models = await page.evaluate(
    ({ providerId, modelId }) =>
      window.api.dataApi.request({
        id: `${providerId}-model`,
        method: 'POST',
        path: '/models',
        body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
      }),
    { providerId, modelId }
  )
  expect(models.status).toBe(201)
  const created = await page.evaluate(
    ({ name, model }) =>
      window.api.ipcApi.request('ai.agent.create', {
        type: 'pi-durable',
        name,
        model,
        instructions: 'Answer briefly.'
      }),
    { name: agentName, model: createUniqueModelId(providerId, modelId) }
  )
  const session = await page.evaluate(
    ({ agentId, name, workspaceId }) =>
      window.api.dataApi.request({
        id: 'branch-smoke-session',
        method: 'POST',
        path: '/agent-sessions',
        body: { agentId, name, workspace: { type: 'user', workspaceId } }
      }),
    { agentId: entityId(created), name: sessionName, workspaceId }
  )
  expect(session.status).toBe(201)

  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(shell).toBeVisible({ timeout: 30_000 })
  const vcs = await page.evaluate(() =>
    window.api.ipcApi.request('plugin.set_enabled', { pluginId: 'builtin.vcs', enabled: true })
  )
  expect(vcs).toMatchObject({ ok: true })
  // Fresh profiles need time to register the VCS composer extension.
  await page.waitForTimeout(3_000)
  await selectSidebarApp(page, 'Work')
  const view = uiLocator(page, 'agent.view').filter({ visible: true }).first()
  const agentHeader = view.getByRole('button', { name: agentName, exact: true }).first()
  await agentHeader.click()
  const conversation = view.getByText(sessionName, { exact: true }).first()
  if (!(await conversation.isVisible())) {
    await agentHeader.hover()
    await agentHeader.locator('..').getByRole('button', { name: 'Expand', exact: true }).click()
  }
  await conversation.click()
}

test('Git branch menu and trigger follow external checkouts on reopen and while open', async ({
  mainWindow: page
}, testInfo) => {
  test.setTimeout(240_000)
  const repo = await mkdtemp(path.join(tmpdir(), 'cs-branch-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  try {
    git('init', '-b', 'main')
    git('config', 'user.email', 'smoke@example.com')
    git('config', 'user.name', 'Branch smoke')
    await writeFile(path.join(repo, 'README.md'), '# Branch smoke\n')
    git('add', 'README.md')
    git('commit', '--no-gpg-sign', '-m', 'Initial commit')
    git('branch', 'feature/two')

    await openWorkspace(page, repo)
    const trigger = uiLocator(page, 'agents.workspace-environment-composer-bar').getByTestId(
      'git-branch-switcher-trigger'
    )
    const triggerText = async () => (await trigger.innerText()).trim()
    const current = page.getByText('Current', { exact: true }).filter({ visible: true })
    // Branch rows have no locator of their own. Read the nearest label containing the marker.
    const currentMarker = () =>
      current.evaluateAll(([marker]) => {
        let node = marker?.parentElement
        for (let i = 0; i < 8 && node; i += 1) {
          const text = (node.textContent ?? '').trim()
          if (text.length > 'Current'.length && text.length < 80) return text
          node = node.parentElement
        }
        return null
      })
    const screenshot = async (name: string) => {
      const output = testInfo.outputPath(name)
      await page.screenshot({ path: output })
      await testInfo.attach(name, { path: output, contentType: 'image/png' })
    }

    await expect(trigger).toBeVisible({ timeout: 30_000 })
    await expect.poll(triggerText, { timeout: 15_000 }).toBe('main')
    await trigger.click()
    await expect.poll(async () => (await currentMarker()) ?? '', { timeout: 15_000 }).toContain('main')
    const primedAt = performance.now()
    await screenshot('1-baseline.png')
    await page.keyboard.press('Escape')
    await expect(current).toBeHidden()

    await test.step('Reopen inside the five-second cache window after an external checkout', async () => {
      git('checkout', 'feature/two')
      const reopenedAt = performance.now()
      await trigger.click()
      await expect(trigger).toHaveAttribute('aria-expanded', 'true')
      expect(performance.now() - primedAt).toBeLessThan(5_000)
      // Capture the observable state 3 s after reopening: well inside the fix's
      // refresh window, far short of the 15 s the stale build needs to give up.
      await page.waitForTimeout(3_000)
      await screenshot('2-scenario-a-after-reopen.png')
      await expect.poll(async () => (await currentMarker()) ?? '', { timeout: 15_000 }).toContain('feature/two')
      const msToCurrent = Math.round(performance.now() - reopenedAt)
      await testInfo.attach('scenario-a.json', {
        body: JSON.stringify({ msToCurrent }),
        contentType: 'application/json'
      })
      await expect.poll(triggerText, { timeout: 15_000 }).toBe('feature/two')
      await screenshot('2-scenario-a-reopen.png')
    })

    await test.step('Follow another external checkout without reopening the menu', async () => {
      await page.waitForTimeout(7_000)
      await expect(current).toBeVisible()
      git('checkout', 'main')
      await expect.poll(async () => (await currentMarker()) ?? '', { timeout: 15_000 }).toContain('main')
      await expect.poll(triggerText, { timeout: 15_000 }).toBe('main')
      expect(git('rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main')
      await screenshot('3-scenario-b-kept-open.png')
    })
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 5 })
  }
})
