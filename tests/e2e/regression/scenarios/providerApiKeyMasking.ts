import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import type { ApiKeyEntry } from '@shared/data/types/provider'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { CUSTOM_CHAT_PROVIDER, ensureCustomChatProvider } from '../helpers/models'
import { closeOpenSettingsDrawer, openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const LIST_TITLE = en['settings.provider.api.key.list.title']
const API_KEY_LABEL = en['settings.provider.api_key.label']
const LABEL_PLACEHOLDER = en['settings.provider.api_key.label_placeholder']
const SHOW_KEY = en['settings.provider.api_key.show_key']
const HIDE_KEY = en['settings.provider.api_key.hide_key']
const ADD_KEY = en['settings.provider.api_setup.add_key']
const ENABLED_SUFFIX = en['settings.provider.api_key.enabled_suffix']
const EDIT = en['common.edit']
const SAVE = en['common.save']
const CANCEL = en['common.cancel']
/** The drawer's rendering of a key that `maskApiKey` cannot shorten. */
const BULLETS = '••••••••'
/** Typed with surrounding spaces: the draft keeps them, the saved value is trimmed. */
const LONG_KEY = {
  typed: '  sk-mp238-long-dummy-key-0001  ',
  value: 'sk-mp238-long-dummy-key-0001',
  label: 'MP-238 long'
}
/** At most 8 characters, so the list falls back to bullets instead of a partial mask. */
const SHORT_KEY = 'tiny-k9'

/** The text the key list shows for a saved key (`maskApiKey`, or bullets when it returns the key unchanged). */
function displayedKey(key: string): string {
  return key.length > 8 ? `${key.slice(0, 2)}****${key.slice(-4)}` : BULLETS
}

const detailShell = (page: Page) => page.getByTestId('provider-detail-shell').filter({ visible: true })
/** The drawer is a `PageSidePanel` whose accessible name joins the title and the help icon, so key on its slot. */
const drawer = (page: Page) =>
  page.locator('[data-slot="page-side-panel"][role="dialog"]').filter({ hasText: LIST_TITLE })
const keyInput = (page: Page) => drawer(page).getByRole('textbox', { name: API_KEY_LABEL, exact: true })
const labelInput = (page: Page) => drawer(page).getByPlaceholder(LABEL_PLACEHOLDER, { exact: true })
const showKeyButton = (page: Page) => drawer(page).getByRole('button', { name: SHOW_KEY, exact: true })
const hideKeyButton = (page: Page) => drawer(page).getByRole('button', { name: HIDE_KEY, exact: true })
const addKeyButton = (page: Page) => drawer(page).getByRole('button', { name: ADD_KEY, exact: true })
const saveButton = (page: Page) => drawer(page).getByRole('button', { name: SAVE, exact: true })
const cancelButton = (page: Page) => drawer(page).getByRole('button', { name: CANCEL, exact: true })
const tooltip = (page: Page, text: string) => page.getByRole('tooltip').filter({ hasText: text })
const summary = (page: Page, enabled: number, total: number) =>
  drawer(page).getByText(`${enabled} / ${total} ${ENABLED_SUFFIX}`, { exact: true })
/** The listed row of a saved key: the deepest element that holds both its masked value and the row actions. */
const displayRow = (page: Page, key: string) =>
  drawer(page)
    .locator('div')
    .filter({ has: page.getByText(displayedKey(key), { exact: true }) })
    .filter({ has: page.getByRole('button', { name: EDIT, exact: true }) })
    .last()

const dataApi = (page: Page, method: 'GET' | 'PUT', path: string, body?: unknown) =>
  page.evaluate(
    async ({ method, path, body }) => {
      const response = await window.api.dataApi.request({
        id: `mp238-${method.toLowerCase()}-${Date.now()}`,
        method,
        path,
        body
      })
      return { status: response.status, data: response.data }
    },
    { method, path, body }
  )

/** The saved API keys of one provider, in list order. */
async function readKeys(page: Page, providerId: string): Promise<ApiKeyEntry[]> {
  const { status, data } = await dataApi(page, 'GET', `/providers/${providerId}/api-keys`)
  if (status !== 200) throw new Error(`Could not read the API keys of provider ${providerId}: HTTP ${status}`)
  return (data as { keys: ApiKeyEntry[] }).keys
}

async function openProvider(page: Page, providerId: string): Promise<void> {
  const openKeyList = detailShell(page).getByRole('button', { name: LIST_TITLE, exact: true }).first()
  if (await openKeyList.isVisible().catch(() => false)) return
  await openSettingsSection(page, 'Model Provider')
  const item = page.getByTestId(`provider-list-item-${providerId}`)
  if (!(await item.isVisible().catch(() => false))) {
    await page.getByPlaceholder(en['settings.provider.search'], { exact: true }).fill(CUSTOM_CHAT_PROVIDER)
  }
  await item.click()
  await expect(page.getByRole('heading', { name: CUSTOM_CHAT_PROVIDER, exact: true, level: 1 })).toBeVisible()
  await expect(openKeyList).toBeVisible()
}

/** Hovers the visibility toggle and reads its tooltip; the pointer then leaves so the next hover reopens it. */
async function expectToggleTooltip(page: Page, label: string): Promise<void> {
  await drawer(page).getByRole('button', { name: label, exact: true }).hover()
  await expect(tooltip(page, label)).toBeVisible()
  await expect(tooltip(page, label)).toHaveText(label)
  await labelInput(page).hover()
  await expect(tooltip(page, label)).toBeHidden()
}

/**
 * MP-238 (PR #27872): Settings → Model Provider → API Key Management. Saved keys are listed masked (`maskApiKey`,
 * or bullets for a key it cannot shorten). A new key draft and an edited saved key start as a password field whose
 * only reveal path is the inline Show key / Hide key button (with a matching tooltip); the value itself does not
 * change while toggling, nothing is written before Save, and Save stores the trimmed key that then joins the list
 * masked.
 */
export async function providerApiKeyMasking(app: RegressionApp, mainWindow: Page, testInfo: TestInfo): Promise<void> {
  let page = mainWindow
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  let providerId: string | undefined
  let originalKeys: ApiKeyEntry[] | undefined
  let bodyFailed = true
  testInfo.annotations.push({
    type: 'coverage',
    description:
      'No model request is sent: the drawer only calls the provider API-key routes of DataApi (list and replace for ' +
      'cleanup). The password glyphs are Chromium rendering of type=password, so masking is asserted through the ' +
      'input type, the Show key / Hide key accessible name and the rendered text of the saved rows; the real ' +
      'Electron settings UI and persisted provider data are exercised.'
  })
  try {
    // Step 1: the shared custom provider and the keys it has saved.
    providerId = await ensureCustomChatProvider(app, page)
    const id = providerId
    originalKeys = await readKeys(page, id)
    expect(originalKeys.length, 'Setup: the custom provider must have a saved API key').toBeGreaterThan(0)
    const [saved] = originalKeys
    const savedMask = displayedKey(saved.key)
    expect(savedMask, 'Setup: the saved key must be long enough to be partially masked').not.toBe(saved.key)
    const enabledCount = (keys: ApiKeyEntry[]) => keys.filter(({ isEnabled }) => isEnabled).length

    // Step 2: the drawer lists saved keys masked, never as plain text.
    await openProvider(page, id)
    await detailShell(page).getByRole('button', { name: LIST_TITLE, exact: true }).first().click()
    await expect(drawer(page)).toBeVisible()
    await expect(drawer(page)).not.toContainText(saved.key)
    await expect(displayRow(page, saved.key)).toBeVisible()
    await expect(summary(page, enabledCount(originalKeys), originalKeys.length)).toBeVisible()
    await expect(keyInput(page), 'No draft is open before Add or Edit').toHaveCount(0)
    await screenshot('MP-238 saved keys listed masked')

    // Step 3: a new draft is a password field with a tooltip-labelled visibility toggle; typing keeps it masked.
    await addKeyButton(page).click()
    await expect(keyInput(page)).toHaveAttribute('type', 'password')
    await expect(keyInput(page)).toHaveValue('')
    await expect(labelInput(page)).toBeVisible()
    await expect(showKeyButton(page)).toBeVisible()
    await expect(hideKeyButton(page)).toHaveCount(0)
    await expectToggleTooltip(page, SHOW_KEY)
    await keyInput(page).fill(LONG_KEY.typed)
    await labelInput(page).fill(LONG_KEY.label)
    await expect(keyInput(page)).toHaveValue(LONG_KEY.typed)
    await expect(keyInput(page), 'Typing must keep the draft masked').toHaveAttribute('type', 'password')
    await screenshot('MP-238 new key draft masked while typing')

    // Step 4: Show key reveals the typed value; Hide key masks it again. Neither changes the value or saves it.
    await showKeyButton(page).click()
    await expect(keyInput(page)).toHaveAttribute('type', 'text')
    await expect(keyInput(page)).toHaveValue(LONG_KEY.typed)
    await expect(showKeyButton(page)).toHaveCount(0)
    await expect(hideKeyButton(page)).toBeVisible()
    await expectToggleTooltip(page, HIDE_KEY)
    await screenshot('MP-238 new key draft revealed')
    await hideKeyButton(page).click()
    await expect(keyInput(page)).toHaveAttribute('type', 'password')
    await expect(keyInput(page)).toHaveValue(LONG_KEY.typed)
    await expect(hideKeyButton(page)).toHaveCount(0)
    await expect(showKeyButton(page)).toBeVisible()
    expect(await readKeys(page, id), 'Toggling visibility must not write anything').toEqual(originalKeys)

    // Step 5: Save stores the trimmed key with its label, and the list shows it masked.
    await saveButton(page).click()
    await expect(keyInput(page)).toBeHidden()
    const afterLongKey = [
      ...originalKeys,
      { id: expect.any(String), key: LONG_KEY.value, label: LONG_KEY.label, isEnabled: true }
    ]
    await expect.poll(() => readKeys(page, id)).toEqual(afterLongKey)
    await expect(displayRow(page, LONG_KEY.value)).toBeVisible()
    await expect(drawer(page).getByText(LONG_KEY.label, { exact: true })).toBeVisible()
    await expect(drawer(page)).not.toContainText(LONG_KEY.value)
    await expect(summary(page, enabledCount(originalKeys) + 1, originalKeys.length + 1)).toBeVisible()
    await screenshot('MP-238 added key listed masked')

    // Step 6: the next draft starts masked again; a key maskApiKey cannot shorten is listed as bullets.
    await addKeyButton(page).click()
    await expect(keyInput(page)).toHaveAttribute('type', 'password')
    await expect(keyInput(page)).toHaveValue('')
    await expect(labelInput(page)).toHaveValue('')
    await expect(showKeyButton(page)).toBeVisible()
    await keyInput(page).fill(SHORT_KEY)
    await expect(keyInput(page)).toHaveAttribute('type', 'password')
    await saveButton(page).click()
    await expect(keyInput(page)).toBeHidden()
    const afterShortKey = [...afterLongKey, { id: expect.any(String), key: SHORT_KEY, isEnabled: true }]
    await expect.poll(() => readKeys(page, id)).toEqual(afterShortKey)
    await expect(displayRow(page, SHORT_KEY)).toBeVisible()
    await expect(drawer(page).getByText(BULLETS, { exact: true })).toBeVisible()
    await expect(drawer(page)).not.toContainText(SHORT_KEY)
    await expect(drawer(page)).not.toContainText(saved.key)

    // Step 7: an edited saved key is masked until the toggle reveals it; Cancel keeps the saved key as it was.
    await displayRow(page, saved.key).getByRole('button', { name: EDIT, exact: true }).click()
    await expect(keyInput(page)).toHaveAttribute('type', 'password')
    await expect(keyInput(page)).toHaveValue(saved.key)
    await expect(labelInput(page)).toHaveValue(saved.label ?? '')
    await expect(showKeyButton(page)).toBeVisible()
    await expect(hideKeyButton(page)).toHaveCount(0)
    await screenshot('MP-238 edited saved key masked by default')
    await showKeyButton(page).click()
    await expect(keyInput(page)).toHaveAttribute('type', 'text')
    await expect(keyInput(page)).toHaveValue(saved.key)
    await expect(hideKeyButton(page)).toBeVisible()
    await hideKeyButton(page).click()
    await expect(keyInput(page)).toHaveAttribute('type', 'password')
    await expect(keyInput(page)).toHaveValue(saved.key)
    await expect(showKeyButton(page)).toBeVisible()
    await cancelButton(page).click()
    await expect(keyInput(page)).toBeHidden()
    await expect(displayRow(page, saved.key)).toBeVisible()
    expect(await readKeys(page, id), 'Edit and Cancel must leave the saved keys untouched').toEqual(afterShortKey)

    // Step 8: closing the drawer leaves the provider page masking the key as well.
    await closeOpenSettingsDrawer(page)
    await expect(drawer(page)).toBeHidden()
    const pageKey = detailShell(page).getByRole('button', { name: LIST_TITLE, exact: true }).first()
    await expect(pageKey).toBeVisible()
    await expect(pageKey).not.toContainText(saved.key)
    await expect(pageKey).toContainText(savedMask)
    bodyFailed = false
  } finally {
    // Best effort: a cleanup failure must not mask the original error, but fails a passing run.
    try {
      page = await app.mainWindow()
      await closeOpenSettingsDrawer(page)
      if (providerId && originalKeys) {
        const id = providerId
        const keys = originalKeys
        const restored = await dataApi(page, 'PUT', `/providers/${id}/api-keys`, { keys })
        expect(restored.status, 'The custom provider keys must be restored').toBe(200)
        await expect.poll(() => readKeys(page, id)).toEqual(keys)
      }
    } catch (cleanupError) {
      if (!bodyFailed) throw cleanupError
      await testInfo.attach('MP-238 cleanup after failure', {
        body: cleanupError instanceof Error ? (cleanupError.stack ?? cleanupError.message) : String(cleanupError),
        contentType: 'text/plain'
      })
    }
  }
}
