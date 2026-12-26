import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'
import { escapeRegExp } from 'es-toolkit'

import { createUniqueModelId, type Model, type UniqueModelId } from '@shared/data/types/model'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { CUSTOM_CHAT_PROVIDER, ensureCustomChatProvider } from '../helpers/models'
import { dismissTransientDialogs } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'
import { prepareScenario } from '../setup'

/**
 * Bundled catalog entry whose effort control declares all seven levels
 * (`packages/provider-registry/data/models.json`). Any provider serving it over an
 * OpenAI-compatible chat endpoint resolves the same vocabulary for the detail card.
 */
const SEVEN_EFFORT_MODEL_ID = 'qwen3-5-flash'
const SEVEN_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
type SevenEffort = (typeof SEVEN_EFFORTS)[number]
/** Same keys as the card's `REASONING_EFFORT_LABEL_KEYS`; the wording is read from en-us.json, not hardcoded. */
const EFFORT_LABEL_KEYS = {
  none: 'assistants.settings.reasoning_effort.off',
  minimal: 'assistants.settings.reasoning_effort.minimal',
  low: 'assistants.settings.reasoning_effort.low',
  medium: 'assistants.settings.reasoning_effort.medium',
  high: 'assistants.settings.reasoning_effort.high',
  xhigh: 'assistants.settings.reasoning_effort.xhigh',
  max: 'assistants.settings.reasoning_effort.max'
} as const satisfies Record<SevenEffort, keyof typeof en>
const SEVEN_EFFORT_LABELS = SEVEN_EFFORTS.map((effort) => en[EFFORT_LABEL_KEYS[effort]])
const REASONING_EFFORT_LABEL = en['assistants.settings.reasoning_effort.label']
const PROVIDER_LABEL = en['models.detail.provider']
const MODEL_ID_LABEL = en['models.detail.model_id']
/** `DETAIL_CARD_OPEN_DELAY` in ModelSelectorDetailCard.tsx: the card opens once the pointer rests on a row. */
const DETAIL_CARD_OPEN_DELAY = 1_500
/** Zoom and platform font metrics leave sub-pixel differences between scroll and client sizes. */
const SUBPIXEL_TOLERANCE = 1

const readProviderModels = (page: Page, providerId: string) =>
  page.evaluate(async (providerId) => {
    const response = await window.api.dataApi.request({
      id: `mp187-models-${Date.now()}`,
      method: 'GET',
      path: '/models',
      params: { providerId }
    })
    if (response.status !== 200) throw new Error(`Listing the provider models failed: ${response.status}`)
    return response.data as Model[]
  }, providerId)

const deleteModel = (page: Page, uniqueModelId: UniqueModelId) =>
  page.evaluate(async (uniqueModelId) => {
    const response = await window.api.dataApi.request({
      id: `mp187-delete-${Date.now()}`,
      method: 'DELETE',
      path: `/models/${uniqueModelId}`
    })
    return response.status
  }, uniqueModelId)

/** One `DetailRow` of the card: a `div.grid` holding the label `dt` and the value `dd`. */
const detailRow = (card: Locator, label: string) =>
  card.locator('dl > div').filter({
    has: card.page().locator('dt', { hasText: new RegExp(`^${escapeRegExp(label)}$`) })
  })

interface TextBoxMetrics {
  text: string
  scrollWidth: number
  clientWidth: number
  scrollHeight: number
  clientHeight: number
  height: number
  lineHeight: number
  textOverflow: string
}

const readTextBoxMetrics = (value: Locator) =>
  value.evaluate((element): TextBoxMetrics => {
    const style = getComputedStyle(element)
    return {
      text: element.textContent ?? '',
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      height: element.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(style.lineHeight),
      textOverflow: style.textOverflow
    }
  })

/** A `truncate` value keeps `text-overflow: ellipsis` in its computed style even when its text fits on one line. */
const ELLIPSIS = 'ellipsis'

function expectNotClipped(metrics: TextBoxMetrics, subject: string) {
  expect(metrics.scrollWidth, `${subject} must not be clipped horizontally`).toBeLessThanOrEqual(
    metrics.clientWidth + SUBPIXEL_TOLERANCE
  )
  expect(metrics.scrollHeight, `${subject} must not be clipped vertically`).toBeLessThanOrEqual(
    metrics.clientHeight + SUBPIXEL_TOLERANCE
  )
}

/**
 * MP-187: the chat model selector's detail card lists every reasoning effort level of a seven-level
 * model (PR #28687). The Reasoning effort value wraps instead of being cut after one line, so
 * Extra High and Max stay readable, while the other rows keep their single-line layout.
 */
