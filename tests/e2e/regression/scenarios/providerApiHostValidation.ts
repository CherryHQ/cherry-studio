import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { CUSTOM_CHAT_PROVIDER, ensureCustomChatProvider } from '../helpers/models'
import { openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const API_HOST_LABEL = en['settings.provider.api_host']
const INVALID_TOAST = en['settings.provider.api_host_no_valid']
/** `useProviderEndpointActions` autosaves a valid draft 150 ms after the last change; an invalid one is never scheduled. */
const AUTOSAVE_SETTLE_MS = 600

/**
 * `new URL()` normalizes the first three into `https://example.test/v1`, so before PR #28505 the settings page
 * accepted them and stored the typed string verbatim. The space probe guards the raw-host whitespace check.
 */
const MALFORMED_HOSTS = [
  { name: 'extra slashes', value: 'https:////example.test/v1' },
  { name: 'missing slash', value: 'https:/example.test/v1' },
  { name: 'backslash authority', value: 'https:\\\\example.test/v1' },
  { name: 'space in host', value: 'https://exam ple.test/v1' }
] as const
/** A standard address with an explicit port and path is still accepted and stored verbatim. */
const VALID_HOST = 'http://127.0.0.1:8443/mp191/v1'

type EndpointConfigs = NonNullable<Provider['endpointConfigs']>
type ToastEntry = { role: string; text: string }
interface ToastLog {
  entries: ToastEntry[]
  stop(): void
}

interface ToastObserver {
  entries(): Promise<ToastEntry[]>
  stop(): Promise<void>
}

const readEndpointConfigs = (page: Page, providerId: string) =>
  page.evaluate(async (providerId) => {
    const response = await window.api.dataApi.request({
      id: `mp191-read-provider-${Date.now()}`,
      method: 'GET',
      path: `/providers/${providerId}`
    })
    if (response.status !== 200) throw new Error(`Could not read provider ${providerId}: HTTP ${response.status}`)
    return (response.data as Provider).endpointConfigs
  }, providerId) as Promise<EndpointConfigs | undefined>

/** Records every toast mounted from now on, including ones dismissed before the next assertion (they auto-dismiss). */
async function observeToasts(page: Page): Promise<ToastObserver> {
  const log = await page.evaluateHandle((): ToastLog => {
    const entries: ToastEntry[] = []
    const seen = new WeakSet<Element>()
    const record = () => {
      for (const node of document.querySelectorAll<HTMLElement>(
        '[aria-label="notifications"] [role="status"], [aria-label="notifications"] [role="alert"]'
      )) {
        if (seen.has(node)) continue
        seen.add(node)
        entries.push({ role: node.getAttribute('role') ?? '', text: (node.textContent ?? '').trim() })
      }
    }
    const observer = new MutationObserver(record)
    observer.observe(document.documentElement, { childList: true, subtree: true })
    return { entries, stop: () => observer.disconnect() }
  })
  return {
    entries: () => log.evaluate(({ entries }) => entries.slice()),
    stop: async () => {
      await log.evaluate(({ stop }) => stop())
      await log.dispose()
    }
  }
}

/**
 * MP-191 (PR #28505): Settings → Model Provider → API Host rejects a malformed address prefix with the existing
 * "API address is invalid" toast, restores the saved host and leaves the stored value untouched across blur and
 * reload, while a standard address with a port and path still saves and persists.
 */
export async function providerApiHostValidation(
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
  testInfo.annotations.push({
    type: 'coverage',
    description:
      'No model request is sent: the renderer validator decides before any provider request. The probes cover the malformed classes a user can type (extra or missing slashes, backslash, space in the host); tab and other control characters fail the same raw-authority check and stay covered by the renderer unit tests because they cannot be typed reliably into an input.'
  })
  let providerId: string | undefined
  let originalEndpointConfigs: EndpointConfigs | undefined
  let bodyFailed = true
  try {
    // Step 1: the shared custom provider and the API host it has saved.
    providerId = await ensureCustomChatProvider(app, page)
    const id = providerId
    originalEndpointConfigs = await readEndpointConfigs(page, id)
    const savedHost = originalEndpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.baseUrl
    if (!savedHost) throw new Error('Setup: the custom provider must have a saved OpenAI-compatible API host')
    expect(savedHost).toMatch(/^https?:\/\//)
    const readSavedHost = async () =>
      (await readEndpointConfigs(page, id))?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.baseUrl
    const input = () =>
      page
        .getByTestId('provider-detail-shell')
        .filter({ visible: true })
        .locator('#setting-provider-api-host')
        .getByRole('textbox', { name: API_HOST_LABEL, exact: true })
    const openProvider = async () => {
      await openSettingsSection(page, 'Model Provider')
      await page.getByPlaceholder(en['settings.provider.search'], { exact: true }).fill(CUSTOM_CHAT_PROVIDER)
      await page.getByTestId(`provider-list-item-${id}`).click()
      await expect(page.getByRole('heading', { name: CUSTOM_CHAT_PROVIDER, exact: true, level: 1 })).toBeVisible()
      await expect(input()).toBeVisible()
    }
    await expect(input()).toHaveValue(savedHost)

    const toasts = await observeToasts(page)
    const expectedToasts: ToastEntry[] = []
    for (const { name, value } of MALFORMED_HOSTS) {
      // Step 2: type the malformed address; the autosave window passes without a write.
      await input().fill(value)
      await expect(input(), `${name}: the draft must be editable`).toHaveValue(value)
      await page.waitForTimeout(AUTOSAVE_SETTLE_MS)
      expect(await readSavedHost(), `${name}: the autosave must skip a malformed draft`).toBe(savedHost)
      await input().press('Tab')

      // Step 3: the existing rejection toast, the restored input and an unchanged stored value.
      await expect(input(), `${name}: blur must restore the saved host`).toHaveValue(savedHost)
      expectedToasts.push({ role: 'alert', text: INVALID_TOAST })
      await expect
        .poll(() => toasts.entries(), `${name}: one rejection toast per malformed address, and nothing else`)
        .toEqual(expectedToasts)
      await expect(
        page
          .getByRole('region', { name: 'notifications', exact: true })
          .getByRole('alert')
          .filter({ hasText: INVALID_TOAST })
          .first()
      ).toBeVisible()
      expect(await readSavedHost(), `${name}: a rejected address must not be persisted`).toBe(savedHost)
      await screenshot(`MP-191 ${name} rejected`)
    }
    await testInfo.attach('MP-191 toasts raised by the malformed addresses', {
      body: JSON.stringify(await toasts.entries(), null, 2),
      contentType: 'application/json'
    })
    await toasts.stop()

    // Step 3 (reload): the stored host is still the saved one and the field shows it.
    await page.reload()
    await openProvider()
    await expect(input()).toHaveValue(savedHost)
    expect(await readSavedHost(), 'The reload must still find the saved host').toBe(savedHost)
    await screenshot('MP-191 saved host after reload')

    // Step 4: a standard address with a port and path saves without a toast and persists across reload.
    const validToasts = await observeToasts(page)
    await input().fill(VALID_HOST)
    await input().press('Tab')
    await expect(input(), 'A valid address must be kept').toHaveValue(VALID_HOST)
    await expect.poll(readSavedHost, 'A valid address must be saved').toBe(VALID_HOST)
    await page.waitForTimeout(AUTOSAVE_SETTLE_MS)
    expect(await validToasts.entries(), 'A valid address must not raise a toast').toEqual([])
    await validToasts.stop()
    await page.reload()
    await openProvider()
    await expect(input()).toHaveValue(VALID_HOST)
    expect(await readSavedHost(), 'A valid address must persist across reload').toBe(VALID_HOST)
    await screenshot('MP-191 valid host persisted after reload')
    bodyFailed = false
  } finally {
    // Best effort: a cleanup failure must not mask the original error, but fails a passing run.
    try {
      page = await app.mainWindow()
      if (providerId && originalEndpointConfigs) {
        const id = providerId
        const endpointConfigs = originalEndpointConfigs
        const restored = await page.evaluate(
          ({ providerId, endpointConfigs }) =>
            window.api.dataApi.request({
              id: 'mp191-restore-endpoints',
              method: 'PATCH',
              path: `/providers/${providerId}`,
              body: { endpointConfigs }
            }),
          { providerId: id, endpointConfigs }
        )
        expect(restored.status).toBe(200)
        await expect.poll(() => readEndpointConfigs(page, id)).toEqual(endpointConfigs)
      }
      const providerSearch = page.getByPlaceholder(en['settings.provider.search'], { exact: true })
      if (await providerSearch.isVisible()) await providerSearch.fill('')
    } catch (restoreError) {
      if (!bodyFailed) throw restoreError
      await testInfo.attach('MP-191 cleanup after failure', {
        body: restoreError instanceof Error ? (restoreError.stack ?? restoreError.message) : String(restoreError),
        contentType: 'text/plain'
      })
    }
  }
}
