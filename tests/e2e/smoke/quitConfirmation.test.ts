import { once } from 'node:events'

import type { Page } from '@playwright/test'

import { ThemeMode } from '../../../src/shared/data/preference/preferenceTypes'
import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { type MockChatServer, startMockChatServer } from '../../helpers/http/mockChatServer'
import { closeElectronApp, expect, launchSmokeElectron, test as base } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

const test = base.extend({
  electronApp: async ({}, use) => {
    const env = { ...process.env, NODE_ENV: 'development' }
    Reflect.deleteProperty(env, 'ELECTRON_RENDERER_URL')
    const app = await launchSmokeElectron({ args: ['.'], env, timeout: 60_000 })
    const child = app.process()
    try {
      await use(app)
    } finally {
      if (child.exitCode === null && child.signalCode === null) await closeElectronApp(app)
    }
  }
})

async function startGeneration(page: Page, server: MockChatServer) {
  const providerId = 'quit-confirmation'
  await page.evaluate(async (version) => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.privacy.policy_version': version,
      'app.onboarding.provider_setup.status': 'skipped'
    })
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()
  await expect(uiLocator(page, 'app.content').first()).toBeVisible()
  const statuses = await page.evaluate(
    async ({ providerId, baseUrl, modelId }) => {
      const created = await window.api.dataApi.request({
        id: `${providerId}-create`,
        method: 'POST',
        path: '/providers',
        body: {
          providerId,
          name: 'Quit confirmation mock',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: { 'openai-chat-completions': { baseUrl } },
          apiKeys: [{ id: 'mock-key', key: 'mock-key', isEnabled: true }]
        }
      })
      const enabled = await window.api.dataApi.request({
        id: `${providerId}-enable`,
        method: 'PATCH',
        path: `/providers/${providerId}`,
        body: { isEnabled: true }
      })
      const models = await window.api.dataApi.request({
        id: `${providerId}-model`,
        method: 'POST',
        path: '/models',
        body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
      })
      return [created.status, enabled.status, models.status]
    },
    { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
  )
  expect(statuses).toEqual([201, 200, 201])
  await page.evaluate(
    (uniqueModelId) => {
      void window.api.ipcApi.request('ai.text.generate', { uniqueModelId, prompt: 'Keep this request open' })
    },
    createUniqueModelId(providerId, server.modelId)
  )
  return server.nextRequest()
}

test('confirms quitting an active generation inside Main', async ({ electronApp, mainWindow: page }, testInfo) => {
  const server = await startMockChatServer()
  try {
    const generation = await startGeneration(page, server)
    let closed = false
    void generation.closed.then(() => {
      closed = true
    })
    const main = await electronApp.browserWindow(page)
    const native = await electronApp.evaluateHandle(({ dialog }) => {
      const calls = { count: 0 }
      dialog.showMessageBox = async () => {
        calls.count++
        return { response: 0, checkboxChecked: false }
      }
      return calls
    })
    const quit = () => electronApp.evaluate(({ app }) => app.quit())
    const surface = () => main.evaluate((win) => ({ visible: win.isVisible(), focused: win.isFocused() }))
    const modal = page.getByRole('dialog', { name: 'Quit Cherry Studio?' })
    const cancel = modal.getByRole('button', { name: 'Keep running' })
    const interrupt = modal.getByRole('button', { name: 'Interrupt and quit' })
    await main.evaluate((win) => win.hide())
    await expect.poll(() => main.evaluate((win) => win.isVisible())).toBe(false)
    await quit()
    await expect.poll(surface).toEqual({ visible: true, focused: true })
    await expect(modal).toHaveCount(1)
    await expect(modal).toContainText('Tasks are still running.')
    await expect(cancel).toBeFocused()
    await expect(interrupt).toBeVisible()
    const revealed = await surface()
    for (const theme of [ThemeMode.light, ThemeMode.dark]) {
      await page.evaluate((value) => window.api.preference.set('ui.theme_mode', value), theme)
      await expect
        .poll(() => page.evaluate(() => document.body.classList.contains('dark')))
        .toBe(theme === ThemeMode.dark)
      await testInfo.attach('quit-' + theme, { body: await page.screenshot(), contentType: 'image/png' })
    }

    // Deliberation beyond the three-second presentation deadline must stay in the DOM.
    await page.waitForTimeout(3_200)
    for (const key of ['Escape', 'Enter']) {
      await expect(cancel).toBeFocused()
      await page.keyboard.press(key)
      await expect(modal).toHaveCount(0)
      expect(electronApp.process().exitCode).toBeNull()
      expect(closed).toBe(false)
      if (key === 'Escape') await quit()
    }

    const search = uiLocator(page, 'app.search')
    await page.getByRole('button', { name: 'Open global search' }).click()
    await expect(search).toBeVisible()
    await expect(search.getByRole('combobox')).toBeFocused()

    await quit()
    await expect(modal).toHaveCount(1)
    await expect(search).toBeVisible()
    await expect(cancel).toBeFocused()
    await expect(interrupt).toBeVisible()
    const nativeCalls = await native.evaluate((calls) => calls.count)
    expect(nativeCalls).toBe(0)
    const exited = once(electronApp.process(), 'close')
    await interrupt.click()
    const [exitCode] = await exited
    await testInfo.attach('quit-result', {
      body: JSON.stringify({ revealed, nativeCalls, exitCode, cancellations: ['Escape', 'Enter'] }),
      contentType: 'application/json'
    })
    expect(exitCode).toBe(0)
  } finally {
    await server.close()
  }
})
