import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'
import { escapeRegExp } from 'es-toolkit'

import { AssistantSchema } from '@shared/data/types/assistant'
import { createUniqueModelId, type Model } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer, type MockChatRequest } from '../../../helpers/http/mockChatServer'
import { selectChatModel, sendChatMarker } from '../helpers/chat'
import { dismissOnboarding, selectSidebarApp } from '../helpers/navigation'
import { closeOpenSettingsDrawer, closeSettings, openSettingsSection } from '../helpers/settings'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'
import { prepareScenario } from '../setup'

const DEEPSEEK_PROVIDER_ID = 'deepseek'
const DEEPSEEK_FLASH_MODEL_ID = 'deepseek-v4-flash'
const CHECK_FAILURE_MARKER = 'MP03_UPSTREAM_REJECTED'
const CHAT_MARKER = 'MP03_QA_PROVIDER_REPLY'

const providerItem = (page: Page, id: string) => page.locator(`[data-testid="provider-list-item-${id}"]`)
const detailShell = (page: Page) => page.locator('[data-testid="provider-detail-shell"]:visible')

/** The selected provider's h1, matched on its rendered name: an official preset wraps the name in a link whose
 * accessible name appends " · Official Website" (ProviderHeader.tsx), so the role name alone is not stable. */
const providerHeading = (page: Page, name: string) =>
  detailShell(page)
    .getByRole('heading', { level: 1 })
    .filter({ hasText: new RegExp(`^\\s*${escapeRegExp(name)}\\s*$`) })

function modelRow(page: Page, ...modelNames: string[]): Locator {
  return page
    .getByTestId('provider-model-list')
    .locator('div.group')
    .filter({ has: page.locator(modelNames.map((name) => `span[title="${name}"]`).join(', ')) })
}

async function selectProvider(page: Page, id: string, name: string): Promise<void> {
  await openSettingsSection(page, 'Model Provider')
  const item = providerItem(page, id)
  if (!(await item.isVisible().catch(() => false))) {
    const search = page.getByPlaceholder('Search Providers...', { exact: true })
    await search.fill(name)
  }
  await expect(item).toBeVisible()
  const heading = providerHeading(page, name)
  if (!(await heading.isVisible().catch(() => false))) {
    await item.click()
  }
  await expect(heading).toBeVisible()
}

/** Opens the model edit drawer with its pricing section revealed. */
async function openPricingDrawer(page: Page, modelName: string): Promise<Locator> {
  await modelRow(page, modelName).getByRole('button', { name: 'Settings', exact: true }).click()
  const drawer = page.getByRole('dialog', { name: 'Edit Model', exact: true })
  await expect(drawer).toBeVisible()
  const more = drawer.getByTestId('provider-settings-model-more-settings')
  if (!(await more.isVisible().catch(() => false))) {
    await drawer.getByRole('button', { name: 'More Settings', exact: true }).click()
  }
  await expect(more).toBeVisible()
  return drawer
}

async function selectPriceUnit(page: Page, drawer: Locator, option: 'Image' | 'M Tokens'): Promise<void> {
  await drawer.getByRole('combobox', { name: 'Price unit', exact: true }).click()
  await page.getByRole('option', { name: option, exact: true }).click()
  await expect(drawer.getByRole('combobox', { name: 'Price unit', exact: true })).toContainText(option)
}

/** Cost calculation drawer locators. Built per call: a locator keeps the page it was created from,
 * and a restart closes that page, so the pre-restart locators cannot be reused afterwards. */
function billingDrawer(page: Page) {
  const billing = page.getByRole('dialog', { name: /Cost calculation/ })
  const preview = billing.getByRole('region', { name: 'Unit price preview', exact: true })
  return {
    billing,
    multiplier: billing.getByRole('spinbutton', { name: 'Default multiplier', exact: true }),
    preview,
    previewRow: preview.getByRole('table').first().getByRole('row').filter({ hasText: '00:00–24:00' })
  }
}

