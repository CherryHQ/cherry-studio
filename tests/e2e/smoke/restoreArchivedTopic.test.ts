import { mkdir, rm } from 'node:fs/promises'

import { type ElectronApplication, type Page } from '@playwright/test'

import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { closeElectronApp, expect, launchSmokeElectron, test as base } from './fixtures/electron.fixture'
import { openAgentSessionRow, seedAgentConversation } from './utils/agentConversation'
import { openSettings } from './utils/navigation'

const AGENT_NAME = 'Restore E2E agent'
const SESSION_NAME = 'Restore E2E session'
const MESSAGES = ['Restore E2E question one', 'Restore E2E answer one', 'Restore E2E question two']

const test = base.extend({
  electronApp: async ({}, provideApp, testInfo) => {
    const profile = testInfo.outputPath('profile')
    await mkdir(profile, { recursive: true })
    let app: ElectronApplication | undefined
    try {
      app = await launchSmokeElectron({
        args: ['.'],
        env: Object.fromEntries(
          Object.entries({ ...process.env, NODE_ENV: 'development', CS_DEV_PROFILE_ROOT: profile }).filter(
            (pair): pair is [string, string] => pair[1] !== undefined && pair[0] !== 'ELECTRON_RENDERER_URL'
          )
        ),
        timeout: 60_000
      })
      await provideApp(app)
    } finally {
      try {
        if (app) await closeElectronApp(app)
      } finally {
        await rm(profile, { recursive: true, force: true })
      }
    }
  }
})

async function mainWindow(app: ElectronApplication) {
  let page: Page | undefined
  await expect
    .poll(
      () => {
        page = app.windows().find((window) => /\/windows\/main\/index\.html(?:[?#]|$)/.test(window.url()))
        return !!page
      },
      { timeout: 60_000 }
    )
    .toBe(true)
  await page!.waitForSelector('#root', { state: 'attached', timeout: 60_000 })
  await page!.waitForLoadState('domcontentloaded')
  return page!
}

async function seed(page: Page) {
  await seedAgentConversation(page, {
    agent: { name: AGENT_NAME },
    conversations: [
      {
        name: SESSION_NAME,
        activeSourceId: 'm2',
        messages: MESSAGES.map((text, index) => ({
          sourceId: `m${index}`,
          ...(index > 0 ? { parentSourceId: `m${index - 1}` } : {}),
          role: index === 1 ? 'assistant' : 'user',
          parts: [{ type: 'text', text, state: 'done' }]
        }))
      }
    ]
  })
}

test('restores an archived conversation and its messages without reloading', async ({ electronApp }) => {
  test.setTimeout(240_000)
  const page = await mainWindow(electronApp)
  await page.evaluate(async (policyVersion) => {
    await window.api.preference.set('app.privacy.policy_version', policyVersion)
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
    await window.api.preference.set('app.language', 'en-US')
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()
  await expect(page.locator('[data-ui~="app.content"]').first()).toBeVisible({ timeout: 60_000 })
  await seed(page)

  const row = page.getByTestId('agent-session-row').filter({ hasText: SESSION_NAME }).first()
  const workView = page.locator('[data-ui~="agent.view"]:visible')
  await page.getByRole('button', { name: 'Work', exact: true }).first().click()
  await openAgentSessionRow(page, SESSION_NAME, AGENT_NAME)
  await expect(row).toHaveAttribute('data-selected', 'true')
  for (const message of MESSAGES) await expect(workView.getByText(message, { exact: true })).toBeVisible()

  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Archive', exact: true }).click()
  for (const message of MESSAGES) await expect(workView.getByText(message, { exact: true })).toBeHidden()

  await openSettings(page)
  await page
    .locator('[data-ui~="settings.navigation"] [data-slot="menu-item"]')
    .filter({ hasText: 'Archive' })
    .first()
    .click()
  const archivedRow = page.locator('[data-slot="item"]').filter({ hasText: SESSION_NAME })
  await expect(archivedRow).toBeVisible()
  await archivedRow.getByRole('button', { name: 'Restore', exact: true }).click()
  await expect(archivedRow).toHaveCount(0)

  await page.getByRole('button', { name: 'Back', exact: true }).first().click()
  await page.getByRole('button', { name: 'Work', exact: true }).first().click()
  await openAgentSessionRow(page, SESSION_NAME, AGENT_NAME)
  await expect(row).toHaveAttribute('data-selected', 'true')
  for (const message of MESSAGES) await expect(workView.getByText(message, { exact: true })).toBeVisible()
})
