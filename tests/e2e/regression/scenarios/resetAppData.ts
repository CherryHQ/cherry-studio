import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { OutputFor } from '@shared/ipc/types'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { waitForExit } from '../../../../scripts/e2e/regression/process'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { dismissNativeMessageBox } from '../../../../scripts/e2e/regression/systemAutomation'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { sendChatMarker } from '../helpers/chat'
import { selectSidebarApp } from '../helpers/navigation'
import { openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'
import { prepareScenario } from '../setup'

const RESET_CONFIRM_TEXT =
  'This will erase chats, assistants, knowledge bases, files, and settings, then restart the app. This action cannot be undone. Continue?'

export async function resetAppData(app: RegressionApp, testInfo: TestInfo): Promise<void> {
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat replies on an isolated clean profile; real Electron UI, IPC, native confirmation, and preboot data reset.'
  })
  const providerId = `mp121-${Date.now()}`
  const assistantName = app.resourceName('Reset target')
  let page: Page | undefined
  const attachScreenshot = async (target: Page, name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(target, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  try {
    // Run on the isolated clean profile so resetting never destroys the shared authenticated profile.
    page = await app.useProfile('clean')
    await prepareScenario(page)

    const appInfo = await page.evaluate(async () => {
      const result = (await window.api.ipcApi.request('app.get_info')) as IpcResult<OutputFor<'app.get_info'>>
      if (!result.ok) throw new Error(result.error.message)
      return result.data
    })

    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'topic.naming.enabled': false,
        'app.logs.retention_days': 14
      })
    )

    const providerStatuses = await page.evaluate(
      async ({ providerId, baseUrl, modelId }) => {
        const created = await window.api.dataApi.request({
          id: 'mp121-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP-121 mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp121-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const models = await window.api.dataApi.request({
          id: 'mp121-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        return [created.status, enabled.status, models.status]
      },
      { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
    )
    expect(providerStatuses).toEqual([201, 200, 201])

    const assistantResponse = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp121-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name, modelId }
        }),
      { name: assistantName, modelId: createUniqueModelId(providerId, server.modelId) }
    )
    expect(assistantResponse.status).toBe(201)
    const assistantId = AssistantSchema.parse(assistantResponse.data).id

    await page.reload()
    await selectSidebarApp(page, 'Chat')
    const group = page.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    await group.hover()
    await group.getByRole('button', { name: 'New Chat', exact: true }).press('Enter')
    await Promise.all([
      sendChatMarker(page, 'MP121 seed conversation before reset.', 'MP121 seed reply recorded.'),
      server.nextRequest().then((request) => request.complete('MP121 seed reply recorded.'))
    ])

    await openSettingsSection(page, 'Data')
    const resetRow = page.locator('#setting-data-data-reset')
    await expect(resetRow).toBeVisible()
    const resetButton = resetRow.getByRole('button', { name: 'Reset', exact: true })

    // Verify the confirmation dialog lists the erase scope and irreversibility, and Cancel keeps data intact.
    await resetButton.click()
    const confirmDialog = page.getByRole('dialog', { name: 'Reset App Data', exact: true })
    await expect(confirmDialog).toBeVisible()
    await expect(confirmDialog).toContainText(RESET_CONFIRM_TEXT)
    await attachScreenshot(page, 'MP-121 reset confirmation dialog')
    await confirmDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(confirmDialog).toBeHidden()
    expect(await page.evaluate(() => window.api.preference.get('app.logs.retention_days'))).toBe(14)

    // Confirm in the renderer dialog, then confirm the main-process native warning box.
    await resetButton.click()
    await expect(confirmDialog).toBeVisible()
    const { electronPid, mode, platform } = app.record
    // Keep the rejection handled from the start: later awaits can outlast the timeout (seen on Windows).
    const closed = page.waitForEvent('close', { timeout: 60_000 })
    void closed.catch(() => undefined)
    const nativeResetConfirmed = dismissNativeMessageBox(platform, app.paths, 'Reset App Data', 'Reset and Restart')

    await confirmDialog.getByRole('button', { name: 'Confirm', exact: true }).click()
    await nativeResetConfirmed

    if (mode === 'branch') {
      // Unpackaged builds show a manual restart dialog before exiting instead of auto-relaunching.
      await dismissNativeMessageBox(platform, app.paths, 'Manual Restart Required')
      await closed.catch(() => undefined)
      expect(await waitForExit(electronPid, 30_000), 'Data reset must close the original Electron process').toBe(true)
      // First restart runs preboot runDataReset(), deletes the marker, and calls application.relaunch(),
      // which exits with code 0 before app.whenReady() / CDP in unpackaged builds.
      const resetPass = await app.restart('clean').then(
        () => undefined,
        (error: unknown) => error
      )
      expect(resetPass, 'Preboot data reset pass must exit before opening the main window').toBeInstanceOf(Error)
      expect((resetPass as Error).message).toContain('exited with code 0 before CDP became ready')
      page = await app.restart('clean')
    } else {
      await closed.catch(() => undefined)
      page = await app.adoptRelaunch()
    }

    await expect(page.locator('#root')).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('[data-ui~="app.onboarding-page"]')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText(/white screen|renderer process gone|uncaught exception/i)).toHaveCount(0)
    await attachScreenshot(page, 'MP-121 onboarding visible after reset')

    // Preboot reset must remove its pending marker and wipe seeded preferences and database records.
    expect(existsSync(join(appInfo.appDataPath, 'data-reset.pending.json'))).toBe(false)
    expect(await page.evaluate(() => window.api.preference.get('app.logs.retention_days'))).not.toBe(14)
    expect(await page.evaluate(() => window.api.preference.get('app.onboarding.provider_setup.status'))).not.toBe(
      'skipped'
    )

    const remainingAssistants = await page.evaluate(async () => {
      const response = await window.api.dataApi.request({
        id: 'mp121-assistants-after',
        method: 'GET',
        path: '/assistants',
        params: { limit: 200 }
      })
      if (response.status !== 200) throw new Error(`Unexpected assistants status: ${response.status}`)
      return (response.data as { items: { id: string }[] }).items.map((item) => item.id)
    })
    expect(remainingAssistants).not.toContain(assistantId)
  } finally {
    await server.close()
    await app.useProfile('authenticated').catch(() => undefined)
  }
}
