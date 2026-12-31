import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { CUSTOM_CHAT_PROVIDER, ensureCustomChatProvider } from '../helpers/models'
import { closeOpenSettingsDrawer, openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const PRIMARY = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
const SECONDARY = ENDPOINT_TYPE.ANTHROPIC_MESSAGES

const DEFAULT_CHAT = en['settings.provider.create_custom.endpoint_fields.default_chat']
const SET_DEFAULT_CHAT = en['settings.provider.create_custom.endpoint_fields.set_default_chat']
const REQUEST_CONFIGURATION = en['settings.provider.request_configuration']
const REQUEST_CONFIGURATION_TOOLTIP = en['settings.provider.request_configuration_tooltip']
const ANTHROPIC_LABEL = en['settings.provider.more_endpoints.anthropic']
const SAVED_TOAST = en['message.save.success.title']

/** A case-owned account-managed (GCP IAM) provider: its configured endpoints carry no user-entered host. */
const IAM_PROVIDER_ID = 'mp232-vertex-iam'
const IAM_PROVIDER_NAME = 'MP-232 Vertex IAM'

type ProviderState = Pick<Provider, 'defaultChatEndpoint' | 'endpointConfigs'>

const dataApi = (page: Page, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) =>
  page.evaluate(
    async ({ method, path, body }) => {
      const response = await window.api.dataApi.request({
        id: `mp232-${method.toLowerCase()}-${Date.now()}`,
        method,
        path,
        body
      })
      return { status: response.status, data: response.data }
    },
    { method, path, body }
  )

/** The persisted default chat endpoint and endpoint configs of one provider. */
async function readProviderState(page: Page, providerId: string): Promise<ProviderState> {
  const { status, data } = await dataApi(page, 'GET', `/providers/${providerId}`)
  if (status !== 200) throw new Error(`Could not read provider ${providerId}: HTTP ${status}`)
  const { defaultChatEndpoint, endpointConfigs } = data as Provider
  return { defaultChatEndpoint, endpointConfigs }
}

const detailShell = (page: Page) => page.getByTestId('provider-detail-shell').filter({ visible: true })
const requestConfigurationButton = (page: Page) =>
  detailShell(page)
    .locator('#setting-provider-api-host')
    .getByRole('button', { name: REQUEST_CONFIGURATION_TOOLTIP, exact: true })
const requestConfiguration = (page: Page) => page.getByRole('dialog', { name: REQUEST_CONFIGURATION, exact: true })
const endpointLabel = (page: Page, type: EndpointType) =>
  requestConfiguration(page).locator(`label[for="provider-request-config-endpoint-${type}"]`)
const endpointInput = (page: Page, type: EndpointType) =>
  requestConfiguration(page).locator(`#provider-request-config-endpoint-${type}`)
/** The label row above an endpoint input carries either the Default badge or the Set as default button. */
const endpointHeader = (page: Page, type: EndpointType) => endpointLabel(page, type).locator('xpath=..')
const setDefaultButton = (page: Page, type: EndpointType) =>
  endpointHeader(page, type).getByRole('button', { name: SET_DEFAULT_CHAT, exact: true })
const defaultBadge = (page: Page, type: EndpointType) =>
  endpointHeader(page, type).getByText(DEFAULT_CHAT, { exact: true })

async function openProvider(page: Page, providerId: string, name: string): Promise<void> {
  await openSettingsSection(page, 'Model Provider')
  const heading = page.getByRole('heading', { name, exact: true, level: 1 })
  if (!(await heading.isVisible().catch(() => false))) {
    const item = page.getByTestId(`provider-list-item-${providerId}`)
    if (!(await item.isVisible().catch(() => false))) {
      await page.getByPlaceholder(en['settings.provider.search'], { exact: true }).fill(name)
    }
    await item.click()
  }
  await expect(heading).toBeVisible()
  await expect(requestConfigurationButton(page)).toBeVisible()
}

async function openRequestConfiguration(page: Page): Promise<void> {
  await requestConfigurationButton(page).click()
  await expect(requestConfiguration(page)).toBeVisible()
}

/** Saves through the drawer footer: the panel closes and the product confirms with its success toast. */
async function saveRequestConfiguration(page: Page): Promise<void> {
  await requestConfiguration(page).getByRole('button', { name: en['common.save'], exact: true }).click()
  await expect(requestConfiguration(page)).toBeHidden()
  await expect(
    page
      .getByRole('region', { name: 'notifications', exact: true })
      .getByRole('status')
      .filter({ hasText: SAVED_TOAST })
      .first()
  ).toBeVisible()
}

/**
 * MP-232 (PR #28381): Settings → Model Provider → Request configuration. A saved secondary chat endpoint (Anthropic)
 * of a custom provider shows the default chat host as its placeholder; once the user clears it, it no longer offers
 * "Set as default" and saving keeps the default endpoint without writing an empty host. Reopening shows it empty with
 * the same placeholder, and a retyped host can be set as the default again and saved. An account-managed (GCP IAM)
 * endpoint that is configured without any host still offers "Set as default".
 */
export async function providerClearedSecondaryEndpoint(
  app: RegressionApp,
  mainWindow: Page,
  testInfo: TestInfo
): Promise<void> {
  let page = mainWindow
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const { baseUrl, anthropicBaseUrl } = app.config.customProvider
  const fallbackPlaceholder = `${DEFAULT_CHAT} · ${baseUrl}`
  const promotedPlaceholder = `${DEFAULT_CHAT} · ${anthropicBaseUrl}`
  let providerId: string | undefined
  let original: ProviderState | undefined
  let iamProviderCreated = false
  let bodyFailed = true
  testInfo.annotations.push({
    type: 'coverage',
    description:
      'No model request is sent: the shared custom provider already lists its loopback mock model, so the model sync ' +
      'that follows a default endpoint change is skipped, and the account-managed probe provider has no service ' +
      'account, so its sync stops before any request. Only the persisted provider rows (DataApi) and the real Request ' +
      'configuration drawer are exercised; no GCP credential or network is involved.'
  })
  try {
    // Step 1: the account-managed probe provider. It is created before the provider list mounts so the list reads
    // it from storage; a leftover from a failed run is removed first because the API rejects a duplicate id.
    expect([204, 404]).toContain((await dataApi(page, 'DELETE', `/providers/${IAM_PROVIDER_ID}`)).status)
    const created = await dataApi(page, 'POST', '/providers', {
      providerId: IAM_PROVIDER_ID,
      name: IAM_PROVIDER_NAME,
      authConfig: { type: 'iam-gcp', project: 'mp232-project', location: 'us-central1' },
      endpointConfigs: { [PRIMARY]: {}, [SECONDARY]: {} },
      defaultChatEndpoint: PRIMARY
    })
    expect(created.status, 'Creating the account-managed probe provider must succeed').toBe(201)
    iamProviderCreated = true
    expect(created.data).toMatchObject({
      authType: 'iam-gcp',
      defaultChatEndpoint: PRIMARY,
      endpointConfigs: { [PRIMARY]: {}, [SECONDARY]: {} }
    })
    // The shared custom provider: OpenAI default and a saved Anthropic host.
    providerId = await ensureCustomChatProvider(app, page)
    const id = providerId
    original = await readProviderState(page, id)
    expect(original.defaultChatEndpoint, 'Setup: OpenAI must be the saved default chat endpoint').toBe(PRIMARY)
    expect(original.endpointConfigs?.[PRIMARY]?.baseUrl, 'Setup: the default endpoint must have a saved host').toBe(
      baseUrl
    )
    expect(original.endpointConfigs?.[SECONDARY]?.baseUrl, 'Setup: the Anthropic endpoint must have a saved host').toBe(
      anthropicBaseUrl
    )
    const readState = () => readProviderState(page, id)
    await openProvider(page, id, CUSTOM_CHAT_PROVIDER)

    // Step 2: the saved Anthropic host is a default candidate and its placeholder names the default chat host.
    await openRequestConfiguration(page)
    await expect(endpointLabel(page, SECONDARY)).toHaveText(ANTHROPIC_LABEL)
    await expect(endpointInput(page, PRIMARY)).toHaveValue(baseUrl)
    await expect(endpointInput(page, SECONDARY)).toHaveValue(anthropicBaseUrl)
    await expect(endpointInput(page, SECONDARY)).toHaveAttribute('placeholder', fallbackPlaceholder)
    await expect(setDefaultButton(page, SECONDARY)).toBeVisible()
    await expect(defaultBadge(page, PRIMARY)).toBeVisible()
    await screenshot('MP-232 saved Anthropic host offers Set as default and shows the default chat host')

    // Step 3: clearing the host withdraws Set as default; the placeholder still names the default chat host.
    await endpointInput(page, SECONDARY).fill('')
    await expect(endpointInput(page, SECONDARY)).toHaveValue('')
    await expect(setDefaultButton(page, SECONDARY), 'A cleared endpoint is no longer a default candidate').toHaveCount(
      0
    )
    await expect(
      endpointInput(page, SECONDARY),
      'A cleared endpoint falls back to the default chat host, not the generic API Host label'
    ).toHaveAttribute('placeholder', fallbackPlaceholder)
    await expect(defaultBadge(page, PRIMARY), 'Clearing a secondary host must not move the Default badge').toBeVisible()
    await screenshot('MP-232 cleared Anthropic host no longer offers Set as default')

    // Step 4: saving keeps the default endpoint and leaves the Anthropic endpoint configured without an empty host.
    await saveRequestConfiguration(page)
    const cleared = await readState()
    expect(cleared.defaultChatEndpoint, 'Saving a cleared secondary host must keep the default chat endpoint').toBe(
      PRIMARY
    )
    expect(cleared.endpointConfigs?.[PRIMARY]?.baseUrl).toBe(baseUrl)
    expect(cleared.endpointConfigs?.[SECONDARY], 'The cleared endpoint must stay configured').toBeDefined()
    expect(
      cleared.endpointConfigs?.[SECONDARY]?.baseUrl,
      'The cleared endpoint must not store an empty host'
    ).toBeUndefined()

    // Step 5: reopening shows the cleared endpoint empty, still falling back to the default chat host, with no
    // promotion offered.
    await openRequestConfiguration(page)
    await expect(endpointLabel(page, SECONDARY), 'The cleared endpoint must still be listed').toHaveText(
      ANTHROPIC_LABEL
    )
    await expect(endpointInput(page, SECONDARY)).toHaveValue('')
    await expect(endpointInput(page, SECONDARY)).toHaveAttribute('placeholder', fallbackPlaceholder)
    await expect(setDefaultButton(page, SECONDARY)).toHaveCount(0)
    await expect(defaultBadge(page, PRIMARY)).toBeVisible()
    await screenshot('MP-232 reopened drawer keeps the cleared endpoint empty with the default chat host')

    // Step 6: a retyped host is a default candidate again and saves as the default chat endpoint.
    await endpointInput(page, SECONDARY).fill(anthropicBaseUrl)
    await expect(setDefaultButton(page, SECONDARY), 'A retyped host restores Set as default').toBeVisible()
    await setDefaultButton(page, SECONDARY).click()
    await expect(defaultBadge(page, SECONDARY)).toBeVisible()
    await expect(setDefaultButton(page, SECONDARY)).toHaveCount(0)
    await expect(setDefaultButton(page, PRIMARY)).toBeVisible()
    await expect(endpointInput(page, PRIMARY)).toHaveAttribute('placeholder', promotedPlaceholder)
    await screenshot('MP-232 restored Anthropic host selected as the default chat endpoint')
    await saveRequestConfiguration(page)
    const promoted = await readState()
    expect(promoted.defaultChatEndpoint, 'A restored host must save as the default chat endpoint').toBe(SECONDARY)
    expect(promoted.endpointConfigs?.[SECONDARY]?.baseUrl).toBe(anthropicBaseUrl)
    expect(promoted.endpointConfigs?.[PRIMARY]?.baseUrl).toBe(baseUrl)

    // Step 7: an account-managed endpoint configured without a host still offers Set as default and saves as default.
    await openProvider(page, IAM_PROVIDER_ID, IAM_PROVIDER_NAME)
    await openRequestConfiguration(page)
    await expect(endpointInput(page, SECONDARY)).toHaveValue('')
    await expect(
      setDefaultButton(page, SECONDARY),
      'An account-managed endpoint needs no user-entered host to be a default candidate'
    ).toBeVisible()
    await screenshot('MP-232 account-managed endpoint without a host offers Set as default')
    await setDefaultButton(page, SECONDARY).click()
    await expect(defaultBadge(page, SECONDARY)).toBeVisible()
    await expect(setDefaultButton(page, PRIMARY)).toBeVisible()
    await saveRequestConfiguration(page)
    expect(
      (await readProviderState(page, IAM_PROVIDER_ID)).defaultChatEndpoint,
      'An account-managed endpoint must save as the default chat endpoint without a host'
    ).toBe(SECONDARY)
    bodyFailed = false
  } finally {
    // Best effort: a cleanup failure must not mask the original error, but fails a passing run.
    try {
      page = await app.mainWindow()
      await closeOpenSettingsDrawer(page)
      if (iamProviderCreated) {
        expect(
          (await dataApi(page, 'DELETE', `/providers/${IAM_PROVIDER_ID}`)).status,
          'The account-managed probe provider must be removed'
        ).toBe(204)
        expect(
          (await dataApi(page, 'GET', `/providers/${IAM_PROVIDER_ID}`)).status,
          'The account-managed probe provider must be gone'
        ).toBe(404)
      }
      if (providerId && original) {
        const id = providerId
        const restored = await dataApi(page, 'PATCH', `/providers/${id}`, {
          endpointConfigs: original.endpointConfigs,
          defaultChatEndpoint: original.defaultChatEndpoint
        })
        expect(restored.status, 'The shared custom provider must be restored').toBe(200)
        await expect
          .poll(() => readProviderState(page, id))
          .toMatchObject({
            defaultChatEndpoint: original.defaultChatEndpoint,
            endpointConfigs: { [PRIMARY]: { baseUrl }, [SECONDARY]: { baseUrl: anthropicBaseUrl } }
          })
      }
      const providerSearch = page.getByPlaceholder(en['settings.provider.search'], { exact: true })
      if (await providerSearch.isVisible()) await providerSearch.fill('')
    } catch (cleanupError) {
      if (!bodyFailed) throw cleanupError
      await testInfo.attach('MP-232 cleanup after failure', {
        body: cleanupError instanceof Error ? (cleanupError.stack ?? cleanupError.message) : String(cleanupError),
        contentType: 'text/plain'
      })
    }
  }
}
