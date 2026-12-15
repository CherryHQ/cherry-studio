import { rm } from 'node:fs/promises'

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

test('billing preview distinguishes same-name models and shows their respective prices', async ({
  mainWindow
}, testInfo) => {
  const shell = uiLocator(mainWindow, 'app.shell')
  await expect(shell.or(mainWindow.locator('[data-onboarding-language-select]')).first()).toBeVisible({
    timeout: 60_000
  })

  const preferences = {
    'app.language': 'en-US',
    'app.onboarding.provider_setup.status': 'skipped',
    'app.privacy.policy_version': LATEST_PRIVACY_POLICY_VERSION
  } as const
  const saved = await mainWindow.evaluate(async (values) => {
    await window.api.preference.setMultiple(values)
    return {
      'app.language': await window.api.preference.get('app.language'),
      'app.onboarding.provider_setup.status': await window.api.preference.get('app.onboarding.provider_setup.status'),
      'app.privacy.policy_version': await window.api.preference.get('app.privacy.policy_version')
    }
  }, preferences)
  expect(saved).toEqual(preferences)

  const providerId = 'billing-duplicate-names'
  const statuses = await mainWindow.evaluate(async (providerId) => {
    const provider: CreateProviderDto = {
      providerId,
      name: 'Billing duplicate names',
      defaultChatEndpoint: 'openai-chat-completions',
      endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://billing.invalid/v1' } }
    }
    const paid: CreateModelDto = {
      providerId,
      modelId: 'nvidia/nemotron-3.5-lightning',
      name: 'Nemotron 3.5 Lightning 30B',
      endpointTypes: ['openai-chat-completions'],
      inputModalities: ['text'],
      outputModalities: ['text'],
      pricing: {
        input: { perMillionTokens: 0.07 },
        output: { perMillionTokens: 0.2 },
        cacheRead: { perMillionTokens: 0.04 }
      }
    }
    const models: CreateModelDto[] = [
      paid,
      {
        ...paid,
        modelId: 'nvidia/nemotron-3.5-lightning:free',
        pricing: { input: { perMillionTokens: 0 }, output: { perMillionTokens: 0 } }
      },
      {
        ...paid,
        modelId: 'openai/gpt-4o',
        name: 'GPT-4o',
        pricing: { input: { perMillionTokens: 2.5 }, output: { perMillionTokens: 10 } }
      }
    ]
    const created = await window.api.dataApi.request({
      id: 'create-provider',
      method: 'POST',
      path: '/providers',
      body: provider
    })
    const enabled = await window.api.dataApi.request({
      id: 'enable-provider',
      method: 'PATCH',
      path: `/providers/${providerId}`,
      body: { isEnabled: true }
    })
    const seeded = await window.api.dataApi.request({
      id: 'create-models',
      method: 'POST',
      path: '/models',
      body: models
    })
    return [created.status, enabled.status, seeded.status]
  }, providerId)
  expect(statuses).toEqual([201, 200, 201])

  const response = await mainWindow.evaluate(
    (providerId) =>
      window.api.dataApi.request({ id: 'list-models', method: 'GET', path: '/models', params: { providerId } }),
    providerId
  )
  expect(response.status).toBe(200)
  expect(response.data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: `${providerId}::nvidia/nemotron-3.5-lightning`,
        name: 'Nemotron 3.5 Lightning 30B'
      }),
      expect.objectContaining({
        id: `${providerId}::nvidia/nemotron-3.5-lightning:free`,
        name: 'Nemotron 3.5 Lightning 30B'
      }),
      expect.objectContaining({ id: `${providerId}::openai/gpt-4o`, name: 'GPT-4o' })
    ])
  )

  await mainWindow.reload({ waitUntil: 'domcontentloaded' })
  await expect(shell.first()).toBeVisible({ timeout: 60_000 })
  await openSettings(mainWindow)
  await uiLocator(mainWindow, 'settings.navigation')
    .getByRole('button', { name: 'Model Provider', exact: true })
    .click()
  await mainWindow.getByTestId(`provider-list-item-${providerId}`).click()
  await mainWindow.getByTestId('provider-model-list').scrollIntoViewIfNeeded()
  await mainWindow.getByRole('button', { name: 'Cost calculation', exact: true }).click()
  const preview = mainWindow.getByRole('region', { name: 'Unit price preview', exact: true })
  await expect(preview).toBeVisible()

  const model = preview.getByRole('combobox', { name: 'Model', exact: true })
  await model.click()
  const listbox = mainWindow.getByRole('listbox')
  const paid = listbox.getByRole('option', {
    name: 'Nemotron 3.5 Lightning 30B (nvidia/nemotron-3.5-lightning)',
    exact: true
  })
  const free = listbox.getByRole('option', {
    name: 'Nemotron 3.5 Lightning 30B (nvidia/nemotron-3.5-lightning:free)',
    exact: true
  })
  await expect(paid).toBeVisible()
  await expect(free).toBeVisible()
  await expect(listbox.getByRole('option', { name: 'GPT-4o', exact: true })).toBeVisible()
  await expect(listbox.getByRole('option', { name: 'GPT-4o (openai/gpt-4o)', exact: true })).toHaveCount(0)
  await mainWindow.waitForTimeout(400)
  const optionsPath = testInfo.outputPath('issue-27808-options.png')
  await mainWindow.screenshot({ path: optionsPath })
  await testInfo.attach('issue-27808-options', { path: optionsPath, contentType: 'image/png' })

  await free.click()
  await expect(listbox).toBeHidden()
  await mainWindow.waitForTimeout(400)
  const cells = preview.getByRole('row', { name: /00:00–24:00/ }).getByRole('cell')
  await expect(cells).toHaveText(['00:00–24:00', '0', '0', '0', '0'])
  const freePath = testInfo.outputPath('issue-27808-free-preview.png')
  await mainWindow.screenshot({ path: freePath })
  await testInfo.attach('issue-27808-free-preview', { path: freePath, contentType: 'image/png' })

  await model.click()
  await expect(paid).toBeVisible()
  await paid.click()
  await expect(listbox).toBeHidden()
  await mainWindow.waitForTimeout(400)
  await expect(cells).toHaveText(['00:00–24:00', '0.07', '0.2', '0.04', '0.07'])
  const paidPath = testInfo.outputPath('issue-27808-paid-preview.png')
  await mainWindow.screenshot({ path: paidPath })
  await testInfo.attach('issue-27808-paid-preview', { path: paidPath, contentType: 'image/png' })

  await mainWindow.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(preview).toBeHidden()
})