export async function providerLifecycle(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode')
  }))
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback OpenAI-compatible provider serves the model list, verification probes, model checks and chat replies; real Electron UI, IPC and persisted data. Does not validate external model quality.'
  })
  const now = new Date()
  const date = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
  const providerName = `QA-${date} MP-03`
  const apiKey = 'sk-mp03-qa-provider-secret-0001'
  const assistantName = app.resourceName('Provider lifecycle')
  const deepseekModelId = createUniqueModelId(DEEPSEEK_PROVIDER_ID, DEEPSEEK_FLASH_MODEL_ID)
  let providerId: string | undefined
  let assistantId: string | undefined
  let deepseekModelCreated = false
  let deepseekBefore: { isEnabled: boolean } | null = null

  const readModel = (uniqueModelId: string) =>
    page.evaluate(async (id) => {
      const response = await window.api.dataApi.request({
        id: `mp03-read-model-${Date.now()}`,
        method: 'GET',
        path: `/models/${id}`
      })
      return response.status === 200 ? (response.data as Model) : null
    }, uniqueModelId)

  const readProvider = (id: string) =>
    page.evaluate(async (providerId) => {
      const response = await window.api.dataApi.request({
        id: `mp03-read-provider-${Date.now()}`,
        method: 'GET',
        path: `/providers/${providerId}`
      })
      return response.status === 200
        ? (response.data as { isEnabled: boolean; settings?: { billing?: { defaultMultiplier?: number } | null } })
        : null
    }, id)

  /** The model list, check dialog and pricing drawer show the persisted display name, never the raw id. */
  const readModelName = async (uniqueModelId: string) => {
    const name = (await readModel(uniqueModelId))?.name
    if (!name) throw new Error(`Model ${uniqueModelId} has no persisted display name yet`)
    return name
  }

  /** Answers the next loopback chat request; the caller drives the UI that sends it. */
  const answerNext = async (handle: (request: MockChatRequest) => void) =>
    (async () => {
      const request = await server.nextRequest()
      expect(request.body.model).toBe(server.modelId)
      handle(request)
    })()

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({ 'topic.naming.enabled': false, 'menu.presentation_mode': 'cherry' })
    )

    // Step 1–2: add the provider through the real form and confirm the list and masked key.
    await openSettingsSection(page, 'Model Provider')
    await page.getByRole('button', { name: 'Add Provider', exact: true }).click()
    const editor = page.getByTestId('provider-editor-dialog')
    await expect(editor).toBeVisible()
    await editor.getByPlaceholder('Example: OpenAI', { exact: true }).fill(providerName)
    const apiKeyInput = editor.getByRole('textbox', { name: 'API Key', exact: true })
    await expect(apiKeyInput).toHaveAttribute('type', 'password')
    await apiKeyInput.fill(apiKey)
    await editor.getByRole('textbox', { name: 'OpenAI', exact: true }).fill(server.baseUrl)
    await editor.getByRole('button', { name: 'Add', exact: true }).click()
    await expect(editor).toBeHidden()

    const createdItem = page.locator('[data-testid^="provider-list-item-"]').filter({ hasText: providerName }).first()
    await expect(createdItem).toBeVisible()
    const itemTestId = await createdItem.getAttribute('data-testid')
    const prefix = 'provider-list-item-'
    if (!itemTestId?.startsWith(prefix)) throw new Error('QA provider ID is unavailable')
    providerId = itemTestId.slice(prefix.length)
    const modelId = createUniqueModelId(providerId, server.modelId)
    const provider = await readProvider(providerId)
    expect(provider, 'The new provider must be persisted before setup').not.toBeNull()

    // Step 3: the setup dialog's name is "<provider> · <step title>" and the title changes from
    // "Choose models" to "Verify and enable" once the models are added, so key on the provider name only.
    const setup = page.getByRole('dialog', { name: providerName })
    await expect(setup).toBeVisible()
    // The checkbox is named after the prettified display name ("Mock Chat"), so key the row on the
    // screen-reader raw id the product keeps next to it instead of the display name.
    const selectModel = setup.locator('label').filter({ hasText: server.modelId }).getByRole('checkbox')
    await expect(selectModel).toBeVisible()
    await selectModel.click()
    await expect(selectModel).toHaveAttribute('aria-checked', 'true')
    await Promise.all([
      setup.getByRole('button', { name: 'Add selected models', exact: true }).click(),
      answerNext((request) => {
        expect(request.body.messages).toEqual(
          expect.arrayContaining([expect.objectContaining({ role: 'user', content: 'hi' })])
        )
        request.complete('OK')
      })
    ])
    await expect(setup.getByRole('button', { name: 'Done', exact: true })).toBeVisible({ timeout: 30_000 })
    await setup.getByRole('button', { name: 'Done', exact: true }).click()
    await expect(setup).toBeHidden()
    // The product prettifies the raw id into the display name ("Mock Chat") before persisting it.
    const modelName = await readModelName(modelId)
    await expect(modelRow(page, modelName)).toBeVisible()
    const enabledSwitch = detailShell(page).getByRole('switch').first()
    await expect(enabledSwitch).toHaveAttribute('aria-checked', 'true')
    const keyManagement = detailShell(page).getByRole('button', { name: 'API Key Management', exact: true }).first()
    await expect(keyManagement).toBeVisible()
    await expect(keyManagement).not.toContainText(apiKey)
    await expect(keyManagement).toContainText(`${apiKey.slice(0, 2)}****${apiKey.slice(-4)}`)
    await screenshot('MP-03 QA provider added with a masked key and verified model')

    // Model Check must report both a failure reason and a success through real requests.
    await detailShell(page).getByRole('button', { name: 'Model Check', exact: true }).click()
    const check = page.getByRole('dialog', { name: 'Select the model to use for detection', exact: true })
    await expect(check).toBeVisible()
    // The model picker is the ui Combobox trigger: a button whose accessible name joins the
    // "Select Model" label and the selected value, so key on the label prefix and read the value.
    const checkModel = check.getByRole('button', { name: /^Select Model\b/ })
    await expect(checkModel).toContainText(modelName)
    await Promise.all([
      check.getByRole('button', { name: 'Start', exact: true }).click(),
      answerNext((request) => request.fail(`${CHECK_FAILURE_MARKER}: the mock upstream rejected this probe`))
    ])
    const failure = check.getByRole('button', { name: /^Connection failed: / })
    await expect(failure).toBeVisible()
    await expect(failure).toContainText(CHECK_FAILURE_MARKER)
    await expect(check.getByRole('button', { name: 'Start', exact: true })).toBeEnabled()
    await screenshot('MP-03 model check reports the failure reason')
    await Promise.all([
      check.getByRole('button', { name: 'Start', exact: true }).click(),
      answerNext((request) => request.complete('OK'))
    ])
    await expect(page.getByText('Connection successful', { exact: true })).toBeVisible()
    await expect(failure).toBeHidden()
    // A passed single-model check closes this dialog itself (ModelListHealthProvider.startSingleModelCheck),
    // so no Cancel is left to click; assert the product's own close instead.
    await expect(check).toBeHidden()
    await closeSettings(page)

    // Step 4: a new conversation uses the enabled model and receives a real loopback reply.
    const assistant = await page.evaluate(
      (name) =>
        window.api.dataApi.request({ id: 'mp03-assistant', method: 'POST', path: '/assistants', body: { name } }),
      assistantName
    )
    expect(assistant.status).toBe(201)
    assistantId = AssistantSchema.parse(assistant.data).id
    await page.reload()
    await prepareScenario(page)
    const startNewChat = async () => {
      await selectSidebarApp(page, 'Chat')
      const chat = page.locator('[data-ui~="chat.view"]:visible')
      const group = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
      await revealVirtualized(page, chat.locator('[data-virtual-scrolling]').first(), group)
      await group.hover()
      await group.getByRole('button', { name: 'New Chat', exact: true }).click()
    }
    await startNewChat()
    await selectChatModel(page, server.modelId, providerId)
    const prompt = 'Prove the QA provider answers from its configured endpoint.'
    await Promise.all([
      sendChatMarker(page, prompt, CHAT_MARKER),
      answerNext((request) => {
        expect(request.body.messages).toEqual(
          expect.arrayContaining([expect.objectContaining({ role: 'user', content: prompt })])
        )
        request.complete(CHAT_MARKER)
      })
    ])
    await screenshot('MP-03 QA provider model answers in a new conversation')

    // Step 6 (token tier): priced tokens are required before the billing preview can follow a multiplier.
    await selectProvider(page, providerId, providerName)
    let drawer = await openPricingDrawer(page, modelName)
    await drawer.getByLabel('Input Price', { exact: true }).fill('2')
    await drawer.getByLabel('Input Price', { exact: true }).blur()
    await drawer.getByLabel('Output Price', { exact: true }).fill('4')
    await drawer.getByLabel('Output Price', { exact: true }).blur()
    await expect
      .poll(async () => (await readModel(modelId))?.pricing)
      .toMatchObject({ input: { perMillionTokens: 2 }, output: { perMillionTokens: 4 } })
    await closeOpenSettingsDrawer(page)

    // Step 5: the default multiplier drives the unit price preview; invalid input is rejected.
    await detailShell(page).getByRole('button', { name: 'Cost calculation', exact: true }).click()
    const { billing, multiplier, preview, previewRow } = billingDrawer(page)
    await expect(billing).toBeVisible()
    await expect(multiplier).toHaveValue('1')
    await expect(previewRow.getByRole('cell').nth(1)).toHaveText('2')
    await expect(previewRow.getByRole('cell').nth(2)).toHaveText('4')
    await multiplier.fill('1.2')
    await expect(previewRow.getByRole('cell').nth(1)).toHaveText('2.4')
    await expect(previewRow.getByRole('cell').nth(2)).toHaveText('4.8')
    await expect(multiplier).toHaveValue('1.2')
    await screenshot('MP-03 unit price preview follows the default multiplier')
    await billing.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(billing).toBeHidden()
    expect((await readProvider(providerId))?.settings?.billing?.defaultMultiplier).toBe(1.2)

    await detailShell(page).getByRole('button', { name: 'Cost calculation', exact: true }).click()
    await expect(billing).toBeVisible()
    await expect(multiplier).toHaveValue('1.2')
    await expect(previewRow.getByRole('cell').nth(1)).toHaveText('2.4')
    await multiplier.fill('-1')
    await expect(multiplier).toHaveAttribute('aria-invalid', 'true')
    await expect(billing.getByRole('alert').filter({ hasText: 'Enter a valid value.' })).toBeVisible()
    await expect(billing.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
    await expect(preview).toBeHidden()
    await multiplier.fill('1.2')
    await expect(billing.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
    await billing.getByRole('switch', { name: 'Time-based pricing', exact: true }).click()
    const addPeriod = billing.getByRole('button', { name: 'Add period', exact: true })
    await addPeriod.click()
    await addPeriod.click()
    const periods = billing.getByRole('region', { name: /^00:00–24:00$/ })
    await expect(periods).toHaveCount(2)
    await expect(periods.last().getByRole('alert')).toHaveText('Periods must not overlap.')
    await expect(billing.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
    await expect(preview).toBeHidden()
    await screenshot('MP-03 overlapping pricing periods are rejected')
    await periods.last().getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(periods).toHaveCount(1)
    await expect(billing.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
    await billing.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(billing).toBeHidden()
    expect((await readProvider(providerId))?.settings?.billing?.defaultMultiplier).toBe(1.2)

    // Step 6 (image tier): both tiers survive reopening; blank, 0 and negative prices keep their contract.
    drawer = await openPricingDrawer(page, modelName)
    await expect(drawer.getByRole('combobox', { name: 'Price unit', exact: true })).toContainText('M Tokens')
    await selectPriceUnit(page, drawer, 'Image')
    const imagePrice = drawer.getByLabel('Image price', { exact: true })
    await imagePrice.fill('0.04')
    await imagePrice.blur()
    await expect
      .poll(async () => (await readModel(modelId))?.pricing?.perImage)
      .toMatchObject({ price: 0.04, unit: 'image' })
    await closeOpenSettingsDrawer(page)

    drawer = await openPricingDrawer(page, modelName)
    await expect(drawer.getByRole('combobox', { name: 'Price unit', exact: true })).toContainText('Image')
    await expect(imagePrice).toHaveValue('0.04')
    await selectPriceUnit(page, drawer, 'M Tokens')
    await expect(drawer.getByLabel('Input Price', { exact: true })).toHaveValue('2')
    await expect(drawer.getByLabel('Output Price', { exact: true })).toHaveValue('4')
    await screenshot('MP-03 token and image tiers both kept after reopening the drawer')

    const imageHelp = drawer.locator('#model-image-price-help')
    await selectPriceUnit(page, drawer, 'Image')
    await imagePrice.fill('')
    await imagePrice.blur()
    await expect.poll(async () => (await readModel(modelId))?.pricing?.perImage).toBeUndefined()
    await expect(imageHelp).toHaveText(/Leave blank for an unknown price/)
    await closeOpenSettingsDrawer(page)

    // A blank image price is unknown: reopening offers the token tier and no image price until one is entered.
    drawer = await openPricingDrawer(page, modelName)
    await expect(drawer.getByRole('combobox', { name: 'Price unit', exact: true })).toContainText('M Tokens')
    await selectPriceUnit(page, drawer, 'Image')
    await expect(imagePrice).toHaveValue('')
    await imagePrice.fill('0')
    await imagePrice.blur()
    await expect.poll(async () => (await readModel(modelId))?.pricing?.perImage?.price).toBe(0)
    await imagePrice.fill('-1')
    await imagePrice.blur()
    await expect(imageHelp).toHaveText('Enter a price greater than or equal to 0.')
    await expect(imagePrice).toHaveAttribute('aria-invalid', 'true')
    expect((await readModel(modelId))?.pricing?.perImage?.price, 'A negative price must not be saved').toBe(0)
    await screenshot('MP-03 negative image price is rejected')
    await imagePrice.fill('0.04')
    await imagePrice.blur()
    await expect(imagePrice).toHaveAttribute('aria-invalid', 'false')
    await expect.poll(async () => (await readModel(modelId))?.pricing?.perImage?.price).toBe(0.04)
    await closeOpenSettingsDrawer(page)

    // Step 7: the official DeepSeek catalog still offers V4 Flash with an Off thinking level.
    const existingFlash = await readModel(deepseekModelId)
    deepseekBefore = await readProvider(DEEPSEEK_PROVIDER_ID)
    if (!existingFlash) {
      await selectProvider(page, DEEPSEEK_PROVIDER_ID, 'DeepSeek')
      await detailShell(page).getByRole('button', { name: 'Add model manually', exact: true }).click()
      const addModel = page.getByRole('dialog', { name: 'Add Model', exact: true })
      await addModel.getByRole('textbox', { name: 'Model ID', exact: true }).fill(DEEPSEEK_FLASH_MODEL_ID)
      await addModel.getByRole('button', { name: 'Add Model', exact: true }).click()
      await expect(addModel).toBeHidden()
      deepseekModelCreated = true
    }
    const flash = await readModel(deepseekModelId)
    expect(flash, 'The official DeepSeek provider must list deepseek-v4-flash').not.toBeNull()
    expect(flash).toMatchObject({
      presetModelId: DEEPSEEK_FLASH_MODEL_ID,
      reasoning: { selectableEfforts: expect.arrayContaining(['none']) }
    })
    await selectProvider(page, DEEPSEEK_PROVIDER_ID, 'DeepSeek')
    await expect(modelRow(page, DEEPSEEK_FLASH_MODEL_ID, 'DeepSeek V4 Flash')).toBeVisible()
    const deepseekSwitch = detailShell(page).getByRole('switch').first()
    if ((await deepseekSwitch.getAttribute('aria-checked')) !== 'true') await deepseekSwitch.click()
    await expect(deepseekSwitch).toHaveAttribute('aria-checked', 'true')
    await closeSettings(page)

    await startNewChat()
    await selectChatModel(page, DEEPSEEK_FLASH_MODEL_ID, DEEPSEEK_PROVIDER_ID)
    const composer = page.locator('[data-ui~="chat.composer"]:visible').first()
    const speed = composer.getByRole('button', { name: 'Response settings', exact: true })
    await speed.click()
    const off = page
      .getByRole('button', { name: /^Off( Default)?$/ })
      .or(page.getByRole('radio', { name: /^Off( Default)?$/ }))
      .last()
    await expect(off).toBeVisible()
    await off.click()
    await expect
      .poll(async () => (await off.getAttribute('aria-pressed')) ?? (await off.getAttribute('aria-checked')) ?? '')
      .toBe('true')
    await expect(speed).toContainText('Off')
    await screenshot('MP-03 DeepSeek V4 Flash thinking level set to Off')
    await page.keyboard.press('Escape')
    await expect(off).toBeHidden()
    testInfo.annotations.push({
      type: 'uncovered',
      description:
        'Step 7 real DeepSeek reply: CI runners have no DeepSeek API key or outbound network, so the official provider cannot answer. The Off wire payload is covered by tests/e2e/smoke/minimaxDeepSeekFlashOff.test.ts.'
    })

    // Step 8: restart and confirm the provider, enabled model, multiplier and image price survived.
    page = await app.restart('authenticated')
    await dismissOnboarding(page)
    await selectProvider(page, providerId, providerName)
    await expect(modelRow(page, modelName)).toBeVisible()
    expect(await readModel(modelId)).toMatchObject({
      isEnabled: true,
      pricing: {
        input: { perMillionTokens: 2 },
        output: { perMillionTokens: 4 },
        perImage: { price: 0.04, unit: 'image' }
      }
    })
    await expect(detailShell(page).getByRole('switch').first()).toHaveAttribute('aria-checked', 'true')
    await detailShell(page).getByRole('button', { name: 'Cost calculation', exact: true }).click()
    const { billing: persistedBilling, multiplier: persistedMultiplier, previewRow: persistedRow } = billingDrawer(page)
    await expect(persistedBilling).toBeVisible()
    await expect(persistedMultiplier).toHaveValue('1.2')
    await expect(persistedRow.getByRole('cell').nth(1)).toHaveText('2.4')
    await persistedBilling.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(persistedBilling).toBeHidden()
    drawer = await openPricingDrawer(page, modelName)
    await expect(drawer.getByRole('combobox', { name: 'Price unit', exact: true })).toContainText('Image')
    await expect(drawer.getByLabel('Image price', { exact: true })).toHaveValue('0.04')
    await closeOpenSettingsDrawer(page)
    await screenshot('MP-03 provider, model, multiplier and image price persisted after restart')

    // Deleting the provider removes it and its model from the picker.
    await providerItem(page, providerId).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
    const confirmation = page.getByRole('dialog', { name: 'Delete Provider', exact: true })
    await expect(confirmation).toContainText('Are you sure you want to delete this provider?')
    await confirmation.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(confirmation).toBeHidden()
    await expect(providerItem(page, providerId)).toHaveCount(0)
    expect(await readProvider(providerId)).toBeNull()
    expect(await readModel(modelId)).toBeNull()
    await closeSettings(page)
    await selectSidebarApp(page, 'Chat')
    await page.getByRole('button', { name: 'Selected models', exact: true }).click()
    const selector = page.locator('[data-testid="model-selector-content"]:visible').last()
    await page.getByTestId('model-selector-search').last().fill(server.modelId)
    await expect(selector.locator(`[data-testid="model-selector-item-${modelId}"]`)).toHaveCount(0)
    await page.keyboard.press('Escape')
    await screenshot('MP-03 deleted provider model is absent from the model picker')
  } finally {
    await server.close()
    await page.evaluate(
      async ({ assistantId, providerId, deepseekModelId, deepseekModelCreated, deepseekBefore, preferences }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': preferences.namingEnabled,
          'menu.presentation_mode': preferences.menuMode
        })
        if (assistantId) {
          const removed = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
            assistantId,
            deleteTopics: true
          })) as IpcResult<{ deleted: boolean }>
          if (!removed.ok || !removed.data.deleted) throw new Error('cleanup left the case assistant in the trash')
        }
        if (deepseekModelCreated) {
          const model = await window.api.dataApi.request({
            id: 'mp03-cleanup-deepseek-model',
            method: 'DELETE',
            path: `/models/${deepseekModelId}`
          })
          if (model.status !== 204 && model.status !== 404)
            throw new Error(`cleanup could not remove the DeepSeek probe model: ${model.status}`)
        }
        if (deepseekModelCreated || deepseekBefore !== null) {
          const restored = await window.api.dataApi.request({
            id: 'mp03-cleanup-deepseek-provider',
            method: 'PATCH',
            path: `/providers/deepseek`,
            body: { isEnabled: deepseekBefore?.isEnabled ?? false }
          })
          if (restored.status !== 200) throw new Error(`cleanup could not restore DeepSeek: ${restored.status}`)
        }
        if (providerId) {
          const removed = await window.api.dataApi.request({
            id: 'mp03-cleanup-provider',
            method: 'DELETE',
            path: `/providers/${providerId}`
          })
          if (removed.status !== 204 && removed.status !== 404)
            throw new Error(`cleanup could not remove the QA provider: ${removed.status}`)
        }
      },
      { assistantId, providerId, deepseekModelId, deepseekModelCreated, deepseekBefore, preferences }
    )
  }
}
