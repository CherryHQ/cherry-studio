import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { focusOwnedMainWindow } from '../../../../scripts/e2e/regression/debugBridge'
import { QUICK_ASSISTANT_CLIPBOARD } from '../../../../scripts/e2e/regression/modelFixtures'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { sendSystemHotkey } from '../../../../scripts/e2e/regression/systemAutomation'
import { ensureCustomChatProvider } from '../helpers/models'
import { dismissOnboarding } from '../helpers/navigation'
import { closeSettings, openSettingsSection } from '../helpers/settings'
import { inspectStartup } from '../helpers/startupInspection'
import type { RegressionApp } from '../RegressionApp'

const QUICK_ASSISTANT_ROUTE = '/windows/quickAssistant/index.html'
const ESC_CLOSE = 'ESC to close'
const ESC_RETURN = 'ESC to return'
const COPY_LAST_MESSAGE = 'Press C to copy'

export async function configureQuickAssistant(
  page: Parameters<typeof dismissOnboarding>[0],
  providerId: string,
  model: string,
  { readClipboardAtStartup = false } = {}
): Promise<void> {
  await page.evaluate(() => window.api.preference.set('feature.quick_assistant.enabled', false))
  await page.evaluate(
    ({ providerId, model, readClipboardAtStartup }) =>
      window.api.preference.setMultiple({
        'feature.quick_assistant.enabled': true,
        'feature.quick_assistant.read_clipboard_at_startup': readClipboardAtStartup,
        'feature.quick_assistant.model_id': `${providerId}::${model}`,
        'shortcut.quick_assistant.toggle': {
          binding: ['CommandOrControl', 'Alt', 'Shift', 'E'],
          enabled: true
        }
      }),
    { model, providerId, readClipboardAtStartup }
  )
  await openSettingsSection(page, 'Quick Assistant')
  const enabled = page.getByRole('switch').first()
  await expect(enabled).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByRole('switch', { name: 'Read clipboard at startup', exact: true })).toHaveAttribute(
    'aria-checked',
    String(readClipboardAtStartup)
  )
  const usageMethod = page.getByRole('group', { name: 'Usage Method', exact: true })
  await expect(usageMethod).toBeVisible()
  const defaultModel = usageMethod.getByRole('radio', { name: 'Default Model', exact: true })
  if ((await defaultModel.getAttribute('aria-checked')) !== 'true') await defaultModel.click()

  await page.getByRole('button', { name: 'Keyboard Shortcuts', exact: true }).click()
  await page.getByPlaceholder('Search shortcuts').fill('Quick Assistant')
  const shortcut = page.getByRole('switch').first()
  if ((await shortcut.getAttribute('aria-checked')) !== 'true') await shortcut.click()
  await page.keyboard.press('Escape')
}

const readClipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText())

/**
 * MP-126: every built-in Quick Assistant action runs on the clipboard paragraph, the result is
 * copyable with C, the window can be pinned, and ESC follows the footer hint on each route.
 */
