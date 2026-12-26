import { writeFile } from 'node:fs/promises'

import type { Locator, Page, TestInfo } from '@playwright/test'

import type { BulkUpdateModelsDto } from '@shared/data/api/schemas/models'
import type { ENDPOINT_TYPE, Model, MODEL_CAPABILITY } from '@shared/data/types/model'

import { expect, test } from './fixtures/electron.fixture'
import { openSettings } from './utils/navigation'

const chatEndpoint = 'openai-chat-completions' satisfies typeof ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
const imageCapability = 'image-generation' satisfies typeof MODEL_CAPABILITY.IMAGE_GENERATION

async function bootstrap(page: Page) {
  const language = page.locator('[data-onboarding-language-select]').getByRole('combobox')
  const setUpLater = page.getByRole('button', { name: /^(Set up later|稍后设置)$/ })
  const sidebar = page.locator('#app-sidebar')
  const settingsNavigation = page.locator('[data-ui~="settings.navigation"]')
  const appReady = sidebar.or(settingsNavigation)
  await expect(language.or(setUpLater).or(appReady).filter({ visible: true }).first()).toBeVisible()

  if (await language.isVisible()) {
    await language.click()
    await page.getByRole('option', { name: 'English', exact: true }).click()
    await expect(language).toContainText('English')
  }
  if (await setUpLater.isVisible()) await setUpLater.click()
  await expect(appReady.filter({ visible: true }).first()).toBeVisible()
}

async function readModel(page: Page, providerId: string, modelId: string) {
  const result = await page.evaluate(
    (providerId) =>
      window.api.dataApi.request({
        id: 'model-purpose-read',
        method: 'GET',
        path: '/models',
        params: { providerId }
      }),
    providerId
  )
  expect(result.status).toBe(200)
  const model = (result.data as Model[]).find(({ id }) => id === `${providerId}::${modelId}`)
  if (!model) throw new Error(`Model ${modelId} missing from provider ${providerId}`)
  return model
}

async function addModel(page: Page, modelId: string) {
  await page.getByTestId('provider-model-list').getByRole('button', { name: 'Add model manually', exact: true }).click()
  const dialog = page.getByTestId('provider-settings-model-add-dialog')
  await dialog.getByRole('textbox', { name: 'Model ID', exact: true }).fill(modelId)
  await dialog.getByRole('button', { name: 'Add Model', exact: true }).click()
  await expect(dialog).toBeHidden()
}

async function openModelSettings(page: Page, modelId: string) {
  await page
    .getByTestId('provider-model-list')
    .getByRole('list')
    .locator('[data-index]')
    .filter({ has: page.getByText(modelId, { exact: true }) })
    .getByRole('button', { name: 'Settings', exact: true })
    .first()
    .click()
  const drawer = page.getByRole('dialog', { name: 'Edit Model', exact: true })
  await expect(drawer).toBeVisible()
  const moreSettings = drawer.getByTestId('provider-settings-model-more-settings')
  if (!(await moreSettings.isVisible())) {
    await drawer.getByRole('button', { name: 'More Settings', exact: true }).click()
  }
  await expect(moreSettings).toBeVisible()
  return drawer
}

async function capture(page: Page, testInfo: TestInfo, name: string, firstButton: Locator, ...buttons: Locator[]) {
  for (const button of buttons) await button.scrollIntoViewIfNeeded()
  await firstButton.scrollIntoViewIfNeeded()
  await expect(firstButton).toBeVisible()
  const path = testInfo.outputPath(`${name}.png`)
  await page.screenshot({ path, animations: 'disabled' })
  await testInfo.attach(name, { path, contentType: 'image/png' })
}

async function attachReadback(testInfo: TestInfo, name: string, evidence: object) {
  const path = testInfo.outputPath(`${name}.json`)
  await writeFile(path, JSON.stringify(evidence, null, 2) + '\n')
  await testInfo.attach(name, { path, contentType: 'application/json' })
}

