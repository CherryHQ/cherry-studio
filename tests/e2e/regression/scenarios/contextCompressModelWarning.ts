import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import type { UnifiedPreferenceKeyType, UnifiedPreferenceType } from '@shared/data/preference/preferenceTypes'
import { createUniqueModelId, type Model } from '@shared/data/types/model'
import { isNonChatModel } from '@shared/utils/model'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { ensureCustomChatProvider, selectVisibleModel } from '../helpers/models'
import { closeSettings, openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const PREFERENCE_KEYS = [
  'chat.context_settings.enabled',
  'chat.context_settings.compress.enabled',
  'chat.context_settings.compress.model_id',
  'chat.context_settings.compress.threshold_percent'
] as const satisfies readonly UnifiedPreferenceKeyType[]

type ContextPreferences = { [K in (typeof PREFERENCE_KEYS)[number]]: UnifiedPreferenceType[K] }

const GROUP_TITLE = en['settings.models.context_management.title']
const MASTER_SWITCH = en['settings.models.context_management.enabled']
const COMPRESS_SWITCH = en['settings.models.context_management.compress_enabled']
const FOLLOW_LABEL = en['settings.models.context_management.compress_model_follow']
const WARNING = en['settings.models.context_management.compress_model_unavailable']
/** Saved as the compression model below although no model row with this id exists. */
const MISSING_MODEL_ID = 'mp177-deleted-compress-model'

interface WarningMountReader {
  /** Answers the mount count so far and stops observing. */
  read(): number
}
type ObserverWindow = Window & { __mp177WarningMounts?: WarningMountReader }

const readPreferences = (page: Page) =>
  page.evaluate(async (keys) => {
    const values = await Promise.all(keys.map((key) => window.api.preference.get(key)))
    return Object.fromEntries(keys.map((key, index) => [key, values[index]]))
  }, PREFERENCE_KEYS) as Promise<ContextPreferences>

const readCompressModelId = (page: Page) =>
  page.evaluate(() => window.api.preference.get('chat.context_settings.compress.model_id'))

/** DataApi read of one model row; `null` when the saved id resolves to no model. */
const readModel = (page: Page, uniqueModelId: string) =>
  page.evaluate(async (uniqueModelId) => {
    const response = await window.api.dataApi.request({
      id: `mp177-read-model-${Date.now()}`,
      method: 'GET',
      path: `/models/${uniqueModelId}`
    })
    return response.status === 200 ? (response.data as Model) : null
  }, uniqueModelId)

/**
 * Counts every mount of the warning text from now on, including one that is removed again before
 * the next frame, so a warning that only flashes while the saved model is still loading is caught.
 * The returned reader observes once and then stops; it answers `-1` once the page has navigated.
 */
async function observeWarningMounts(page: Page): Promise<() => Promise<number>> {
  await page.evaluate((text) => {
    const state = { sightings: 0 }
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue
          const statuses = node.matches('[role="status"]') ? [node] : [...node.querySelectorAll('[role="status"]')]
          if (statuses.some((status) => status.textContent?.includes(text))) state.sightings += 1
        }
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    ;(window as unknown as ObserverWindow).__mp177WarningMounts = {
      read: () => {
        observer.disconnect()
        return state.sightings
      }
    }
  }, WARNING)
  return () =>
    page.evaluate(async () => (await (window as unknown as ObserverWindow).__mp177WarningMounts?.read()) ?? -1)
}

/**
 * MP-177: Settings → General → Context Management flags a saved compression model whose id no longer
 * resolves to a model (deleted model or provider) instead of silently showing "Follow current model",
 * keeps the saved preference untouched, and stays silent for a valid or unset model.
 */
