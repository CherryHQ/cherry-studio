import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import type { UnifiedPreferenceKeyType, UnifiedPreferenceType } from '@shared/data/preference/preferenceTypes'
import { createUniqueModelId, ENDPOINT_TYPE, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import { isNonChatModel } from '@shared/utils/model'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { ensureCustomChatProvider, selectVisibleModel } from '../helpers/models'
import { openSettingsSection } from '../helpers/settings'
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
const WARNING = en['settings.models.context_management.compress_model_unavailable']
/** Saved as the compression model below although it only offers embeddings, not chat. */
const EMBEDDING_ONLY_MODEL_ID = 'mp193-embedding-only'
const EMBEDDING_ONLY_MODEL_NAME = 'MP-193 Embedding Only'

const readPreferences = (page: Page) =>
  page.evaluate(async (keys) => {
    const values = await Promise.all(keys.map((key) => window.api.preference.get(key)))
    return Object.fromEntries(keys.map((key, index) => [key, values[index]]))
  }, PREFERENCE_KEYS) as Promise<ContextPreferences>

const readCompressModelId = (page: Page) =>
  page.evaluate(() => window.api.preference.get('chat.context_settings.compress.model_id'))

/** DataApi read of one model row; `null` when the id resolves to no model. */
const readModel = (page: Page, uniqueModelId: string) =>
  page.evaluate(async (uniqueModelId) => {
    const response = await window.api.dataApi.request({
      id: `mp193-read-model-${Date.now()}`,
      method: 'GET',
      path: `/models/${uniqueModelId}`
    })
    return response.status === 200 ? (response.data as Model) : null
  }, uniqueModelId)

const deleteModel = (page: Page, uniqueModelId: string) =>
  page.evaluate(async (uniqueModelId) => {
    const response = await window.api.dataApi.request({
      id: `mp193-delete-model-${Date.now()}`,
      method: 'DELETE',
      path: `/models/${uniqueModelId}`
    })
    return response.status
  }, uniqueModelId)

/** Saves the embedding-only row through the same DataApi the "Add Model" form saves through. */
const createEmbeddingOnlyModel = (page: Page, providerId: string) =>
  page.evaluate(
    async ({ providerId, modelId, name, capabilities, endpointTypes }) => {
      const response = await window.api.dataApi.request({
        id: 'mp193-create-model',
        method: 'POST',
        path: '/models',
        body: [{ providerId, modelId, name, capabilities, endpointTypes }]
      })
      if (response.status !== 201) throw new Error(`Creating ${providerId}/${modelId} failed: HTTP ${response.status}`)
      return response.data as Model[]
    },
    {
      providerId,
      modelId: EMBEDDING_ONLY_MODEL_ID,
      name: EMBEDDING_ONLY_MODEL_NAME,
      capabilities: [MODEL_CAPABILITY.EMBEDDING],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_EMBEDDINGS]
    }
  )

/**
 * MP-193: Settings → General → Context Management flags a saved compression model that exists but cannot
 * chat (an embedding-only custom model that carries no legacy `supportsChat: false` flag) with the same
 * warning as a missing model, keeps the saved preference untouched, and clears the warning once a chat
 * model is saved instead.
 */