test('custom chat models prevent incompatible image classification and can repair historical rows', async ({
  mainWindow: page
}, testInfo) => {
  await bootstrap(page)
  await openSettings(page)
  const settings = page.locator('[data-ui~="settings.view"]:visible')
  const settingsNavigation = settings.locator('[data-ui~="settings.navigation"]')
  const modelProvider = settingsNavigation.getByRole('button', { name: 'Model Provider', exact: true })
  await modelProvider.click()

  const providerName = 'Model Purpose Smoke Provider'
  await settings.getByRole('button', { name: 'Add Provider', exact: true }).click()
  const providerEditor = page.getByTestId('provider-editor-dialog')
  await providerEditor.getByPlaceholder('Example: OpenAI', { exact: true }).fill(providerName)
  const apiKey = providerEditor.getByLabel('API Key', { exact: true })
  await expect(apiKey).toHaveAttribute('type', 'password')
  await apiKey.fill('smoke-placeholder')
  await providerEditor.getByRole('textbox', { name: 'OpenAI', exact: true }).fill('http://127.0.0.1:9/v1')
  await providerEditor.getByRole('textbox', { name: 'Anthropic', exact: true }).fill('http://127.0.0.1:9')
  await providerEditor.getByRole('button', { name: 'Add', exact: true }).click()
  const skip = page
    .getByRole('dialog', { name: `${providerName} · Choose models`, exact: true })
    .getByRole('button', { name: 'Skip', exact: true })
  await skip.click()
  await expect(skip).toBeHidden()

  const providerItem = settings
    .locator('[data-testid^="provider-list-item-"][data-selected="true"]')
    .filter({ has: page.getByText(providerName, { exact: true }) })
  const providerId = (await providerItem.getAttribute('data-testid'))?.slice('provider-list-item-'.length)
  if (!providerId) throw new Error('Custom provider ID is unavailable')
  const detail = settings.getByTestId('provider-detail-shell')
  const providerHeading = detail.getByRole('heading', { name: providerName, exact: true, level: 1 })
  await expect(providerHeading).toBeVisible()
  const enabled = detail.getByRole('switch').last()
  if (!(await enabled.isChecked())) await enabled.click()
  await expect(enabled).toBeChecked()

  await test.step('Keep a manually added chat model routable after editing its classification', async () => {
    const modelId = 'purpose-chat-smoke'
    await addModel(page, modelId)
    const before = await readModel(page, providerId, modelId)
    expect(before.endpointTypes).toEqual([chatEndpoint])

    const drawer = await openModelSettings(page, modelId)
    const image = drawer.getByRole('button', { name: 'Image', exact: true })
    const reasoning = drawer.getByRole('button', { name: 'Reasoning', exact: true })
    await expect(image).toBeDisabled()
    await expect(image).toHaveAttribute('aria-pressed', 'false')
    await expect(reasoning).toHaveAttribute('aria-pressed', 'false')
    await reasoning.click()
    await expect(reasoning).toHaveAttribute('aria-pressed', 'true')
    await capture(page, testInfo, 'after-more-settings', image, reasoning)

    await expect.poll(async () => (await readModel(page, providerId, modelId)).capabilities).toContain('reasoning')
    const model = await readModel(page, providerId, modelId)
    expect(model.capabilities).not.toContain(imageCapability)
    expect(model.endpointTypes).toEqual(before.endpointTypes)
    await attachReadback(testInfo, 'after-more-settings-readback', { model })
    await drawer.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(drawer).toBeHidden()
  })

  await test.step('Repair a historical image capability on a chat endpoint', async () => {
    const modelId = 'purpose-historical-smoke'
    await addModel(page, modelId)
    const updated = await page.evaluate(
      (body) =>
        window.api.dataApi.request({
          id: 'model-purpose-seed-historical',
          method: 'PATCH',
          path: '/models',
          body
        }),
      [
        {
          uniqueModelId: `${providerId}::${modelId}`,
          patch: { capabilities: [imageCapability], endpointTypes: [chatEndpoint] }
        }
      ] satisfies BulkUpdateModelsDto
    )
    expect(updated.status, JSON.stringify(updated)).toBe(200)

    const broken = await readModel(page, providerId, modelId)
    expect(broken.capabilities).toEqual([imageCapability])
    expect(broken.endpointTypes).toEqual([chatEndpoint])
    await attachReadback(testInfo, 'broken-row-open-readback', broken)

    // The direct DataApi patch leaves the renderer's model list stale until reload.
    await page.reload()
    await bootstrap(page)
    if (!(await settingsNavigation.isVisible())) await openSettings(page)
    if (!(await providerHeading.isVisible())) await modelProvider.click()
    const reloadedProvider = settings.getByTestId(`provider-list-item-${providerId}`)
    if ((await reloadedProvider.getAttribute('data-selected')) !== 'true') await reloadedProvider.click()
    await expect(providerHeading).toBeVisible()

    const drawer = await openModelSettings(page, modelId)
    const image = drawer.getByRole('button', { name: 'Image', exact: true })
    const text = drawer.getByRole('button', { name: 'Text', exact: true })
    await expect(drawer.getByRole('radio', { name: "Chat Use the provider's text API", exact: true })).toBeChecked()
    await expect(image).toBeDisabled()
    await expect(image).toHaveAttribute('aria-pressed', 'true')
    await capture(page, testInfo, 'broken-row-open', image)

    await text.click()
    await expect(text).toHaveAttribute('aria-pressed', 'true')
    await expect
      .poll(async () => (await readModel(page, providerId, modelId)).capabilities ?? [])
      .not.toContain(imageCapability)
    const repaired = await readModel(page, providerId, modelId)
    expect(repaired.capabilities).not.toContain(imageCapability)
    expect(repaired.endpointTypes).toEqual([chatEndpoint])
    await expect(image).toBeDisabled()
    await expect(image).toHaveAttribute('aria-pressed', 'false')
    await capture(page, testInfo, 'broken-row-repaired', text, image)
    await attachReadback(testInfo, 'broken-row-repaired-readback', repaired)

    await drawer.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(drawer).toBeHidden()
    const reopened = await openModelSettings(page, modelId)
    const reopenedText = reopened.getByRole('button', { name: 'Text', exact: true })
    await expect(reopenedText).toHaveAttribute('aria-pressed', 'true')
    await capture(page, testInfo, 'broken-row-reopen', reopenedText)
  })
})
