import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'
import { escapeRegExp } from 'es-toolkit'

import { createUniqueModelId, type Model } from '@shared/data/types/model'
import { isEmbeddingModel, isNonChatModel, isVisionModel } from '@shared/utils/model'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'
import { prepareScenario } from '../setup'

const NVIDIA_PROVIDER_ID = 'nvidia'
const NVIDIA_PROVIDER_NAME = en['provider.nvidia']
const PROVIDER_SEARCH = en['settings.provider.search']
const ADD_MODEL_MANUALLY = en['settings.provider.api_setup.add_model_manually']
const ADD_MODEL = en['settings.models.add.add_model']
const MODEL_ID_LABEL = en['settings.models.add.model_id.label']
const MORE_SETTINGS = en['settings.moresetting.label']
const MODEL_TYPE_LABEL = en['settings.models.add.model_type.label']
const FILTER_MODELS = en['settings.models.filter.label']
const ALL_TYPES = en['models.all']
const TEXT_TYPE = en['models.type.text']
const EMBEDDING_TYPE = en['models.type.embedding']

/** Two NVIDIA catalog models: a vision embedding model and a text-only embedding model. */
const VISION_EMBEDDING_MODEL_ID = 'nvidia/nvclip'
const TEXT_EMBEDDING_MODEL_ID = 'nvidia/embed-qa-4'

/** Row tags render icon-only: EmbeddingTag and VisionTag draw the lucide Boxes and Eye icons. */
const EMBEDDING_TAG_ICON = 'svg.lucide-boxes'
const VISION_TAG_ICON = 'svg.lucide-eye'

type Classification = Pick<Model, 'id' | 'presetModelId' | 'capabilities' | 'inputModalities' | 'outputModalities'>

const classificationOf = ({
  id,
  presetModelId,
  capabilities,
  inputModalities,
  outputModalities
}: Model): Classification => ({ id, presetModelId, capabilities, inputModalities, outputModalities })

const detailShell = (page: Page) => page.locator('[data-testid="provider-detail-shell"]:visible')
const modelList = (page: Page) => page.getByTestId('provider-model-list')

/** One model row, keyed on the name span whose title is the persisted display name. */
const modelRow = (page: Page, displayName: string) =>
  modelList(page)
    .locator('div.group')
    .filter({ has: page.locator(`span[title="${displayName}"]`) })

/** The registry's classification of unsaved catalog models, i.e. what an inherited row resolves to. */
const readCatalogModels = (page: Page, modelIds: string[]) =>
  page.evaluate(
    async ({ providerId, modelIds }) => {
      const response = await window.api.dataApi.request({
        id: `mp186-resolve-${Date.now()}`,
        method: 'GET',
        path: `/providers/${providerId}/models:resolve`,
        params: { ids: modelIds }
      })
      if (response.status !== 200) throw new Error(`Resolving catalog models failed: ${response.status}`)
      return response.data as Model[]
    },
    { providerId: NVIDIA_PROVIDER_ID, modelIds }
  )

/** The saved NVIDIA models as every renderer read sees them after the registry merge. */
const readSavedModels = (page: Page) =>
  page.evaluate(async (providerId) => {
    const response = await window.api.dataApi.request({
      id: `mp186-models-${Date.now()}`,
      method: 'GET',
      path: '/models',
      params: { providerId }
    })
    if (response.status !== 200) throw new Error(`Listing saved models failed: ${response.status}`)
    return response.data as Model[]
  }, NVIDIA_PROVIDER_ID)

const deleteModels = (page: Page, uniqueModelIds: string[]) =>
  page.evaluate(async (uniqueModelIds) => {
    const statuses: number[] = []
    for (const uniqueModelId of uniqueModelIds) {
      const response = await window.api.dataApi.request({
        id: `mp186-delete-${Date.now()}`,
        method: 'DELETE',
        path: `/models/${uniqueModelId}`
      })
      statuses.push(response.status)
    }
    return statuses
  }, uniqueModelIds)

async function openNvidiaProvider(page: Page): Promise<void> {
  await openSettingsSection(page, 'Model Provider')
  const item = page.locator(`[data-testid="provider-list-item-${NVIDIA_PROVIDER_ID}"]`)
  if (!(await item.isVisible().catch(() => false))) {
    await page.getByPlaceholder(PROVIDER_SEARCH, { exact: true }).fill(NVIDIA_PROVIDER_NAME)
  }
  await expect(item).toBeVisible()
  // An official preset wraps the name in a link whose accessible name appends " · Official Website".
  const heading = detailShell(page)
    .getByRole('heading', { level: 1 })
    .filter({ hasText: new RegExp(`^\\s*${escapeRegExp(NVIDIA_PROVIDER_NAME)}\\s*$`) })
  if (!(await heading.isVisible().catch(() => false))) await item.click()
  await expect(heading).toBeVisible()
}