export async function modelDetailReasoningEfforts(
  app: RegressionApp,
  mainWindow: Page,
  testInfo: TestInfo
): Promise<void> {
  let page = mainWindow
  let providerId: string | undefined
  let uniqueModelId: UniqueModelId | undefined
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'No model request is sent: the shared custom provider keeps its loopback mock endpoint and the effort vocabulary comes from the bundled provider registry entry resolved for the persisted model row.'
  })
  expect(new Set(SEVEN_EFFORT_LABELS).size, 'Each effort level needs its own en-US label').toBe(SEVEN_EFFORTS.length)
  let bodyFailed = true
  try {
    // Step 1: seed the catalog model on the shared custom provider and confirm the registry resolved all seven levels.
    providerId = await ensureCustomChatProvider(app, page)
    const seededId = createUniqueModelId(providerId, SEVEN_EFFORT_MODEL_ID)
    uniqueModelId = seededId
    // A failed earlier run must not leave the row behind: the API rejects a duplicate model.
    expect([204, 404]).toContain(await deleteModel(page, seededId))
    const seeded = await page.evaluate(
      ({ providerId, modelId }) =>
        window.api.dataApi.request({
          id: 'mp187-seven-efforts',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        }),
      { providerId, modelId: SEVEN_EFFORT_MODEL_ID }
    )
    expect(seeded.status).toBe(201)
    const model = (await readProviderModels(page, providerId)).find(({ id }) => id === seededId)
    if (!model) throw new Error(`${seededId} was not saved under ${CUSTOM_CHAT_PROVIDER}`)
    expect(model.presetModelId, 'The row must resolve to the catalog entry').toBe(SEVEN_EFFORT_MODEL_ID)
    expect(model.reasoning?.selectableEfforts, 'The catalog must expose all seven effort levels').toEqual([
      ...SEVEN_EFFORTS
    ])
    await testInfo.attach('MP-187 persisted row resolves the seven-level catalog entry', {
      body: JSON.stringify({
        id: model.id,
        name: model.name,
        presetModelId: model.presetModelId,
        reasoning: model.reasoning
      }),
      contentType: 'application/json'
    })

    await page.reload()
    await prepareScenario(page)

    // Step 2: open the Chat model selector and rest the pointer on the model row to open its detail card.
    await page.getByRole('button', { name: en['models.selection.selected_models'], exact: true }).click()
    const content = page.locator('[data-testid="model-selector-content"]:visible').last()
    await expect(content).toBeVisible()
    const search = content.getByTestId('model-selector-search')
    await search.fill(SEVEN_EFFORT_MODEL_ID)
    const option = content.locator(`[role="option"][data-testid="model-selector-item-${seededId}"]`)
    await expect(option).toBeVisible()
    const card = page.locator('[data-slot="hover-card-content"][data-state="open"]')
    // Leaving the row and re-entering it restarts the open delay, so a row remounted by the virtual list cannot swallow the hover.
    await expect(async () => {
      await search.hover()
      await option.hover()
      await expect(card).toBeVisible({ timeout: DETAIL_CARD_OPEN_DELAY + 3_000 })
    }).toPass({ timeout: 20_000 })
    await expect(card).toContainText(model.name)

    // Step 3: the Reasoning effort value lists all seven levels and wraps instead of being cut after one line.
    const efforts = detailRow(card, REASONING_EFFORT_LABEL).locator('dd')
    await expect(efforts).toHaveText(SEVEN_EFFORT_LABELS.join(', '))
    await efforts.scrollIntoViewIfNeeded()
    await expect(efforts).toBeInViewport({ ratio: 0.99 })
    const effortMetrics = await readTextBoxMetrics(efforts)

    // Step 4: the other rows keep their values and their single-line layout.
    const provider = detailRow(card, PROVIDER_LABEL).locator('dd')
    await expect(provider).toHaveText(CUSTOM_CHAT_PROVIDER)
    await expect(provider).toBeInViewport({ ratio: 0.99 })
    const providerMetrics = await readTextBoxMetrics(provider)
    const modelIdValue = detailRow(card, MODEL_ID_LABEL).locator('dd')
    await expect(modelIdValue.locator(`span[title="${SEVEN_EFFORT_MODEL_ID}"]`)).toHaveText(SEVEN_EFFORT_MODEL_ID)

    await testInfo.attach('MP-187 detail row text metrics', {
      body: JSON.stringify({ reasoningEffort: effortMetrics, provider: providerMetrics }, null, 2),
      contentType: 'application/json'
    })
    expectNotClipped(effortMetrics, 'The Reasoning effort value')
    expect(effortMetrics.textOverflow, 'The Reasoning effort value drops the single-line truncation style').not.toBe(
      ELLIPSIS
    )
    expect(
      effortMetrics.height,
      'The seven levels no longer fit one line and must wrap instead of being truncated'
    ).toBeGreaterThan(providerMetrics.height + SUBPIXEL_TOLERANCE)
    expectNotClipped(providerMetrics, 'The Provider value')
    expect(providerMetrics.textOverflow, 'The Provider value keeps its single-line truncation style').toBe(ELLIPSIS)
    expect(providerMetrics.height, 'The Provider row keeps its single line').toBeLessThanOrEqual(
      providerMetrics.lineHeight + SUBPIXEL_TOLERANCE
    )
    await screenshot('MP-187 detail card lists all seven reasoning effort levels')

    // Leave the selector as the next case expects it.
    await search.hover()
    await expect(card).toBeHidden()
    await page.keyboard.press('Escape')
    await expect(content).toBeHidden()
    bodyFailed = false
  } finally {
    // Best effort: a cleanup failure must not mask the original error, but fails a passing run.
    try {
      page = await app.mainWindow()
      if ((await page.getByRole('dialog').count()) > 0) await dismissTransientDialogs(page)
      if (uniqueModelId && providerId) {
        const status = await deleteModel(page, uniqueModelId)
        if (status !== 204 && status !== 404) throw new Error(`Removing ${uniqueModelId} failed: ${status}`)
        const remaining = (await readProviderModels(page, providerId)).filter(({ id }) => id === uniqueModelId)
        expect(remaining.map(({ id }) => id)).toEqual([])
      }
    } catch (restoreError) {
      if (!bodyFailed) throw restoreError
      await testInfo.attach('MP-187 cleanup after failure', {
        body: restoreError instanceof Error ? (restoreError.stack ?? restoreError.message) : String(restoreError),
        contentType: 'text/plain'
      })
    }
  }
}
