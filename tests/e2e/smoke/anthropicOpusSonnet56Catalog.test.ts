import { type Locator, type Page, type TestInfo } from '@playwright/test'

import en from '../../../src/renderer/i18n/locales/en-us.json'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { closeOpenSettingsDrawer, openSettingsSection } from '../regression/helpers/settings'
import { expect, test } from './fixtures/electron.fixture'

const PROVIDER_ID = 'anthropic'
const OPUS_ID = 'claude-opus-5-6'
const SONNET_ID = 'claude-sonnet-5-6'
// Catalog preset shipped by PR #29636: 1M context, 128K output, five always-on effort tiers defaulting to medium.
const CONTEXT_WINDOW = '1000000'
const MAX_OUTPUT_TOKENS = '128000'
const EFFORT_TIERS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
type EffortTier = (typeof EFFORT_TIERS)[number]

const chatView = (page: Page) => page.locator('[data-ui~="chat.view"]:visible').first()
const composer = (page: Page) => chatView(page).locator('[data-ui~="chat.composer"]:visible').first()
const effortLabel = (tier: EffortTier) => en[`assistants.settings.reasoning_effort.${tier}`]
const effortRadio = (effort: Locator, tier: EffortTier) =>
  effort.getByRole('radio', { name: effortLabel(tier), exact: true })
const checkedRadioLabels = (group: Locator) =>
  group.locator('[role="radio"]').evaluateAll((radios) =>
    radios.map((radio) => ({
      label: radio.getAttribute('aria-label'),
      checked: radio.getAttribute('aria-checked') === 'true'
    }))
  )

async function screenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name}.png`)
  await page.screenshot({ path })
  await testInfo.attach(name, { path, contentType: 'image/png' })
}

async function addModelManually(page: Page, detail: Locator, modelId: string) {
  await detail.getByRole('button', { name: en['settings.provider.api_setup.add_model_manually'], exact: true }).click()
  const dialog = page.getByTestId('provider-settings-model-add-dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('textbox', { name: en['settings.models.add.model_id.label'], exact: true }).fill(modelId)
  await dialog.getByRole('button', { name: en['settings.models.add.add_model'], exact: true }).click()
  await expect(dialog).toBeHidden()
}

test('manually added Claude Opus 5.6 resolves catalog limits and five reasoning efforts', async ({
  mainWindow: page
}, testInfo) => {
  test.setTimeout(150_000)

  await page.evaluate(async (policyVersion) => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.onboarding.provider_setup.status': 'skipped',
      'app.privacy.policy_version': policyVersion
    })
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()
  await expect(page.locator('[data-ui~="app.shell"]').first()).toBeVisible({ timeout: 60_000 })

  await openSettingsSection(page, en['settings.provider.title'])
  const settings = page.locator('[data-ui~="settings.view"]').filter({ visible: true })
  const provider = settings.getByTestId(`provider-list-item-${PROVIDER_ID}`)
  await expect(provider).toBeVisible()
  await provider.click()
  const detail = settings.getByTestId('provider-detail-shell')
  const enabled = detail.getByRole('switch').last()
  if ((await enabled.getAttribute('aria-checked')) !== 'true') await enabled.click()
  await expect(enabled).toBeChecked()

  await addModelManually(page, detail, OPUS_ID)
  await addModelManually(page, detail, SONNET_ID)
  const modelList = settings.getByTestId('provider-model-list')
  const opusName = modelList.getByText(OPUS_ID, { exact: true })
  await expect(opusName).toBeVisible()
  await expect(modelList.getByText(SONNET_ID, { exact: true })).toBeVisible()

  // The catalog is the baseline for a manually added id, so the edit drawer must show its limits and default effort.
  const opusRow = opusName.locator(`xpath=ancestor::*[.//button[@aria-label="${en['common.settings']}"]][1]`)
  await opusRow.getByRole('button', { name: en['common.settings'], exact: true }).click()
  const editDrawer = page.getByTestId('provider-settings-model-edit-drawer-content')
  await expect(editDrawer).toBeVisible()
  const contextWindow = editDrawer.getByRole('spinbutton', {
    name: en['settings.models.add.context_window.label'],
    exact: true
  })
  const maxOutputTokens = editDrawer.getByRole('spinbutton', {
    name: en['settings.models.add.max_output_tokens.label'],
    exact: true
  })
  const defaultEffort = editDrawer.getByRole('combobox', {
    name: en['settings.models.edit.default_reasoning_effort'],
    exact: true
  })
  await expect(contextWindow).toHaveValue(CONTEXT_WINDOW)
  await expect(maxOutputTokens).toHaveValue(MAX_OUTPUT_TOKENS)
  await expect(defaultEffort).toHaveText(en['assistants.settings.reasoning_effort.medium'])
  const catalogLimits = {
    contextWindow: await contextWindow.inputValue(),
    maxOutputTokens: await maxOutputTokens.inputValue(),
    defaultEffort: await defaultEffort.innerText()
  }
  await maxOutputTokens.scrollIntoViewIfNeeded()
  await screenshot(page, testInfo, 'opus-5-6-edit-model-catalog-limits')
  await closeOpenSettingsDrawer(page)

  await selectSidebarApp(page, 'Chat')
  const input = composer(page)
  await expect(input).toBeVisible()
  await chatView(page).getByRole('button', { name: en['models.selection.selected_models'], exact: true }).click()
  const selector = page.getByTestId('model-selector-content').filter({ visible: true })
  await selector.getByTestId('model-selector-search').fill(OPUS_ID)
  await selector.getByTestId(`model-selector-item-${PROVIDER_ID}::${OPUS_ID}`).click()
  await expect(selector).toBeHidden()

  const speed = input.getByRole('button', { name: en['agent.speed.title'], exact: true })
  await expect(speed).toBeVisible()
  await speed.click()
  const effort = page.getByRole('radiogroup', { name: en['assistants.settings.reasoning_effort.label'], exact: true })
  await expect(effort).toBeVisible()
  for (const tier of EFFORT_TIERS) await expect(effortRadio(effort, tier)).toBeVisible()
  // 5.6 rejects disabled thinking, so the group must not offer an Off tier.
  await expect(
    effort.getByRole('radio', { name: en['assistants.settings.reasoning_effort.off'], exact: true })
  ).toHaveCount(0)
  const effortsOnOpen = await checkedRadioLabels(effort)

  let previous: EffortTier | undefined
  for (const tier of EFFORT_TIERS) {
    await effortRadio(effort, tier).locator('xpath=ancestor::label[1]').click()
    await expect(effortRadio(effort, tier)).toHaveAttribute('aria-checked', 'true')
    if (previous) await expect(effortRadio(effort, previous)).toHaveAttribute('aria-checked', 'false')
    previous = tier
  }
  const effortsAfterSelecting = await checkedRadioLabels(effort)
  await screenshot(page, testInfo, 'opus-5-6-response-settings-efforts')
  await page.keyboard.press('Escape')
  await expect(effort).toBeHidden()
  await expect(speed).toContainText(effortLabel('max'))

  await testInfo.attach('opus-5-6-catalog-evidence', {
    body: JSON.stringify(
      { modelId: `${PROVIDER_ID}::${OPUS_ID}`, catalogLimits, effortsOnOpen, effortsAfterSelecting },
      null,
      2
    ),
    contentType: 'application/json'
  })
})