export async function quickAssistantActions(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const { platform } = app.record
  const { paragraph, answer, summary, explanation, translation } = QUICK_ASSISTANT_CLIPBOARD
  const hotkey = platform === 'macos' ? ['Meta', 'Alt', 'Shift', 'e'] : ['Control', 'Alt', 'Shift', 'e']
  const attachScreenshot = async (name: string, target: Page) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(target, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  // DOM visibility does not follow the OS window, so hidden/minimized state comes from main.
  const quickWindowHidden = async () => {
    const panel = (await inspectStartup(app)).windows.find(({ route }) => route === QUICK_ASSISTANT_ROUTE)
    if (!panel) throw new Error('Quick Assistant window is unavailable')
    return platform === 'macos' ? !panel.visible : panel.minimized
  }
  const preferences = await page.evaluate(async () => ({
    translateModel: await window.api.preference.get('feature.translate.model_id'),
    targetLanguage: await window.api.preference.get('feature.translate.mini_window.target_lang'),
    readClipboardAtStartup: await window.api.preference.get('feature.quick_assistant.read_clipboard_at_startup')
  }))
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat and translation replies; real Electron UI, global hotkey, clipboard and IPC. Does not validate external model quality.'
  })

  try {
    const providerId = await ensureCustomChatProvider(app, page)
    const model = app.config.customProvider.chatModel
    await configureQuickAssistant(page, providerId, model, { readClipboardAtStartup: true })
    await page.evaluate(
      (modelId) =>
        window.api.preference.setMultiple({
          'feature.translate.model_id': modelId,
          'feature.translate.mini_window.target_lang': 'zh-cn'
        }),
      `${providerId}::${model}`
    )
    await closeSettings(page)

    // 1. Copy an English paragraph.
    await page.evaluate((text) => navigator.clipboard.writeText(text), paragraph)
    expect(await readClipboard(page)).toBe(paragraph)

    // 2. The hotkey opens the window on the clipboard text without pulling focus from it afterwards.
    sendSystemHotkey(platform, hotkey)
    const quick = await app.window('/windows/quickassistant/')
    const view = quick.locator('[data-ui="quick-assistant.view"]')
    const footerButton = (name: string) => view.getByRole('button', { name, exact: true })
    const input = quick.getByRole('textbox').first()
    await expect(input).toBeVisible()
    const preview = quick.getByText(paragraph, { exact: true })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const shown = await preview.waitFor({ state: 'visible', timeout: 10_000 }).then(
        () => true,
        () => false
      )
      if (shown) break
      // The window only reads the clipboard while focused; toggle it closed and open again.
      sendSystemHotkey(platform, hotkey)
      await expect.poll(quickWindowHidden).toBe(true)
      sendSystemHotkey(platform, hotkey)
    }
    await expect(preview).toBeVisible()
    await expect(input).toHaveAttribute('placeholder', 'What do you want to do with this text?')
    await expect.poll(() => quick.evaluate(() => document.hasFocus())).toBe(true)
    expect(await page.evaluate(() => document.hasFocus())).toBe(false)
    await expect(footerButton(ESC_CLOSE)).toBeVisible()
    await attachScreenshot('quick-assistant-clipboard', quick)

    // 3. Each feature acts on the clipboard text; 4. C copies the last result.
    const runChatFeature = async (feature: string, reply: string) => {
      const marker = view.locator('.message-assistant').getByText(reply, { exact: true }).last()
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await view.getByRole('button', { name: feature, exact: true }).click()
        if (
          await marker.waitFor({ state: 'visible', timeout: 2 * 60_000 }).then(
            () => true,
            () => false
          )
        )
          break
        // Returning home leases a fresh temporary topic; a click before it is ready sends nothing.
        if (
          await footerButton(ESC_RETURN)
            .isVisible()
            .catch(() => false)
        )
          await footerButton(ESC_RETURN).click()
        await expect(footerButton(ESC_CLOSE)).toBeVisible()
      }
      await expect(marker).toBeVisible()
      await expect(footerButton(ESC_RETURN)).toBeVisible()
      await expect(footerButton(COPY_LAST_MESSAGE)).toBeVisible()
    }
    const copyLastMessage = async (expected: string) => {
      // react-hotkeys-hook ignores keys typed into form controls, so leave the chat input first.
      await expect
        .poll(async () => {
          await quick.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
          await quick.keyboard.press('c')
          return readClipboard(quick)
        })
        .toBe(expected)
      await expect(quick.getByText('Copied!', { exact: true }).first()).toBeVisible()
    }
    const returnHome = async () => {
      await quick.keyboard.press('Escape')
      await expect(footerButton(ESC_CLOSE)).toBeVisible()
      await expect(preview).toBeVisible()
    }

    await runChatFeature('Content summary', summary)
    await copyLastMessage(summary)
    await attachScreenshot('quick-assistant-summary', quick)
    await returnHome()

    await view.getByRole('button', { name: 'Text translation', exact: true }).click()
    await expect(view.locator('[data-stream-text]')).toHaveText(translation)
    await expect(footerButton(COPY_LAST_MESSAGE)).toBeVisible()
    await copyLastMessage(translation)
    await returnHome()

    await runChatFeature('Answer this question', answer)
    await expect(view.locator('.message-user').filter({ hasText: paragraph })).toHaveCount(1)
    await copyLastMessage(answer)
    await returnHome()

    await runChatFeature('Explanation', explanation)
    await copyLastMessage(explanation)
    await returnHome()

    // Pinning keeps the window on screen while the main window takes focus.
    const pin = view.getByRole('button', { name: 'Keep Window on Top', exact: true })
    await pin.click()
    await expect(pin).toHaveAttribute('aria-pressed', 'true')
    await focusOwnedMainWindow(app.record)
    await expect.poll(() => quick.evaluate(() => document.hasFocus())).toBe(false)
    await page.waitForTimeout(1_000)
    expect(await quickWindowHidden()).toBe(false)
    sendSystemHotkey(platform, hotkey)
    await expect.poll(quickWindowHidden).toBe(true)
    sendSystemHotkey(platform, hotkey)
    await expect.poll(() => quick.evaluate(() => document.hasFocus())).toBe(true)
    await expect(pin).toHaveAttribute('aria-pressed', 'true')
    await pin.click()
    await expect(pin).toHaveAttribute('aria-pressed', 'false')

    // ESC closes from the home route, as the footer says.
    await expect(footerButton(ESC_CLOSE)).toBeVisible()
    await quick.keyboard.press('Escape')
    await expect.poll(quickWindowHidden).toBe(true)
  } finally {
    await page.evaluate(
      (values) =>
        window.api.preference.setMultiple({
          'feature.translate.model_id': values.translateModel,
          'feature.translate.mini_window.target_lang': values.targetLanguage,
          'feature.quick_assistant.read_clipboard_at_startup': values.readClipboardAtStartup
        }),
      preferences
    )
  }
}
