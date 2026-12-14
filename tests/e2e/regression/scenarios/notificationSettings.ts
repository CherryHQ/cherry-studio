import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { createUniqueModelId } from '@shared/data/types/model'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import {
  inspectOwnedNotificationHistory,
  prepareOwnedMacNotifications,
  prepareOwnedWindowsNotifications
} from '../../../../scripts/e2e/regression/debugBridge'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import {
  allowMacNotificationPermission,
  findMacNotification,
  findWindowsNotification,
  setMacNotificationCenterOpen,
  setWindowsNotificationCenterOpen
} from '../../../../scripts/e2e/regression/systemAutomation'
import { cleanupWindowsNotificationShortcut } from '../../../../scripts/e2e/regression/windowsNotificationShortcut'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import {
  createRegressionAgent,
  createRegressionSession,
  deleteRegressionAgentPermanently,
  openRegressionSessionInSidebar,
  readSessionMessages
} from '../helpers/chat'
import { selectSidebarApp } from '../helpers/navigation'
import { openSettingsSection } from '../helpers/settings'
import { inspectStartup } from '../helpers/startupInspection'
import type { RegressionApp } from '../RegressionApp'

// A failure after the case hides the application must not leave it hidden for the cases that follow.
function restoreAppVisibility(pid: number): void {
  for (const action of ['set visible to true', 'set frontmost to true']) {
    try {
      execFileSync(
        'osascript',
        [
          '-e',
          `tell application "System Events" to tell (first application process whose unix id is ${pid}) to ${action}`
        ],
        {
          timeout: 10_000,
          stdio: 'ignore'
        }
      )
    } catch {
      // The application may already be gone; nothing is left to restore.
    }
  }
}

