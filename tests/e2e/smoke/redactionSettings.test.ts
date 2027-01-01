import { type Page, type TestInfo } from '@playwright/test'

import en from '../../../src/renderer/i18n/locales/en-us.json'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'
import { openSettings } from './utils/navigation'
import { uiLocator } from './utils/uiLocator'

const copy = {
  builtinTools: en['settings.menuGroups.builtinTools'],
  title: en['settings.redaction.title'],
  paused: en['settings.redaction.status.paused'],
  active: en['settings.redaction.status.active'],
  masterToggle: en['settings.redaction.master_toggle'],
  inactiveDescription: en['settings.redaction.overview.inactive_desc'],
  activeDescription: en['settings.redaction.description'],
  overview: en['settings.redaction.tabs.overview'],
  inactiveTitle: en['settings.redaction.overview.inactive_title'],
  sparkline: en['settings.redaction.hero.sparkline_label'],
  timeRange: en['settings.redaction.hero.range_label'],
  auditViewMode: en['settings.redaction.audit.view_mode'],
  byRequest: en['settings.redaction.audit.mode_requests'],
  byValue: en['settings.redaction.audit.mode_values'],
  live: en['settings.redaction.audit.mode_live'],
  emptyRequests: en['settings.redaction.audit.empty_requests'],
  emptyValues: en['settings.redaction.audit.empty_values'],
  liveWaiting: en['settings.redaction.audit.live_waiting'],
  config: en['settings.redaction.tabs.config'],
  back: en['common.back'],
  secrets: en['settings.redaction.layers.secrets.title'],
  rules: en['settings.redaction.layers.rules.title'],
  localModel: en['settings.redaction.layers.local_model.title'],
  addRule: en['settings.redaction.custom_rules.add'],
  addEntry: en['settings.redaction.whitelist.add'],
  skipLocalModels: en['settings.redaction.exemptions.local_models.title'],
  exemptProviders: en['settings.redaction.exemptions.providers.title'],
  exemptModels: en['settings.redaction.exemptions.models.title'],
  failureMode: en['settings.redaction.reliability.failure_mode.title'],
  failOpen: en['settings.redaction.reliability.failure_mode.fail_open'],
  failClosed: en['settings.redaction.reliability.failure_mode.fail_closed'],
  retention: en['settings.redaction.reliability.retention.title'],
  days7: en['settings.redaction.reliability.retention.days_7'],
  days30: en['settings.redaction.reliability.retention.days_30'],
  clearLogs: en['settings.redaction.reliability.clear_logs.action']
}

// Group ids are the settings-search anchors (redaction.search.ts); each group must own its heading.
const configGroups = [
  { id: 'setting-redaction-layers', title: en['settings.redaction.layers.title'] },
  { id: 'setting-redaction-custom-rules', title: en['settings.redaction.custom_rules.title'] },
  { id: 'setting-redaction-whitelist', title: en['settings.redaction.whitelist.title'] },
  { id: 'setting-redaction-exemptions', title: en['settings.redaction.exemptions.title'] },
  { id: 'setting-redaction-reliability', title: en['settings.redaction.reliability.title'] }
]

