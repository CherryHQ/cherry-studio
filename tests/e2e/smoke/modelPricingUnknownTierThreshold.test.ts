import { rm } from 'node:fs/promises'

import type { Page } from '@playwright/test'

import type { CreateModelDto } from '../../../src/shared/data/api/schemas/models'
import type { CreateProviderDto } from '../../../src/shared/data/api/schemas/providers'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { closeElectronApp, expect, launchSmokeElectron, test as base } from './fixtures/electron.fixture'
import { openSettings } from './utils/navigation'
import { uiLocator } from './utils/uiLocator'

const test = base.extend({
  electronApp: async ({}, use, testInfo) => {
    const profileRoot = testInfo.outputPath('profile')
    const env = { ...process.env, NODE_ENV: 'development', CS_DEV_PROFILE_ROOT: profileRoot }
    Reflect.deleteProperty(env, 'ELECTRON_RENDERER_URL')
    try {
      const app = await launchSmokeElectron({ args: ['.'], env, timeout: 60_000 })
      try {
        await use(app)
      } finally {
        await closeElectronApp(app)
      }
    } finally {
      await rm(profileRoot, { recursive: true, force: true, maxRetries: 3 })
    }
  }
})

const providerId = 'pricing-smoke'
const modelId = 'unknown-rate-tier'
const pricing = {
  input: { perMillionTokens: 2 },
  output: { perMillionTokens: 5 },
  inputTokenTiers: [{ minInputTokens: 1000, input: { perMillionTokens: null }, output: { perMillionTokens: null } }]
}

async function seedPricing(page: Page) {
  const provider: CreateProviderDto = {
    providerId,
    name: 'Pricing smoke',
    defaultChatEndpoint: 'openai-chat-completions',
    endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://pricing.invalid/v1' } }
  }
  const model: CreateModelDto = {
    providerId,
    modelId,
    endpointTypes: ['openai-chat-completions'],
    inputModalities: ['text'],
    outputModalities: ['text'],
    pricing
  }
  const statuses = await page.evaluate(
    async ({ provider, model }) => {
      const created = await window.api.dataApi.request({
        id: 'pricing-provider',
        method: 'POST',
        path: '/providers',
        body: provider
      })
      const enabled = await window.api.dataApi.request({
        id: 'pricing-enable',
        method: 'PATCH',
        path: `/providers/${provider.providerId}`,
        body: { isEnabled: true }
      })
      const added = await window.api.dataApi.request({
        id: 'pricing-model',
        method: 'POST',
        path: '/models',
        body: [model]
      })
      return [created.status, enabled.status, added.status]
    },
    { provider, model }
  )
  expect(statuses).toEqual([201, 200, 201])
}

async function reloadAndCheckPricing(page: Page) {
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(uiLocator(page, 'app.shell').first()).toBeVisible({ timeout: 60_000 })
  const saved = await page.evaluate(
    (path) => window.api.dataApi.request({ id: 'pricing-read', method: 'GET', path }),
    `/models/${providerId}::${modelId}`
  )
  expect(saved).toMatchObject({ status: 200, data: { pricing } })

  await openSettings(page)
  await uiLocator(page, 'settings.navigation').getByRole('button', { name: 'Model Provider', exact: true }).click()
  await page.getByTestId(`provider-list-item-${providerId}`).click()
  const list = page.getByTestId('provider-model-list')
  await list.scrollIntoViewIfNeeded()
  await expect(list.getByText(modelId, { exact: true })).toBeVisible()
  await list.getByRole('button', { name: 'Cost calculation', exact: true }).click()
  const preview = page.getByRole('region', { name: 'Unit price preview' })
  const tier = preview.getByRole('row', { name: /From 1000 input tokens/ })
  await tier.scrollIntoViewIfNeeded()
  await expect(tier).toBeVisible()
  await expect(tier.getByRole('cell').nth(1)).toHaveText('Unable to estimate')
  await expect(tier.getByRole('cell').nth(2)).toHaveText('Unable to estimate')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(preview).toBeHidden()

  await list.getByRole('button', { name: 'Settings', exact: true }).click()
  const drawer = page.getByTestId('provider-settings-model-edit-drawer-content')
  const threshold = drawer.getByRole('spinbutton', { name: 'Starts at input tokens, tier 2', exact: true })
  await threshold.scrollIntoViewIfNeeded()
  await expect(threshold).toHaveValue('1000')
  await expect(drawer.getByRole('spinbutton', { name: 'Input Price, tier 2', exact: true })).toHaveValue('')
  await expect(drawer.getByRole('spinbutton', { name: 'Output Price, tier 2', exact: true })).toHaveValue('')
  return { drawer, threshold }
}

test('clearing a saved unknown-rate tier threshold shows validation and preserves pricing after reload', async ({
  mainWindow
}, testInfo) => {
  const shell = uiLocator(mainWindow, 'app.shell')
  const onboarding = mainWindow.locator('[data-onboarding-language-select]')
  await expect(shell.or(onboarding).filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 })
  const preferences = {
    'app.language': 'en-US',
    'app.onboarding.provider_setup.status': 'skipped',
    'app.privacy.policy_version': LATEST_PRIVACY_POLICY_VERSION
  } as const
  const readback = await mainWindow.evaluate(async (values) => {
    await window.api.preference.setMultiple(values)
    return {
      'app.language': await window.api.preference.get('app.language'),
      'app.onboarding.provider_setup.status': await window.api.preference.get('app.onboarding.provider_setup.status'),
      'app.privacy.policy_version': await window.api.preference.get('app.privacy.policy_version')
    }
  }, preferences)
  expect(readback).toEqual(preferences)
  await seedPricing(mainWindow)

  const { drawer, threshold } = await reloadAndCheckPricing(mainWindow)
  await threshold.fill('')
  await threshold.blur()
  await expect(threshold).toHaveValue('')
  await expect(threshold).toHaveAttribute('aria-invalid', 'true')
  const error = drawer.getByRole('alert')
  await expect(error).toHaveText(/\S/)
  await error.scrollIntoViewIfNeeded()
  await expect(error).toBeVisible()
  await expect(error).toBeInViewport()
  await expect(threshold).toBeInViewport()

  const screenshotPath = testInfo.outputPath('issue-27806-validation.png')
  await mainWindow.screenshot({ path: screenshotPath })
  await testInfo.attach('issue-27806-validation', { path: screenshotPath, contentType: 'image/png' })

  await reloadAndCheckPricing(mainWindow)
})
