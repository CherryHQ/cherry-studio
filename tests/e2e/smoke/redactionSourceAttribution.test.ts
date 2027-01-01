import { randomUUID } from 'node:crypto'
import { access, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { type Page, type TestInfo } from '@playwright/test'

import en from '../../../src/renderer/i18n/locales/en-us.json'
import type { IpcResult } from '../../../src/shared/ipc/errors/IpcError'
import type { OutputFor } from '../../../src/shared/ipc/types'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'
import { openSettings } from './utils/navigation'
import { uiLocator } from './utils/uiLocator'

const copy = {
  builtinTools: en['settings.menuGroups.builtinTools'],
  title: en['settings.redaction.title'],
  overview: en['settings.redaction.tabs.overview'],
  sparkline: en['settings.redaction.hero.sparkline_label'],
  masterToggle: en['settings.redaction.master_toggle'],
  auditViewMode: en['settings.redaction.audit.view_mode'],
  byRequest: en['settings.redaction.audit.mode_requests'],
  searchPlaceholder: en['settings.redaction.audit.search_placeholder']
}

// The hero card no longer renders RedactionFlowDiagram (removed together with its two captions).
const removedFlowEmpty = 'Flow paths appear after requests are checked.'
const removedFlowCaption = 'Cherry Studio · On-device redaction'

async function screenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name}.png`)
  await page.screenshot({ path })
  await testInfo.attach(name, { path, contentType: 'image/png' })
}

async function seedAgentAuditRows(page: Page): Promise<void> {
  const info = await page.evaluate(
    async () => (await window.api.ipcApi.request('app.get_info')) as IpcResult<OutputFor<'app.get_info'>>
  )
  expect(info.ok, 'app.get_info must expose the isolated profile paths').toBe(true)
  if (!info.ok) throw new Error('app.get_info failed')
  const dbPath = join(info.data.appDataPath, 'Data', 'cherrystudio.sqlite')
  await access(dbPath)
  const relativePath = relative(await realpath(process.env.CS_DEV_PROFILE_ROOT!), await realpath(dbPath))
  expect(relativePath, 'Seeded audit rows must stay inside the isolated smoke profile').not.toBe('')
  expect(relativePath.startsWith('..')).toBe(false)
  expect(isAbsolute(relativePath)).toBe(false)

  const customAgentId = randomUUID()
  const sameNameAgentId = randomUUID()
  const avatarAgentId = randomUUID()
  const providerId = randomUUID()
  const now = Date.now()
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(
        `INSERT INTO agent_provider (id, preset_id, executable, args, env, encrypted_env, account, created_at, updated_at)
         VALUES (?, 'opencode', NULL, NULL, NULL, NULL, NULL, ?, ?)`
      ).run(providerId, now, now)
      const insertAgent = db.prepare(
        `INSERT INTO agent (id, type, name, description, instructions, model, plan_model, small_model, disabled_tools,
                            configuration, order_key, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, '', '', NULL, NULL, NULL, '[]', ?, ?, ?, ?, NULL)`
      )
      // A custom-named local agent bound to the opencode preset, one whose name equals the preset, and a built-in agent with an emoji avatar.
      insertAgent.run(customAgentId, 'local', 'Release Helper', '{}', 'a', now, now)
      insertAgent.run(sameNameAgentId, 'local', 'OpenCode', '{}', 'b', now, now)
      insertAgent.run(avatarAgentId, 'claude-code', 'Reviewer', '{"avatar":"🤖"}', 'c', now, now)
      const bindProvider = db.prepare(
        `INSERT INTO agent_provider_binding (agent_id, provider_id, enabled, browser_control, model)
         VALUES (?, ?, 1, NULL, '{}')`
      )
      bindProvider.run(customAgentId, providerId)
      bindProvider.run(sameNameAgentId, providerId)

      const insertAudit = db.prepare(
        `INSERT INTO redaction_request_audit
           (id, request_id, session_id, source_type, source_name, source_agent_id, provider_id, provider_name, model_id,
            status, degraded_reason, redacted_count, distinct_value_count, restored_count, unrestored_count,
            secret_hits, rule_hits, local_model_hits, created_at)
         VALUES (?, ?, ?, 'agent', 'Agent', ?, 'openai', 'OpenAI', 'gpt-4o', ?, NULL, ?, ?, 0, ?, ?, ?, 0, ?)`
      )
      // Each row stores the generic legacy source name: attribution comes only from source_agent_id.
      insertAudit.run(
        randomUUID(),
        randomUUID(),
        `smoke-${customAgentId}`,
        customAgentId,
        'redacted',
        1,
        1,
        1,
        1,
        1,
        now
      )
      insertAudit.run(
        randomUUID(),
        randomUUID(),
        `smoke-${sameNameAgentId}`,
        sameNameAgentId,
        'clean',
        0,
        0,
        0,
        0,
        0,
        now - 1000
      )
      insertAudit.run(
        randomUUID(),
        randomUUID(),
        `smoke-${avatarAgentId}`,
        avatarAgentId,
        'clean',
        0,
        0,
        0,
        0,
        0,
        now - 2000
      )
      // Legacy rows recorded before the migration keep source_agent_id NULL and the generic Agent label.
      insertAudit.run(randomUUID(), randomUUID(), 'smoke-legacy', null, 'redacted', 1, 1, 1, 1, 1, now - 3000)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally {
    db.close()
  }
}

test.setTimeout(300_000)

test('Redaction overview spans the hero card and audit rows attribute the source agent', async ({
  mainWindow: page
}, testInfo) => {
  await page.evaluate(async (policyVersion) => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.onboarding.provider_setup.status': 'skipped',
      'app.privacy.policy_version': policyVersion
    })
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()
  await expect(page.locator('[data-ui~="app.shell"]').first(), 'App shell must load after onboarding skip').toBeVisible(
    { timeout: 60_000 }
  )
  await page.setViewportSize({ width: 1280, height: 900 })

  const content = uiLocator(page, 'settings.content')
  const heading = (name: string, exact = true) => content.getByRole('heading', { name, exact })
  const master = content.getByRole('switch', { name: copy.masterToggle, exact: true })
  const overview = content.getByRole('region', { name: copy.overview, exact: true })
  const viewMode = content.getByRole('radiogroup', { name: copy.auditViewMode, exact: true })
  const radio = (name: string) => viewMode.getByRole('radio', { name, exact: true })

  const openRedactionFromMenu = async () => {
    // After a reload the shell can restore the settings tab directly; wait for either entry point before choosing a path.
    await expect(
      page.locator('[data-ui~="app.sidebar"]:visible').or(page.locator('[data-ui~="settings.view"]:visible')).first(),
      'The main shell sidebar or the restored settings page must be visible'
    ).toBeVisible({ timeout: 60_000 })
    await openSettings(page)
    const navigation = page.locator('[data-ui~="settings.navigation"]')
    await expect(navigation, 'Settings navigation must be visible to reach Built-in Tools').toBeVisible({
      timeout: 60_000
    })
    await navigation.getByRole('button', { name: copy.builtinTools, exact: true }).click()
    const tools = page.getByRole('navigation', { name: copy.builtinTools, exact: true })
    await tools.getByRole('button', { name: copy.title, exact: true }).click()
    await expect(heading(copy.title), 'Redaction entry must open its settings page').toBeVisible({ timeout: 60_000 })
  }

  await openRedactionFromMenu()
  await master.click()
  await expect(master).toHaveAttribute('aria-checked', 'true')

  await test.step('the overview hero card spans the timeline full width without the flow diagram', async () => {
    await expect(overview).toBeVisible()
    const chart = overview.getByRole('img', { name: copy.sparkline, exact: true })
    await expect(chart).toBeVisible()
    await expect(overview.getByText(removedFlowEmpty, { exact: true })).toHaveCount(0)
    await expect(overview.getByText(removedFlowCaption, { exact: true })).toHaveCount(0)
    const heroBox = await overview.boundingBox()
    const chartBox = await chart.boundingBox()
    expect(heroBox, 'The overview hero card must be laid out').not.toBeNull()
    expect(chartBox, 'The timeline chart must be laid out').not.toBeNull()
    if (!heroBox || !chartBox) throw new Error('overview layout unavailable')
    expect(
      chartBox.width,
      'The timeline chart should fill the hero card width after the flow diagram was removed'
    ).toBeGreaterThan(heroBox.width * 0.8)
    await screenshot(page, testInfo, 'redaction-overview-full-width')
  })

  await test.step('agent audit rows render the resolved agent, preset hint and avatar', async () => {
    await seedAgentAuditRows(page)
    await page.reload()
    await expect(page.locator('[data-ui~="app.shell"]').first()).toBeVisible({ timeout: 60_000 })
    await openRedactionFromMenu()
    await radio(copy.byRequest).click()
    await expect(radio(copy.byRequest)).toBeChecked()

    await expect(content.getByTitle('Release Helper (OpenCode)', { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(content.getByText('Release Helper', { exact: true })).toBeVisible()
    await expect(content.getByText('(OpenCode)', { exact: true })).toBeVisible()
    await expect(content.getByTitle('OpenCode', { exact: true })).toBeVisible()
    await expect(content.getByTitle('Reviewer', { exact: true })).toBeVisible()
    await expect(content.getByTitle('Agent', { exact: true })).toBeVisible()
    await expect(content.locator('[data-slot="emoji-icon"]').filter({ hasText: '🤖' }).first()).toBeVisible()
    await screenshot(page, testInfo, 'redaction-audit-attribution')
  })

  await test.step('audit search matches the local preset name for a custom-named agent', async () => {
    const rows = content.locator('button:has(time)')
    await expect(rows, 'All seeded audit rows should be listed before searching').toHaveCount(4)
    const search = content.getByRole('searchbox', { name: copy.searchPlaceholder, exact: true })
    await search.fill('OpenCode')
    await expect(rows, 'Only the two opencode-preset rows should remain after searching the preset name').toHaveCount(2)
    await expect(content.getByTitle('Release Helper (OpenCode)', { exact: true })).toBeVisible()
    await expect(content.getByTitle('OpenCode', { exact: true })).toBeVisible()
    await expect(content.getByTitle('Agent', { exact: true })).toHaveCount(0)
    await expect(content.getByTitle('Reviewer', { exact: true })).toHaveCount(0)
    await screenshot(page, testInfo, 'redaction-audit-preset-search')
  })
})