export async function notificationSettings(app: RegressionApp, initialPage: Page, testInfo: TestInfo): Promise<void> {
  const findNotification = (text: string, click = false) =>
    app.record.platform === 'macos'
      ? findMacNotification(app.paths, text, click)
      : findWindowsNotification(app.paths, text, click)
  let page = initialPage
  const keys = [
    'app.notification.assistant.enabled',
    'app.notification.backup.enabled',
    'app.notification.knowledge.enabled',
    'app.notification.mini_app.enabled',
    'app.notification.update.enabled'
  ] as const
  const rows = [
    'assistant-notification',
    'backup-notification',
    'knowledge-embed-notification',
    'mini-app-notification',
    'update-notification'
  ]
  const readPreferences = () =>
    page.evaluate(async (keys) => Promise.all(keys.map((key) => window.api.preference.get(key))), keys)
  const original = await readPreferences()
  const namingEnabled = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat replies; real Electron UI, IPC and persisted data. Does not validate external model quality.'
  })
  const providerId = `regression-notification-${Date.now()}`
  const topicName = app.resourceName(`Notification ${Date.now()}`)
  const assistantName = app.resourceName('Notification assistant')
  let assistantId: string | undefined
  let nativeCenterWasOpen: boolean | undefined
  try {
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    await openSettingsSection(page, 'Notifications')
    const changed = original.map((value, index) => (index === 0 ? true : !value))
    for (const [index, row] of rows.entries()) {
      const toggle = page.locator(`#setting-notifications-${row}`).getByRole('switch')
      await toggle.setChecked(changed[index])
      await expect(toggle).toBeChecked({ checked: changed[index] })
    }
    await expect.poll(readPreferences).toEqual(changed)
    await screenshot('MP-110 notification switches enabled and changed')
    page = await app.restart()
    if (app.record.platform === 'macos' && app.record.mode === 'branch') {
      await prepareOwnedMacNotifications(app.record)
      await allowMacNotificationPermission(app.paths)
    }
    if (app.record.platform === 'windows' && app.record.mode === 'branch')
      await prepareOwnedWindowsNotifications(app.record, app.paths)
    await openSettingsSection(page, 'Notifications')
    for (const [index, row] of rows.entries()) {
      await expect(page.locator(`#setting-notifications-${row}`).getByRole('switch')).toBeChecked({
        checked: changed[index]
      })
    }
    await expect.poll(readPreferences).toEqual(changed)
    await screenshot('MP-110 notification switches persisted after restart')
    const provider = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'Notification settings mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        }),
      { providerId, baseUrl: server.baseUrl }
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
      { providerId, modelId: server.modelId }
    )
    expect(models.status).toBe(201)
    const uniqueModelId = createUniqueModelId(providerId, server.modelId)
    const agent = await createRegressionAgent(page, { name: assistantName, model: uniqueModelId })
    assistantId = agent.id
    const session = await createRegressionSession(page, {
      agentId: assistantId,
      name: topicName,
      model: uniqueModelId
    })
    const topicId = session.id

    await page.reload()
    const { view: chat, row: topicRow } = await openRegressionSessionInSidebar(page, {
      agentName: assistantName,
      sessionId: topicId,
      sessionName: topicName
    })
    await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(server.modelId)

    for (const enabled of [true, false]) {
      if (!enabled) {
        await openSettingsSection(page, 'Notifications')
        await page.locator('#setting-notifications-assistant-notification').getByRole('switch').setChecked(false)
        await expect.poll(readPreferences).toEqual([false, ...changed.slice(1)])
        await selectSidebarApp(page, 'Work')
        await topicRow.click()
      }
      const prompt = `MP-110 ${enabled ? 'enabled' : 'disabled'} ${Date.now()}`
      const answer = `${prompt} completed.`
      await chat.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first().fill(prompt)
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      const request = await server.nextRequest()
      expect(request.body.model).toBe(server.modelId)
      expect(request.body.messages).toEqual(
        expect.arrayContaining([expect.objectContaining({ role: 'user', content: prompt })])
      )
      // The mock holds the real HTTP response until the app is demonstrably in the background.
      await openSettingsSection(page, 'Notifications')
      if (app.record.platform === 'windows') {
        expect(await page.evaluate(() => window.api.ipcApi.request('window.minimize'))).toMatchObject({ ok: true })
      } else {
        execFileSync(
          'osascript',
          [
            '-e',
            `tell application "System Events" to set visible of (first application process whose unix id is ${app.record.electronPid}) to false`
          ],
          { timeout: 10_000 }
        )
      }
      await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false)
      if (app.record.platform === 'macos') {
        const previous = setMacNotificationCenterOpen(app.paths, true)
        nativeCenterWasOpen ??= previous
      } else {
        const previous = setWindowsNotificationCenterOpen(app.paths, true)
        nativeCenterWasOpen ??= previous
      }
      expect(findNotification(answer)).toBe(false)
      if (app.record.platform === 'windows') {
        setWindowsNotificationCenterOpen(app.paths, false)
        await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false)
      }
      await new Promise((resolve) => setTimeout(resolve, 1500))
      request.complete(answer)
      await expect
        .poll(async () => {
          const messages = await readSessionMessages(page, topicId)
          return messages.some(
            (message) =>
              message.role === 'assistant' && message.status === 'success' && message.searchableText.includes(answer)
          )
        })
        .toBe(true)
      if (app.record.platform === 'windows') setWindowsNotificationCenterOpen(app.paths, true)
      if (enabled) {
        try {
          await expect.poll(() => findNotification(answer), { timeout: 15_000 }).toBe(true)
        } catch (error) {
          const history = await inspectOwnedNotificationHistory(app.record, answer).catch((failure) => ({
            error: String(failure)
          }))
          await testInfo.attach('Owned native notification delivery diagnostic', {
            body: JSON.stringify(history),
            contentType: 'application/json'
          })
          throw error
        }
        expect(findNotification(answer, true)).toBe(true)
        await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
        await expect(chat).toBeVisible()
        await expect(chat.getByText(answer, { exact: true })).toBeVisible()
        await expect(topicRow).toHaveAttribute('data-selected', 'true')
        await screenshot('MP-110 system notification clicked returns to completed topic')
      } else {
        // Observe a bounded delivery window after confirmed completion, rather than checking too early.
        const deadline = Date.now() + 8000
        while (Date.now() < deadline) {
          expect(findNotification(answer), 'Disabled conversation notifications must never appear').toBe(false)
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
        if (app.record.platform === 'windows') await inspectStartup(app, 'show')
        else {
          execFileSync(
            'osascript',
            [
              '-e',
              `tell application "System Events" to set frontmost of (first application process whose unix id is ${app.record.electronPid}) to true`
            ],
            { timeout: 10_000 }
          )
        }
        await selectSidebarApp(page, 'Work')
        await topicRow.click()
        await expect(chat.getByText(answer, { exact: true })).toBeVisible()
        await openSettingsSection(page, 'Notifications')
        await expect(
          page.locator('#setting-notifications-assistant-notification').getByRole('switch')
        ).not.toBeChecked()
        await screenshot('MP-110 completed reply with notifications disabled')
      }
    }
  } finally {
    const cleanupErrors: string[] = []
    await server.close().catch((error) => cleanupErrors.push(String(error)))
    try {
      cleanupWindowsNotificationShortcut(app.paths)
    } catch (error) {
      cleanupErrors.push(String(error))
    }
    if (app.record.platform === 'macos') {
      try {
        setMacNotificationCenterOpen(app.paths, nativeCenterWasOpen ?? false)
      } catch (error) {
        cleanupErrors.push(String(error))
      }
    } else if (nativeCenterWasOpen !== undefined) {
      try {
        setWindowsNotificationCenterOpen(app.paths, nativeCenterWasOpen)
      } catch (error) {
        cleanupErrors.push(String(error))
      }
    }
    if (app.record.platform === 'windows')
      await inspectStartup(app, 'show').catch((error) => cleanupErrors.push(String(error)))
    else restoreAppVisibility(app.record.electronPid)
    await page
      .evaluate(
        async ({ keys, original, namingEnabled, providerId }) => {
          for (const [index, key] of keys.entries()) await window.api.preference.set(key, original[index])
          await window.api.preference.set('topic.naming.enabled', namingEnabled)
          await window.api.dataApi.request({
            id: 'notification-cleanup',
            method: 'DELETE',
            path: `/providers/${providerId}`
          })
        },
        { keys, original, namingEnabled, providerId }
      )
      .catch((error) => cleanupErrors.push(String(error)))
    if (assistantId) {
      await deleteRegressionAgentPermanently(page, assistantId).catch((error) => cleanupErrors.push(String(error)))
    }
    expect
      .soft(cleanupErrors, 'Notification cleanup must restore the app without masking the original failure')
      .toEqual([])
  }
}