/**
 * Adds one model through the "Add model manually" form. Without `modelType` no classification control is
 * touched; with it, the Model Type button of that name is clicked once under More Settings.
 */
async function addModelManually(page: Page, modelId: string, options: { modelType?: string } = {}): Promise<void> {
  await detailShell(page).getByRole('button', { name: ADD_MODEL_MANUALLY, exact: true }).click()
  const dialog = page.getByRole('dialog', { name: ADD_MODEL, exact: true })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('textbox', { name: MODEL_ID_LABEL, exact: true }).fill(modelId)
  if (options.modelType) {
    await dialog.getByRole('button', { name: MORE_SETTINGS, exact: true }).click()
    const modelType = dialog.getByRole('group', { name: MODEL_TYPE_LABEL, exact: true })
    await modelType.getByRole('button', { name: options.modelType, exact: true }).click()
    await expect(modelType.getByRole('button', { name: options.modelType, exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  }
  await dialog.getByRole('button', { name: ADD_MODEL, exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(modelRow(page, modelId)).toBeVisible()
}

/** Opens the model-type filter and selects one tab; the tab row stays mounted until the page reloads. */
async function filterByType(page: Page, label: string): Promise<void> {
  const tabs = modelList(page).getByRole('tablist')
  if (!(await tabs.isVisible().catch(() => false))) {
    await modelList(page).getByRole('button', { name: FILTER_MODELS, exact: true }).click()
  }
  const tab = tabs.getByRole('tab', { name: new RegExp(`^${escapeRegExp(label)}`) })
  await tab.click()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
}

/**
 * MP-186: a model added manually to a provider with an official catalog keeps the catalog classification
 * across a reload when the form's purpose/capability switches are left untouched, while an explicit
 * switch change is saved as the user's override.
 */
export async function manualAddKeepsCatalogClassification(
  app: RegressionApp,
  mainWindow: Page,
  testInfo: TestInfo
): Promise<void> {
  let page = mainWindow
  testInfo.annotations.push({
    type: 'coverage',
    description:
      'No model request is sent and the NVIDIA provider stays disabled: the classification comes from the bundled provider registry. The chat model picker hides the same isNonChatModel models as the model list Text filter checked here.'
  })
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name.replaceAll('/', '-')}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const visionModelId = createUniqueModelId(NVIDIA_PROVIDER_ID, VISION_EMBEDDING_MODEL_ID)
  const embeddingModelId = createUniqueModelId(NVIDIA_PROVIDER_ID, TEXT_EMBEDDING_MODEL_ID)
  const caseModelIds = [visionModelId, embeddingModelId]
  const reopenNvidiaProvider = async () => {
    await page.reload()
    await prepareScenario(page)
    await openNvidiaProvider(page)
  }
  let bodyFailed = true
  try {
    // A failed earlier run must not leave the ids behind: the form rejects a model that already exists.
    for (const status of await deleteModels(page, caseModelIds)) expect([204, 404]).toContain(status)

    // Step 1: the untouched form only receives the model id.
    await openNvidiaProvider(page)
    const [catalogVision, catalogEmbedding] = await readCatalogModels(page, [
      VISION_EMBEDDING_MODEL_ID,
      TEXT_EMBEDDING_MODEL_ID
    ])
    expect(catalogVision.apiModelId).toBe(VISION_EMBEDDING_MODEL_ID)
    expect(catalogEmbedding.apiModelId).toBe(TEXT_EMBEDDING_MODEL_ID)
    for (const catalogModel of [catalogVision, catalogEmbedding]) {
      expect(catalogModel.capabilities).toEqual(expect.arrayContaining(['embedding']))
      expect(isEmbeddingModel(catalogModel)).toBe(true)
      expect(isNonChatModel(catalogModel)).toBe(true)
    }
    expect(isVisionModel(catalogVision)).toBe(true)
    expect(isVisionModel(catalogEmbedding)).toBe(false)

    await addModelManually(page, VISION_EMBEDDING_MODEL_ID)
    await screenshot('MP-186 nvidia/nvclip added with an untouched classification form')

    // Step 2–3: the saved row keeps the catalog classification after the reload.
    await reopenNvidiaProvider()
    const visionRow = modelRow(page, VISION_EMBEDDING_MODEL_ID)
    await expect(visionRow).toBeVisible()
    await expect(visionRow.locator(EMBEDDING_TAG_ICON), 'The row keeps its Embedding tag').toHaveCount(1)
    await expect(visionRow.locator(VISION_TAG_ICON), 'The row keeps its Vision tag').toHaveCount(1)
    await filterByType(page, EMBEDDING_TYPE)
    await expect(visionRow).toBeVisible()
    await filterByType(page, TEXT_TYPE)
    await expect(visionRow, 'An inherited embedding model is not offered as a text model').toHaveCount(0)
    await filterByType(page, ALL_TYPES)
    await screenshot('MP-186 nvidia/nvclip keeps Embedding and Vision after the reload')

    const savedAfterInherit = await readSavedModels(page)
    const inheritedVision = savedAfterInherit.find(({ id }) => id === visionModelId)
    if (!inheritedVision) throw new Error(`${visionModelId} was not saved under the NVIDIA provider`)
    expect(inheritedVision.presetModelId, 'The row stays linked to its catalog entry').toBe('nvclip')
    expect(classificationOf(inheritedVision)).toEqual(classificationOf(catalogVision))
    expect(isVisionModel(inheritedVision)).toBe(true)
    expect(isEmbeddingModel(inheritedVision)).toBe(true)
    expect(isNonChatModel(inheritedVision)).toBe(true)
    await testInfo.attach('MP-186 untouched model inherits the catalog classification', {
      body: JSON.stringify({ catalog: classificationOf(catalogVision), saved: classificationOf(inheritedVision) }),
      contentType: 'application/json'
    })

    // Step 4: choosing the Text model type explicitly is saved as the user's override.
    await addModelManually(page, TEXT_EMBEDDING_MODEL_ID, { modelType: TEXT_TYPE })
    await reopenNvidiaProvider()
    const overrideRow = modelRow(page, TEXT_EMBEDDING_MODEL_ID)
    await expect(overrideRow).toBeVisible()
    await expect(overrideRow.locator(EMBEDDING_TAG_ICON), 'The override drops the Embedding tag').toHaveCount(0)
    await filterByType(page, EMBEDDING_TYPE)
    await expect(overrideRow).toHaveCount(0)
    await expect(visionRow, 'The untouched model is still an embedding model').toBeVisible()
    await filterByType(page, TEXT_TYPE)
    await expect(overrideRow, 'The overridden model is offered as a text model').toBeVisible()
    await expect(visionRow).toHaveCount(0)
    await screenshot('MP-186 explicit Text type on nvidia/embed-qa-4 survives the reload')

    const savedAfterOverride = await readSavedModels(page)
    const overriddenEmbedding = savedAfterOverride.find(({ id }) => id === embeddingModelId)
    if (!overriddenEmbedding) throw new Error(`${embeddingModelId} was not saved under the NVIDIA provider`)
    expect(overriddenEmbedding.presetModelId).toBe('embed-qa-4')
    expect(overriddenEmbedding.capabilities, 'The explicit choice is stored as given').toEqual([])
    expect(overriddenEmbedding.capabilities).not.toEqual(catalogEmbedding.capabilities)
    expect(isEmbeddingModel(overriddenEmbedding)).toBe(false)
    expect(isNonChatModel(overriddenEmbedding)).toBe(false)
    const inheritedVisionAfterOverride = savedAfterOverride.find(({ id }) => id === visionModelId)
    if (!inheritedVisionAfterOverride) throw new Error(`${visionModelId} disappeared after the override was added`)
    expect(classificationOf(inheritedVisionAfterOverride)).toEqual(classificationOf(catalogVision))
    await testInfo.attach('MP-186 explicit model type overrides the catalog classification', {
      body: JSON.stringify({
        catalog: classificationOf(catalogEmbedding),
        saved: classificationOf(overriddenEmbedding)
      }),
      contentType: 'application/json'
    })
    bodyFailed = false
  } finally {
    // Step 5: remove both case models and leave the provider list as it was.
    try {
      page = await app.mainWindow()
      for (const status of await deleteModels(page, caseModelIds)) {
        if (status !== 204 && status !== 404) throw new Error(`Removing a case model failed: ${status}`)
      }
      const remaining = (await readSavedModels(page)).filter(({ id }) => caseModelIds.includes(id))
      expect(remaining.map(({ id }) => id)).toEqual([])
      const providerSearch = page.getByPlaceholder(PROVIDER_SEARCH, { exact: true })
      if (await providerSearch.isVisible()) await providerSearch.fill('')
    } catch (cleanupError) {
      if (!bodyFailed) throw cleanupError
      await testInfo.attach('MP-186 cleanup after failure', {
        body: cleanupError instanceof Error ? (cleanupError.stack ?? cleanupError.message) : String(cleanupError),
        contentType: 'text/plain'
      })
    }
  }
}
