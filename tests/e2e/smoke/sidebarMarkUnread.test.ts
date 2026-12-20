import { rm } from 'node:fs/promises'

import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { selectSidebarApp } from '../regression/navigation'
import { test as base, expect, launchSmokeElectron, closeElectronApp } from './fixtures/electron.fixture'

const test = base.extend({
  electronApp: async ({}, use, testInfo) => {
    const profileRoot = testInfo.outputPath('profile')
    const env = { ...process.env, NODE_ENV: 'development', CS_DEV_PROFILE_ROOT: profileRoot }
    Reflect.deleteProperty(env, 'ELECTRON_RENDERER_URL')
    try {
      const app = await launchSmokeElectron({ args: ['.'], env, timeout: 60000 })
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

test.setTimeout(120000)

test('manual unread survives switching and reload until the topic is opened', async ({ mainWindow }, testInfo) => {
  await mainWindow.evaluate(async (version) => {
    await window.api.preference.set('app.privacy.policy_version', version)
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
    await window.api.preference.set('app.language', 'en-US')
  }, LATEST_PRIVACY_POLICY_VERSION)
  const names = ['Review the outline', 'Draft meeting notes']
  await mainWindow.evaluate(async (titles) => {
    const assistant = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/assistants',
      body: { name: 'Sidebar review' }
    })
    if (assistant.status !== 201) throw new Error(JSON.stringify(assistant))
    const assistantId = (assistant.data as { id: string }).id
    for (const name of titles) {
      const topic = await window.api.dataApi.request({
        id: crypto.randomUUID(),
        method: 'POST',
        path: '/topics',
        body: { name, assistantId }
      })
      if (topic.status !== 201) throw new Error(JSON.stringify(topic))
    }
  }, names)

  const chat = mainWindow.locator('[data-ui~="chat.view"]:visible')
  const rows = chat.getByTestId('topic-list-row')
  const target = rows.filter({ hasText: names[0] })
  const other = rows.filter({ hasText: names[1] })
  const reloadChat = async () => {
    await mainWindow.reload()
    await expect(mainWindow.locator('[data-ui~="app.shell"]').first()).toBeVisible({ timeout: 60000 })
    await selectSidebarApp(mainWindow, 'Chat')
    const show = chat.getByRole('button', { name: 'Show Sidebar', exact: true })
    if (await show.isVisible()) await show.click()
    const group = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: 'Sidebar review' }).first()
    await expect(target.or(group).first()).toBeVisible()
    if (await group.isVisible()) {
      await group.hover()
      const expand = group.getByRole('button', { name: 'Expand', exact: true })
      if (await expand.isVisible()) await expand.click()
    }
    await expect(target).toBeVisible()
  }
  await reloadChat()
  await target.click()
  await expect(target).toHaveAttribute('aria-selected', 'true')
  await target.click({ button: 'right' })
  await mainWindow.getByRole('menuitem', { name: /Mark as unread/ }).click()
  await expect(target).toHaveAttribute('data-unread', 'true')
  await reloadChat()
  await expect(target).toHaveAttribute('aria-selected', 'true')
  await expect(target).toHaveAttribute('data-unread', 'true')
  await target.click({ button: 'right' })
  await expect(mainWindow.getByRole('menuitem', { name: /Mark as read/ })).toBeVisible()
  await mainWindow.keyboard.press('Escape')
  await other.click()
  await expect(other).toHaveAttribute('aria-selected', 'true')
  await expect(target).toHaveAttribute('data-unread', 'true')
  await reloadChat()
  await expect(target).toHaveAttribute('data-unread', 'true')
  const screenshot = testInfo.outputPath('after-reload.png')
  await mainWindow.screenshot({ path: screenshot })
  await testInfo.attach('Unread after reload', { path: screenshot, contentType: 'image/png' })
  await target.click()
  await expect(target).toHaveAttribute('aria-selected', 'true')
  await expect(target).not.toHaveAttribute('data-unread', 'true')
})