export async function contextCompressNonChatModelWarning(
  app: RegressionApp,
  mainWindow: Page,
  testInfo: TestInfo
): Promise<void> {
  let page = mainWindow
  const original = await readPreferences(page)
  await testInfo.attach('MP-193 original preferences', {
    body: JSON.stringify(original, null, 2),
    contentType: 'application/json'
  })
  testInfo.annotations.push({
    type: 'coverage',
    description:
      'No model request is sent: the compression-model lookup only needs the persisted model rows of the shared custom provider.'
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
  let embeddingModelId: string | undefined
  let bodyFailed = true
  try {
    // Step 1: the custom provider gets an embedding-only row next to its chat model.
    const providerId = await ensureCustomChatProvider(app, page)
    const chatModel = app.config.customProvider.chatModel
    const chatModelId = createUniqueModelId(providerId, chatModel)
    embeddingModelId = createUniqueModelId(providerId, EMBEDDING_ONLY_MODEL_ID)
    // A failed earlier run must not leave the row behind: the create below would be rejected as a duplicate.
    expect([204, 404]).toContain(await deleteModel(page, embeddingModelId))
    const chatModelRow = await readModel(page, chatModelId)
    if (!chatModelRow) throw new Error(`The custom provider model ${chatModelId} must exist before it is saved`)
    expect(isNonChatModel(chatModelRow), 'The replacement compression model must be a chat model').toBe(false)

    await createEmbeddingOnlyModel(page, providerId)
    const saved = await readModel(page, embeddingModelId)
    if (!saved) throw new Error(`${embeddingModelId} was not persisted under the custom provider`)
    expect(saved).toMatchObject({
      name: EMBEDDING_ONLY_MODEL_NAME,
      capabilities: [MODEL_CAPABILITY.EMBEDDING],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_EMBEDDINGS]
    })
    expect(
      saved.supportsChat,
      'The legacy supportsChat===false flag must stay absent so only isNonChatModel can flag this row'
    ).not.toBe(false)
    expect(isNonChatModel(saved), 'The embedding-only row must be rejected by the runtime chat predicate').toBe(true)
    await testInfo.attach('MP-193 saved embedding-only compression model', {
      body: JSON.stringify(saved, null, 2),
      contentType: 'application/json'
    })

    await page.evaluate(
      (modelId) =>
        window.api.preference.setMultiple({
          'chat.context_settings.enabled': true,
          'chat.context_settings.compress.enabled': true,
          'chat.context_settings.compress.model_id': modelId
        }),
      embeddingModelId
    )
    await page.reload()
    await openGeneral()
    await expect(group().getByRole('switch', { name: MASTER_SWITCH, exact: true })).toBeChecked()
    await expect(group().getByRole('switch', { name: COMPRESS_SWITCH, exact: true })).toBeChecked()

    // Step 2: the existing model stays selected and the warning names it as unusable, without rewriting the preference.
    await expect(trigger()).toContainText(EMBEDDING_ONLY_MODEL_NAME)
    await expect(warning()).toBeVisible()
    await expect(warning()).toHaveText(WARNING)
    expect(await readCompressModelId(page), 'The warning must not rewrite the saved preference').toBe(embeddingModelId)
    await screenshot('MP-193 embedding-only compression model is flagged')

    // Step 3: choosing a chat model clears the warning, and a fresh lookup after the reload stays silent.
    await trigger().click()
    await selectVisibleModel(page, chatModel, providerId)
    await expect(warning()).toHaveCount(0)
    await expect(trigger()).toContainText(chatModelRow.name)
    await expect.poll(() => readCompressModelId(page)).toBe(chatModelId)
    await page.reload()
    await openGeneral()
    // The trigger text proves the saved model lookup has resolved before the absence of the warning is read.
    await expect(trigger()).toContainText(chatModelRow.name)
    await expect(warning()).toHaveCount(0)
    expect(await readCompressModelId(page)).toBe(chatModelId)
    await screenshot('MP-193 warning cleared by choosing a chat model')
    bodyFailed = false
  } finally {
    // Best effort: a restore failure must not mask the original error, but fails a passing run.
    try {
      page = await app.mainWindow()
      await page.keyboard.press('Escape')
      await page.evaluate((updates) => window.api.preference.setMultiple(updates), original)
      await expect.poll(() => readPreferences(page)).toEqual(original)
      if (embeddingModelId) {
        // The preference is restored first so the row is no longer the saved compression model when it goes.
        expect([204, 404]).toContain(await deleteModel(page, embeddingModelId))
        expect(await readModel(page, embeddingModelId), 'The case model row must be removed').toBeNull()
      }
    } catch (restoreError) {
      if (!bodyFailed) throw restoreError
      await testInfo.attach('MP-193 restore after failure', {
        body: restoreError instanceof Error ? (restoreError.stack ?? restoreError.message) : String(restoreError),
        contentType: 'text/plain'
      })
    }
  }
}