async function screenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name}.png`)
  await page.screenshot({ path })
  await testInfo.attach(name, { path, contentType: 'image/png' })
}

test.setTimeout(300_000)

test('Redaction entry toggles the master switch, opens Rules & Config and switches audit views', async ({
  mainWindow: page
}, testInfo) => {
  // Skip first-run onboarding only; redaction keeps its shipped defaults in this isolated profile.
  await page.evaluate(async (policyVersion) => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.onboarding.provider_setup.status': 'skipped',
      'app.privacy.policy_version': policyVersion
    })
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()
  await expect(page.locator('[data-ui~="app.shell"]').first(), 'App shell must load after onboarding skip').toBeVisible(
    {
      timeout: 60_000
    }
  )
  await page.setViewportSize({ width: 1280, height: 900 })

  const content = uiLocator(page, 'settings.content')
  const heading = (name: string, exact = true) => content.getByRole('heading', { name, exact })
  const status = (text: string) => content.getByText(text, { exact: true })
  const master = content.getByRole('switch', { name: copy.masterToggle, exact: true })
  const configButton = content.getByRole('button', { name: copy.config, exact: true })
  const backButton = content.getByRole('button', { name: copy.back, exact: true })
  const overview = content.getByRole('region', { name: copy.overview, exact: true })
  const viewMode = content.getByRole('radiogroup', { name: copy.auditViewMode, exact: true })
  const auditStatus = content.getByRole('status')
  const redactionEnabled = () =>
    page.evaluate(async () => (await window.api.preference.get('feature.redaction.settings')).enabled)
  const redactionRetentionDays = () =>
    page.evaluate(async () => (await window.api.preference.get('feature.redaction.settings')).retentionDays)

  const openRedactionFromMenu = async () => {
    // After a reload the shell can restore the settings tab directly; wait for either entry point before choosing a path.
    await expect(
      page.locator('[data-ui~="app.sidebar"]:visible').or(page.locator('[data-ui~="settings.view"]:visible')).first(),
      'The main shell sidebar or the restored settings page must be visible'
    ).toBeVisible({ timeout: 60_000 })
    await openSettings(page)
    const navigation = page.locator('[data-ui~="settings.navigation"]')
    await expect(navigation, 'Settings navigation must be visible to reach Built-in Tools').toBeVisible({
      timeout: 60_000
    })
    await navigation.getByRole('button', { name: copy.builtinTools, exact: true }).click()
    const tools = page.getByRole('navigation', { name: copy.builtinTools, exact: true })
    await tools.getByRole('button', { name: copy.title, exact: true }).click()
    await expect(heading(copy.title), 'Redaction entry must open its settings page').toBeVisible({ timeout: 60_000 })
  }
  const radio = (name: string) => viewMode.getByRole('radio', { name, exact: true })

  await openRedactionFromMenu()

  await test.step('a fresh profile starts paused', async () => {
    await expect(master).toHaveAttribute('aria-checked', 'false')
    await expect(status(copy.paused)).toBeVisible()
    await expect(status(copy.active)).toHaveCount(0)
    await expect(content.getByText(copy.inactiveDescription, { exact: true })).toBeVisible()
    await expect(configButton).toBeVisible()
    expect(await redactionEnabled(), 'Shipped default must keep redaction disabled').toBe(false)
  })

  await test.step('audit views render their paused empty states', async () => {
    await expect(overview).toBeVisible()
    await expect(overview.getByText(copy.inactiveTitle, { exact: true })).toBeVisible()
    await expect(overview.getByRole('alert')).toHaveCount(0)
    const range = overview.getByRole('radiogroup', { name: copy.timeRange, exact: true })
    const rangeRadio = (name: string) => range.getByRole('radio', { name, exact: true })
    await expect(rangeRadio(copy.days7)).toBeVisible()
    await expect(rangeRadio(copy.days30)).toBeVisible()
    await rangeRadio(copy.days7).click()
    await expect(rangeRadio(copy.days7)).toBeChecked()
    await expect(rangeRadio(copy.days30)).not.toBeChecked()
    await rangeRadio(copy.days30).click()
    await expect(rangeRadio(copy.days30)).toBeChecked()
    await expect(rangeRadio(copy.days7)).not.toBeChecked()

    await radio(copy.byRequest).click()
    await expect(radio(copy.byRequest)).toBeChecked()
    await expect(auditStatus).toHaveText(copy.emptyRequests)
    await radio(copy.byValue).click()
    await expect(radio(copy.byValue)).toBeChecked()
    await expect(radio(copy.byRequest)).not.toBeChecked()
    await expect(auditStatus).toHaveText(copy.emptyValues)
    await radio(copy.live).click()
    await expect(radio(copy.live)).toBeChecked()
    await expect(radio(copy.byValue)).not.toBeChecked()
    await expect(auditStatus).toHaveText(copy.inactiveTitle)
    await screenshot(page, testInfo, 'redaction-paused-live-view')
  })

  await test.step('the master switch activates redaction and persists it', async () => {
    await master.click()
    await expect(master).toHaveAttribute('aria-checked', 'true')
    await expect(status(copy.active)).toBeVisible()
    await expect(status(copy.paused)).toHaveCount(0)
    await expect(content.getByText(copy.activeDescription, { exact: true })).toBeVisible()
    await expect(overview.getByText(copy.inactiveTitle, { exact: true })).toHaveCount(0)
    await expect(auditStatus).toHaveText(copy.liveWaiting)
    await expect.poll(redactionEnabled, 'The enabled flag must reach the preference store').toBe(true)
    await radio(copy.byRequest).click()
    await expect(auditStatus).toHaveText(copy.emptyRequests)
    await screenshot(page, testInfo, 'redaction-active-overview')
  })

  await test.step('Rules & Config opens every settings group and returns to the overview', async () => {
    await configButton.click()
    await expect(heading(copy.config, false)).toBeVisible()
    await expect(backButton).toBeVisible()
    await expect(configButton).toHaveCount(0)
    await expect(overview).toHaveCount(0)
    for (const group of configGroups) {
      await expect(
        content.locator(`#${group.id}`).getByRole('heading', { name: group.title, exact: true })
      ).toBeVisible()
    }

    const secrets = content.getByRole('switch', { name: copy.secrets, exact: true })
    const rules = content.getByRole('switch', { name: copy.rules, exact: true })
    await expect(secrets).toBeEnabled()
    await expect(secrets).toBeChecked()
    await expect(rules).toBeEnabled()
    await expect(rules).toBeChecked()
    await expect(content.getByRole('switch', { name: copy.localModel, exact: true })).toBeDisabled()
    await expect(content.getByRole('button', { name: copy.addRule, exact: true })).toBeVisible()
    await expect(content.getByRole('button', { name: copy.addEntry, exact: true })).toBeVisible()
    await expect(content.getByRole('switch', { name: copy.skipLocalModels, exact: true })).toBeChecked()
    await expect(content.getByRole('combobox', { name: copy.exemptProviders, exact: true })).toBeVisible()
    await expect(content.getByRole('combobox', { name: copy.exemptModels, exact: true })).toBeVisible()
    await expect(content.getByText(copy.failureMode, { exact: true })).toBeVisible()
    await expect(content.getByRole('radio', { name: copy.failOpen, exact: true })).toBeChecked()
    await expect(content.getByRole('radio', { name: copy.failClosed, exact: true })).toBeVisible()
    await expect(content.getByText(copy.retention, { exact: true })).toBeVisible()
    const savedRetention = await redactionRetentionDays()
    const retentionRadio = (name: string) => content.getByRole('radio', { name, exact: true })
    const savedRetentionName = savedRetention === 7 ? copy.days7 : copy.days30
    const otherRetention = savedRetention === 7 ? { name: copy.days30, value: 30 } : { name: copy.days7, value: 7 }
    await expect(retentionRadio(savedRetentionName)).toBeChecked()
    await expect(retentionRadio(otherRetention.name)).toBeVisible()
    await retentionRadio(otherRetention.name).click()
    await expect(retentionRadio(otherRetention.name)).toBeChecked()
    await expect
      .poll(redactionRetentionDays, 'The retention change must reach the preference store')
      .toBe(otherRetention.value)
    await retentionRadio(savedRetentionName).click()
    await expect(retentionRadio(savedRetentionName)).toBeChecked()
    await expect
      .poll(redactionRetentionDays, 'The restored retention must reach the preference store')
      .toBe(savedRetention)
    await expect(content.getByRole('button', { name: copy.clearLogs, exact: true })).toBeVisible()
    await screenshot(page, testInfo, 'redaction-rules-config')

    await backButton.click()
    await expect(heading(copy.title)).toBeVisible()
    await expect(backButton).toHaveCount(0)
    await expect(configButton).toBeVisible()
    await expect(overview).toBeVisible()
    await expect(master).toHaveAttribute('aria-checked', 'true')
    await expect(status(copy.active)).toBeVisible()
  })

  await test.step('the enabled state survives a renderer reload', async () => {
    await page.reload()
    await expect(page.locator('[data-ui~="app.shell"]').first()).toBeVisible({ timeout: 60_000 })
    await openRedactionFromMenu()
    await expect(master).toHaveAttribute('aria-checked', 'true')
    await expect(status(copy.active)).toBeVisible()
    await expect(content.getByText(copy.activeDescription, { exact: true })).toBeVisible()
    await expect(overview.getByRole('img', { name: copy.sparkline, exact: true })).toBeVisible()
    await radio(copy.byRequest).click()
    await expect(radio(copy.byRequest)).toBeChecked()
    await expect(auditStatus).toHaveText(copy.emptyRequests)
  })

  await test.step('the master switch pauses redaction again', async () => {
    await master.click()
    await expect(master).toHaveAttribute('aria-checked', 'false')
    await expect(status(copy.paused)).toBeVisible()
    await expect(status(copy.active)).toHaveCount(0)
    await expect(content.getByText(copy.inactiveDescription, { exact: true })).toBeVisible()
    await expect(overview.getByText(copy.inactiveTitle, { exact: true })).toBeVisible()
    await expect.poll(redactionEnabled, 'Disabling must reach the preference store').toBe(false)
  })
})
