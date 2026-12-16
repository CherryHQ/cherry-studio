import { rm } from 'node:fs/promises'

import { _electron as electron } from '@playwright/test'

import en from '../../../src/renderer/i18n/locales/en-us.json'
import type { IpcResult } from '../../../src/shared/ipc/errors/IpcError'
import type { OutputFor } from '../../../src/shared/ipc/types'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test as base } from './fixtures/electron.fixture'

const test = base.extend({
  electronApp: async ({}, runTest, testInfo) => {
    const profile = testInfo.outputPath('profile')
    const app = await electron.launch({
      args: ['.'],
      env: { ...process.env, NODE_ENV: 'development', CS_DEV_PROFILE_ROOT: profile },
      timeout: 60000
    })
    try {
      await runTest(app)
    } finally {
      try {
        await app.close()
      } finally {
        await rm(profile, { recursive: true, force: true })
      }
    }
  }
})

test('abandoning manual Feishu credentials preserves the persisted channel binding', async ({
  mainWindow
}, testInfo) => {
  await mainWindow.evaluate(async (policyVersion) => {
    await window.api.preference.set('app.privacy.policy_version', policyVersion)
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
    await window.api.preference.set('app.language', 'en-US')
  }, LATEST_PRIVACY_POLICY_VERSION)
  await mainWindow.reload()
  await expect(mainWindow.locator('[data-ui~="app.shell"]').first()).toBeVisible({ timeout: 60000 })

  const seeded = await mainWindow.evaluate(async () => {
    const credential = (await window.api.ipcApi.request('credential.feishu.create_application', {
      label: 'Existing Feishu application',
      domain: 'feishu',
      appId: 'cli_binding_regression',
      appSecret: 'e2e-not-a-real-secret'
    })) as IpcResult<OutputFor<'credential.feishu.create_application'>>
    if (!credential.ok) throw new Error('Could not create test credentials')
    const { id: credentialId } = credential.data
    const channel = (await window.api.ipcApi.request('channel.create', {
      type: 'feishu',
      name: 'Feishu binding regression',
      workspace: { type: 'system' },
      isActive: true,
      config: { applicationCredentialId: credentialId, allowed_chat_ids: [] }
    })) as IpcResult<OutputFor<'channel.create'>>
    if (!channel.ok) throw new Error('Could not create test channel')
    return { credentialId, channelId: channel.data.id }
  })

  const sidebar = mainWindow.locator('[data-ui~="app.sidebar"]').filter({ visible: true })
  await sidebar.getByRole('button', { name: en['settings.title'], exact: true }).click()
  const settings = mainWindow.locator('[data-ui~="settings.view"]').filter({ visible: true })
  await settings.getByRole('button', { name: en['settings.channels.title'], exact: true }).click()
  await settings.getByRole('button', { name: new RegExp(en['agent.channels.feishu.title']) }).click()
  await settings.getByRole('button', { name: en['common.edit'], exact: true }).click()
  const dialog = mainWindow.getByRole('dialog', { name: 'Feishu binding regression', exact: true })
  await expect(dialog.getByRole('combobox', { name: en['credentials.feishu.application'] })).toContainText(
    'Existing Feishu application'
  )
  await dialog.getByRole('button', { name: en['credentials.feishu.manual'], exact: true }).click()
  await dialog.getByLabel(en['agent.channels.feishu.appSecret'], { exact: true }).fill('discarded-draft')
  await dialog.getByRole('button', { name: en['common.back'], exact: true }).click()

  const readBinding = () =>
    mainWindow.evaluate(async (channelId) => {
      const response = await window.api.dataApi.request({
        id: 'read-feishu-binding',
        method: 'GET',
        path: `/agent-channels/${channelId}`
      })
      if (response.status !== 200) throw new Error('Could not read test channel')
      return response.data as { config: { applicationCredentialId: string | null } }
    }, seeded.channelId)
  expect((await readBinding()).config.applicationCredentialId).toBe(seeded.credentialId)
  await expect(dialog.getByRole('combobox', { name: en['credentials.feishu.application'] })).toContainText(
    'Existing Feishu application'
  )

  await mainWindow.reload()
  await expect(mainWindow.locator('[data-ui~="app.shell"]').first()).toBeVisible()
  expect((await readBinding()).config.applicationCredentialId).toBe(seeded.credentialId)
  const screenshot = testInfo.outputPath('binding-preserved.png')
  await mainWindow.screenshot({ path: screenshot })
  await testInfo.attach('binding-preserved', { path: screenshot, contentType: 'image/png' })
})
