import { join } from 'node:path'

import { caseDefinition } from '../../../../scripts/e2e/regression/cases'
import {
  closeExternalText,
  openExternalText,
  sendSystemHotkey
} from '../../../../scripts/e2e/regression/systemAutomation'
import { expect, test } from '../fixture'
import { ensureCustomChatProvider } from '../helpers/models'
import { dismissOnboarding } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import { configureQuickAssistant, quickAssistantActions } from '../scenarios/quickAssistantActions'

test.afterEach(({ app }) => closeExternalText(app.record.platform))

async function invokeQuickAssistant(
  app: Parameters<typeof ensureCustomChatProvider>[0],
  markerPrompt: string
): Promise<void> {
  const { platform } = app.record
  openExternalText(platform, app.paths, join(app.paths.fixtures, 'selection.txt'))
  sendSystemHotkey(platform, platform === 'macos' ? ['Meta', 'Alt', 'Shift', 'e'] : ['Control', 'Alt', 'Shift', 'e'])
  const quick = await app.window('/windows/quickassistant/')
  const input = quick.getByRole('textbox').first()
  await expect(input).toBeVisible()
  const marker = quick.getByText('QUICK_ASSISTANT_PASS', { exact: true }).last()
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await input.fill(markerPrompt)
    await input.press('Enter')
    const visible = await marker
      .waitFor({ state: 'visible', timeout: 2 * 60_000 })
      .then(() => true)
      .catch(() => false)
    if (visible) break
    const pause = quick.getByRole('button', { name: 'ESC to pause', exact: true })
    if (await pause.isVisible().catch(() => false)) await pause.click()
  }
  await expect(marker).toBeVisible()
  await quick.getByRole('button', { name: 'ESC to return', exact: true }).click()
  await expect(quick.getByText('Answer this question', { exact: true })).toBeVisible()
}

test(...caseDefinition('C-02'), async ({ app, mainWindow: page }) => {
  const readClipboard = await page.evaluate(() =>
    window.api.preference.get('feature.quick_assistant.read_clipboard_at_startup')
  )
  try {
    const providerId = await ensureCustomChatProvider(app, page)
    await configureQuickAssistant(page, providerId, app.config.customProvider.chatModel)
    await closeSettings(page)

    const prompt = 'Reply with exactly QUICK_ASSISTANT_PASS and nothing else.'
    await invokeQuickAssistant(app, prompt)
    page = await app.restart('authenticated')
    await dismissOnboarding(page)
    await configureQuickAssistant(page, providerId, app.config.customProvider.chatModel)
    await closeSettings(page)
    await invokeQuickAssistant(app, prompt)
  } finally {
    await page.evaluate(
      (value) => window.api.preference.set('feature.quick_assistant.read_clipboard_at_startup', value),
      readClipboard
    )
  }
})

test(...caseDefinition('MP-126'), async ({ app, mainWindow: page }) => {
  await quickAssistantActions(app, page, test.info())
})
