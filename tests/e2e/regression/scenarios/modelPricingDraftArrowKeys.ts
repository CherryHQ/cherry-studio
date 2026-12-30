import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { createUniqueModelId, ENDPOINT_TYPE, type Model } from '@shared/data/types/model'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { CUSTOM_CHAT_PROVIDER, ensureCustomChatProvider } from '../helpers/models'
import { closeOpenSettingsDrawer, openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'
import { prepareScenario } from '../setup'

/** A case-owned chat model, so the shared `mock-chat` row keeps its pricing. */
const CASE_MODEL_ID = 'mp223-pricing-draft'
const CASE_MODEL_NAME = 'MP-223 Pricing Draft'
/** Saved through the field first, so a restored edit has a visible value to return to. */
const SAVED_INPUT_PRICE = '2'
/** Numeric prefixes that are still typable but are not numbers yet. */
const INCOMPLETE_DRAFTS = ['1e-', '-'] as const
const ARROW_KEYS = ['ArrowDown', 'ArrowUp'] as const

const INPUT_PRICE = en['models.price.input']
const OUTPUT_PRICE = en['models.price.output']

const modelRow = (page: Page, displayName: string) =>
  page
    .getByTestId('provider-model-list')
    .locator('div.group')
    .filter({ has: page.locator(`span[title="${displayName}"]`) })

/** DataApi read of one model row; `null` when the id resolves to no model. */
const readModel = (page: Page, uniqueModelId: string) =>
  page.evaluate(async (uniqueModelId) => {
    const response = await window.api.dataApi.request({
      id: `mp223-read-model-${Date.now()}`,
      method: 'GET',
      path: `/models/${uniqueModelId}`
    })
    return response.status === 200 ? (response.data as Model) : null
  }, uniqueModelId)

const deleteModel = (page: Page, uniqueModelId: string) =>
  page.evaluate(async (uniqueModelId) => {
    const response = await window.api.dataApi.request({
      id: `mp223-delete-model-${Date.now()}`,
      method: 'DELETE',
      path: `/models/${uniqueModelId}`
    })
    return response.status
  }, uniqueModelId)

/** Saves the case model through the same DataApi the "Add Model" form saves through. */
const createCaseModel = (page: Page, providerId: string) =>
  page.evaluate(
    async ({ providerId, modelId, name, endpointTypes }) => {
      const response = await window.api.dataApi.request({
        id: 'mp223-create-model',
        method: 'POST',
        path: '/models',
        body: [{ providerId, modelId, name, endpointTypes }]
      })
      if (response.status !== 201) throw new Error(`Creating ${providerId}/${modelId} failed: HTTP ${response.status}`)
      return response.data as Model[]
    },
    {
      providerId,
      modelId: CASE_MODEL_ID,
      name: CASE_MODEL_NAME,
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    }
  )

async function openCustomProvider(page: Page, providerId: string): Promise<void> {
  await openSettingsSection(page, 'Model Provider')
  const heading = page.getByRole('heading', { name: CUSTOM_CHAT_PROVIDER, exact: true, level: 1 })
  if (!(await heading.isVisible().catch(() => false))) {
    await page.locator(`[data-testid="provider-list-item-${providerId}"]`).click()
  }
  await expect(heading).toBeVisible()
}

/** Opens the case model's Edit Model drawer with its "More Settings" section revealed. */
async function openEditDrawer(page: Page): Promise<Locator> {
  await modelRow(page, CASE_MODEL_NAME).getByRole('button', { name: en['common.settings'], exact: true }).click()
  const drawer = page.getByRole('dialog', { name: en['models.edit'], exact: true })
  await expect(drawer).toBeVisible()
  const more = drawer.getByTestId('provider-settings-model-more-settings')
  if (!(await more.isVisible().catch(() => false))) {
    await drawer.getByRole('button', { name: en['settings.moresetting.label'], exact: true }).click()
  }
  await expect(more).toBeVisible()
  return drawer
}

/**
 * MP-223: the Edit Model drawer's price fields (`InputNumber` with `min={0}` and no `max`) keep an incomplete
 * numeric draft such as `1e-` or `-` when ArrowDown/ArrowUp is pressed, instead of stepping onto the bound or
 * from zero; blur restores the text the edit started from and nothing guessed is saved. An empty field still steps
 * onto the zero bound with either key and never below it.
 */
export async function modelPricingDraftArrowKeys(
  app: RegressionApp,
  mainWindow: Page,
  testInfo: TestInfo
): Promise<void> {
  let page = mainWindow
  let caseModelId: string | undefined
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'coverage',
      description:
        'No model request is sent: the shared custom provider keeps its loopback mock endpoint, and only the ' +
        'persisted model row (DataApi) and the real Edit Model drawer are exercised. The draft is typed key by key ' +
        'and the arrow keys are real keyboard events.'
    },
    {
      type: 'uncovered',
      description:
        'The InputNumber onValueChange callback is renderer-internal and not observable from the test, so "not ' +
        'reported" is asserted through its effects: the field text after each key and after blur, and the persisted ' +
        'pricing after every step and after reopening the drawer. The callback itself is covered by ' +
        'packages/ui/src/components/primitives/__tests__/input-number.test.tsx.'
    }
  )
  let bodyFailed = true
  try {
    // Step 1: a case-owned chat model on the shared custom provider, saved through the same DataApi the form uses.
    const providerId = await ensureCustomChatProvider(app, page)
    const uniqueModelId = createUniqueModelId(providerId, CASE_MODEL_ID)
    caseModelId = uniqueModelId
    // A failed earlier run must not leave the row behind: the API rejects a duplicate model.
    expect([204, 404]).toContain(await deleteModel(page, uniqueModelId))
    await createCaseModel(page, providerId)
    const created = await readModel(page, uniqueModelId)
    if (!created) throw new Error(`${uniqueModelId} was not persisted under ${CUSTOM_CHAT_PROVIDER}`)
    expect(created.name).toBe(CASE_MODEL_NAME)
    expect(created.pricing, 'A fresh model row carries no pricing').toBeUndefined()
    const readPricing = async () => (await readModel(page, uniqueModelId))?.pricing

    // Step 2: reload so the settings model list renders the new row, then open its Edit Model drawer.
    await page.reload()
    await prepareScenario(page)
    await openCustomProvider(page, providerId)
    await expect(modelRow(page, CASE_MODEL_NAME)).toBeVisible()
    const drawer = await openEditDrawer(page)
    await expect(drawer.getByRole('combobox', { name: en['models.price.unit'], exact: true })).toContainText(
      en['models.price.million_tokens']
    )
    // Locators re-resolve on every action, so these keep addressing the fields after the drawer is reopened.
    const inputPrice = drawer.getByRole('spinbutton', { name: INPUT_PRICE, exact: true })
    const outputPrice = drawer.getByRole('spinbutton', { name: OUTPUT_PRICE, exact: true })
    await expect(inputPrice).toBeVisible()
    // The regression configuration: `min={0}` without `max`, where Down from `1e-` used to land on 0.
    await expect(inputPrice).toHaveAttribute('aria-valuemin', '0')
    await expect(inputPrice).not.toHaveAttribute('aria-valuemax')
    await expect(inputPrice).toHaveValue('')
    await expect(outputPrice).toHaveValue('')

    // Step 3: a price typed and blurred commits, which gives the restore something visible to return to.
    await inputPrice.fill(SAVED_INPUT_PRICE)
    await inputPrice.blur()
    await expect(inputPrice).toHaveValue(SAVED_INPUT_PRICE)
    await expect
      .poll(() => readPricing())
      .toMatchObject({ input: { perMillionTokens: Number(SAVED_INPUT_PRICE) }, output: { perMillionTokens: null } })
    const baseline = await readPricing()
    await testInfo.attach('MP-223 saved pricing before the drafts', {
      body: JSON.stringify(baseline, null, 2),
      contentType: 'application/json'
    })

    // Step 4: an incomplete draft survives ArrowDown/ArrowUp; blur restores the pre-edit text without saving a guess.
    let captured = false
    for (const [field, restored, label] of [
      [inputPrice, SAVED_INPUT_PRICE, INPUT_PRICE],
      [outputPrice, '', OUTPUT_PRICE]
    ] as const) {
      for (const draft of INCOMPLETE_DRAFTS) {
        for (const key of ARROW_KEYS) {
          const step = `${label}: "${draft}" + ${key}`
          await field.fill('')
          await field.pressSequentially(draft)
          await expect(field, `${step} must first show the typed draft`).toHaveValue(draft)
          await field.press(key)
          await expect(field, `${step} must leave the draft alone`).toHaveValue(draft)
          if (!captured) {
            await screenshot('MP-223 incomplete draft kept after ArrowDown')
            captured = true
          }
          await field.blur()
          await expect(field, `${step} then blur must restore the pre-edit text`).toHaveValue(restored)
          expect(await readPricing(), `${step} must not save a guessed price`).toEqual(baseline)
        }
      }
    }
    await screenshot('MP-223 blur restored the saved input price and the empty output price')

    // Step 5: an empty field still steps onto the min={0} bound with either key, and never below it.
    await inputPrice.fill('')
    await inputPrice.press('ArrowUp')
    await expect(inputPrice, 'ArrowUp from an empty field lands on min={0}').toHaveValue('0')
    await inputPrice.press('ArrowUp')
    await expect(inputPrice, 'ArrowUp steps on from the bound').toHaveValue('1')
    await inputPrice.press('ArrowDown')
    await expect(inputPrice).toHaveValue('0')
    await inputPrice.press('ArrowDown')
    await expect(inputPrice, 'ArrowDown never goes below min={0}').toHaveValue('0')
    await inputPrice.fill('')
    await inputPrice.press('ArrowDown')
    await expect(inputPrice, 'ArrowDown from an empty field stops at the zero bound').toHaveValue('0')
    // The stepped values were never committed: retyping the saved price leaves the row as it was.
    await inputPrice.fill(SAVED_INPUT_PRICE)
    await inputPrice.blur()
    await expect(inputPrice).toHaveValue(SAVED_INPUT_PRICE)
    expect(await readPricing(), 'Stepping an empty field must not commit a price').toEqual(baseline)

    // Step 6: reopening the drawer shows the saved prices, not a guessed one.
    await closeOpenSettingsDrawer(page)
    await openEditDrawer(page)
    await expect(inputPrice).toHaveValue(SAVED_INPUT_PRICE)
    await expect(outputPrice).toHaveValue('')
    expect(await readPricing(), 'The saved pricing must survive reopening the drawer').toEqual(baseline)
    await screenshot('MP-223 saved pricing after reopening the Edit Model drawer')
    bodyFailed = false
  } finally {
    // Best effort: a cleanup failure must not mask the original error, but fails a passing run.
    try {
      page = await app.mainWindow()
      await closeOpenSettingsDrawer(page)
      if (caseModelId) {
        expect([204, 404]).toContain(await deleteModel(page, caseModelId))
        expect(await readModel(page, caseModelId), 'The case model row must be removed').toBeNull()
      }
    } catch (cleanupError) {
      if (!bodyFailed) throw cleanupError
      await testInfo.attach('MP-223 cleanup after failure', {
        body: cleanupError instanceof Error ? (cleanupError.stack ?? cleanupError.message) : String(cleanupError),
        contentType: 'text/plain'
      })
    }
  }
}