export async function contextCompressModelWarning(
  app: RegressionApp,
  mainWindow: Page,
  testInfo: TestInfo
): Promise<void> {
  let page = mainWindow
  const original = await readPreferences(page)
  await testInfo.attach('MP-177 original preferences', {
    body: JSON.stringify(original, null, 2),
    contentType: 'application/json'
  })
  testInfo.annotations.push({
    type: 'coverage',
    description:
      'No model request is sent: the compression-model lookup only needs the persisted model row of the shared custom provider.'
  })
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  // The group div is the parent of its "Context Management" title (SettingGroup renders the title directly).
  const group = () =>
    page.locator('[data-ui~="settings.content"]').getByText(GROUP_TITLE, { exact: true }).locator('xpath=..')
  const warning = () => group().getByRole('status').filter({ hasText: WARNING })
  const trigger = () => group().locator('[data-selector-shell-root="true"] > button')
  const openGeneral = async () => {
    await openSettingsSection(page, en['settings.general.common.title'])
    await expect(group()).toHaveCount(1)
  }
  const saveCompressModelId = (modelId: string) =>
    page.evaluate((id) => window.api.preference.set('chat.context_settings.compress.model_id', id), modelId)
  let bodyFailed = true
  try {
    // Step 1: the Context Management group shows the master switch, the compression switch and the selector.
    const providerId = await ensureCustomChatProvider(app, page)
    const chatModel = app.config.customProvider.chatModel
    const existingId = createUniqueModelId(providerId, chatModel)
    const missingId = createUniqueModelId(providerId, MISSING_MODEL_ID)
    const existing = await readModel(page, existingId)
    if (!existing) throw new Error(`The custom provider model ${existingId} must exist before it is saved`)
    expect(isNonChatModel(existing), 'The compression model candidate must be a chat model').toBe(false)
    expect(await readModel(page, missingId), 'The missing id must resolve to no model row').toBeNull()

    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'chat.context_settings.enabled': true,
        'chat.context_settings.compress.enabled': true
      })
    )
    await openGeneral()
    await expect(group().getByRole('switch', { name: MASTER_SWITCH, exact: true })).toBeChecked()
    await expect(group().getByRole('switch', { name: COMPRESS_SWITCH, exact: true })).toBeChecked()
    await expect(trigger()).toBeVisible()
    await screenshot('MP-177 context management switches and compression model selector')

    // Step 2: an existing compression model shows its name and no warning, neither on selection nor after a fresh lookup.
    const selectionMounts = await observeWarningMounts(page)
    await trigger().click()
    await selectVisibleModel(page, chatModel, providerId)
    await expect(trigger()).toContainText(existing.name)
    await expect(warning()).toHaveCount(0)
    await expect.poll(() => readCompressModelId(page)).toBe(existingId)
    expect(await selectionMounts(), 'Selecting an existing model must not flash the warning').toBe(0)

    await page.reload()
    const reloadMounts = await observeWarningMounts(page)
    await openGeneral()
    await expect(trigger()).toContainText(existing.name)
    await expect(warning()).toHaveCount(0)
    expect(await reloadMounts(), 'A valid saved model must not flash the warning while its lookup loads').toBe(0)
    await screenshot('MP-177 valid saved compression model without warning')

    // Step 3: the saved id no longer resolves to a model (deleted model or provider); the page is reopened as a user would.
    await saveCompressModelId(missingId)
    await page.reload()
    await openGeneral()

    // Step 4: the warning replaces the silent "Follow current model" and the saved value stays as it was.
    await expect(warning()).toBeVisible()
    await expect(warning()).toHaveText(WARNING)
    await expect(trigger()).toContainText(FOLLOW_LABEL)
    await expect(trigger()).not.toContainText(existing.name)
    expect(await readCompressModelId(page)).toBe(missingId)
    await screenshot('MP-177 missing compression model is flagged')
    expect(await readCompressModelId(page), 'The warning must not rewrite the saved preference').toBe(missingId)

    // Step 5: choosing an existing model through the selector clears the warning.
    await trigger().click()
    await selectVisibleModel(page, chatModel, providerId)
    await expect(warning()).toHaveCount(0)
    await expect(trigger()).toContainText(existing.name)
    await expect.poll(() => readCompressModelId(page)).toBe(existingId)
    await screenshot('MP-177 warning cleared by choosing an existing model')

    // Step 5 (clear): back to "Follow current model" clears both the warning and the saved id.
    await saveCompressModelId(missingId)
    await closeSettings(page)
    await openGeneral()
    await expect(warning()).toBeVisible()
    await trigger().click()
    const selector = page.locator('[data-testid="model-selector-content"]:visible').last()
    await selector.getByRole('button', { name: FOLLOW_LABEL, exact: true }).click()
    await expect(warning()).toHaveCount(0)
    await expect(trigger()).toContainText(FOLLOW_LABEL)
    await expect.poll(() => readCompressModelId(page)).toBeNull()
    await screenshot('MP-177 warning cleared by following the current model')
    bodyFailed = false
  } finally {
    // Best effort: a restore failure must not mask the original error, but fails a passing run.
    try {
      page = await app.mainWindow()
      await page.keyboard.press('Escape')
      await page.evaluate((updates) => window.api.preference.setMultiple(updates), original)
      await expect.poll(() => readPreferences(page)).toEqual(original)
    } catch (restoreError) {
      if (!bodyFailed) throw restoreError
      await testInfo.attach('MP-177 restore after failure', {
        body: restoreError instanceof Error ? (restoreError.stack ?? restoreError.message) : String(restoreError),
        contentType: 'text/plain'
      })
    }
  }
}
