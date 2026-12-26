import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { createUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { CUSTOM_CHAT_PROVIDER, ensureCustomChatProvider } from '../helpers/models'
import { selectSidebarApp } from '../helpers/navigation'
import { openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

/**
 * Probe ids live on the shared custom provider, whose generated id matches no provider icon: without dedicated
 * artwork a probe shows the initials fallback, unless the bare word `gpt` remains (generic OpenAI provider mark).
 */
const PROBES = {
  dedicated: 'gpt-6-astra',
  dedicatedVariant: 'gpt-6-2-astra',
  namespaced: 'openai/gpt-6-astra',
  suffixed: 'gpt-6-astra:free',
  /** PR #28568 counts `-` as a delimiter, so a hyphen-prefixed id keeps the dedicated artwork. */
  hyphenPrefixed: 'acme-gpt-6-astra',
  /** Letters glued to the token leave no delimiter on that side, so the dedicated rule must miss. */
  gluedSuffix: 'gpt-6-astral',
  gluedPrefix: 'acmegpt-6-astra',
  /** PR #28568 acceptance id: no dedicated artwork, only the generic OpenAI provider mark. */
  genericGptControl: 'gpt-6.3-astral',
  unrelated: 'plain-model'
} as const

type Probe = keyof typeof PROBES
type ProbeMap = Record<Probe, string>
type Signatures = Record<Probe, IconSignature>

/** Probes that must render real artwork (dedicated or provider) rather than the initials fallback. */
const SVG_PROBES = [
  'dedicated',
  'dedicatedVariant',
  'namespaced',
  'suffixed',
  'hyphenPrefixed',
  'gluedSuffix',
  'genericGptControl'
] as const satisfies readonly Probe[]
// Fallback probes are read last: once every artwork chunk is loaded, a resolvable ref renders its svg on the first frame.
const READ_ORDER = [...SVG_PROBES, 'gluedPrefix', 'unrelated'] as const
/** Re-read in the chat model selector, the second surface that resolves model logos. */
const SELECTOR_PROBES = ['dedicated', 'namespaced', 'gluedSuffix', 'gluedPrefix'] as const satisfies readonly Probe[]

const hasArtwork = (probe: Probe) => (SVG_PROBES as readonly Probe[]).includes(probe)

interface IconSignature {
  kind: 'svg' | 'fallback'
  /** Equal signatures mean identical markup; `fallback` is the icon-less initials avatar. */
  signature: string
  detail: string
}

async function readIconSignature(avatar: Locator, artworkExpected: boolean): Promise<IconSignature> {
  if (artworkExpected) await expect(avatar.locator('svg').first(), 'artwork must finish loading').toBeAttached()
  return avatar.evaluate((element): IconSignature => {
    const svgs = Array.from(element.querySelectorAll('svg'))
    if (svgs.length === 0)
      return { kind: 'fallback', signature: 'fallback', detail: (element.textContent ?? '').trim() }
    // React useId differs per mount and each surface sizes the root svg differently; only the viewBox and the
    // inner markup (minus ids and the url()/href references to them) identify the artwork.
    const normalized = svgs
      .map((svg) =>
        `${svg.getAttribute('viewBox') ?? ''}\n${svg.innerHTML}`
          .replace(/ id="[^"]*"/g, '')
          .replace(/url\(#[^)]*\)/g, 'url(#)')
          .replace(/((?:xlink:)?href)="#[^"]*"/g, '$1="#"')
      )
      .join('\n')
    let hash = 0x811c9dc5
    for (let index = 0; index < normalized.length; index++) {
      hash ^= normalized.charCodeAt(index)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    return {
      kind: 'svg',
      signature: `svg:${normalized.length}:${hash.toString(16).padStart(8, '0')}`,
      detail: `${svgs.length} svg, ${normalized.length} chars`
    }
  })
}

async function openProviderModels(page: Page, providerId: string): Promise<Locator> {
  await openSettingsSection(page, 'Model Provider')
  await page.getByPlaceholder(en['settings.provider.search'], { exact: true }).fill(CUSTOM_CHAT_PROVIDER)
  await page.getByTestId(`provider-list-item-${providerId}`).click()
  const list = page.getByTestId('provider-detail-shell').getByTestId('provider-model-list')
  await expect(list).toBeVisible()
  return list
}

/** Reads each probe in the settings model list; the list search keeps every probe row mounted regardless of the viewport. */
async function readProviderListSignatures(list: Locator, probes: ProbeMap): Promise<Signatures> {
  const searchToggle = list.getByRole('button', { name: en['common.search'], exact: true })
  if (await searchToggle.isVisible()) await searchToggle.click()
  const search = list.getByPlaceholder(en['models.search.placeholder'], { exact: true })
  const signatures = {} as Signatures
  for (const probe of READ_ORDER) {
    const modelId = probes[probe]
    await search.fill(modelId)
    const name = list.getByRole('list').getByTitle(modelId, { exact: true })
    await expect(name, `${modelId} must be listed on the provider`).toBeVisible()
    // ModelListRow renders the icon slot right before the name span.
    signatures[probe] = await readIconSignature(name.locator('xpath=preceding-sibling::*[1]'), hasArtwork(probe))
  }
  return signatures
}

/** Reads the leading avatar of each probe option in the chat model selector. */
async function readSelectorSignatures(page: Page, providerId: string, probes: ProbeMap): Promise<Partial<Signatures>> {
  await selectSidebarApp(page, 'Chat')
  await page.getByRole('button', { name: 'Selected models', exact: true }).click()
  const content = page.locator('[data-testid="model-selector-content"]:visible').last()
  await expect(content).toBeVisible()
  const search = page.getByTestId('model-selector-search').last()
  const signatures: Partial<Signatures> = {}
  for (const probe of SELECTOR_PROBES) {
    const modelId = probes[probe]
    await search.fill(modelId.split('/').at(-1) ?? modelId)
    const option = content.locator(
      `[role="option"][data-testid="model-selector-item-${createUniqueModelId(providerId, modelId)}"]`
    )
    await expect(option, `${modelId} must be offered by the chat model selector`).toBeVisible()
    signatures[probe] = await readIconSignature(option.locator('[data-slot="avatar"]').first(), hasArtwork(probe))
  }
  await page.keyboard.press('Escape')
  await expect(content).toBeHidden()
  return signatures
}

/**
 * MP-184: dedicated GPT-6 model icons (`MODEL_ICON_PATTERNS` in `@cherrystudio/ui`, reached through the
 * renderer's `getModelLogoRef`) hit only when the matched token sits at a delimiter boundary; look-alike
 * ids with letters glued to the token fall back to the generic icon.
 */
export async function modelIconDelimiterBoundaries(
  app: RegressionApp,
  mainWindow: Page,
  testInfo: TestInfo
): Promise<void> {
  let page = mainWindow
  const probes: ProbeMap = { ...PROBES }
  const created: UniqueModelId[] = []
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'No model request is sent: icons resolve from the persisted model rows of the shared custom provider through the real settings model list and chat model selector.'
    },
    {
      type: 'coverage',
      description:
        'PR #28568 counts `-` as a delimiter, so acme-gpt-6-astra keeps the dedicated icon by design and the attached-prefix negative is acmegpt-6-astra. Look-alikes keeping the bare word gpt (gpt-6-astral) fall back to the OpenAI provider mark; the others fall back to the icon-less initials avatar.'
    }
  )
  let bodyFailed = true
  try {
    // Step 1: seed the probes on the shared custom provider.
    const providerId = await ensureCustomChatProvider(app, page)
    const seeded = await page.evaluate(
      ({ providerId, modelIds }) =>
        window.api.dataApi.request({
          id: 'mp184-probes',
          method: 'POST',
          path: '/models',
          body: modelIds.map((modelId) => ({
            providerId,
            modelId,
            name: modelId,
            endpointTypes: ['openai-chat-completions']
          }))
        }),
      { providerId, modelIds: Object.values(probes) }
    )
    expect(seeded.status).toBe(201)
    created.push(...Object.values(probes).map((modelId) => createUniqueModelId(providerId, modelId)))
    await page.reload()
    const list = await openProviderModels(page, providerId)

    // Step 2-4: compare the artwork of every probe in the provider model list.
    const listed = await readProviderListSignatures(list, probes)
    await testInfo.attach('MP-184 provider model list icon signatures', {
      body: JSON.stringify(listed, null, 2),
      contentType: 'application/json'
    })
    const dedicated = listed.dedicated
    const baseline = listed.unrelated
    expect(dedicated.kind, 'gpt-6-astra must render dedicated artwork').toBe('svg')
    expect(listed.namespaced.signature, 'openai/gpt-6-astra keeps the dedicated icon').toBe(dedicated.signature)
    expect(listed.suffixed.signature, 'gpt-6-astra:free keeps the dedicated icon').toBe(dedicated.signature)
    expect(
      listed.hyphenPrefixed.signature,
      'acme-gpt-6-astra keeps the dedicated icon: PR #28568 counts `-` as a delimiter'
    ).toBe(dedicated.signature)
    expect(listed.dedicatedVariant.signature, 'gpt-6-2-astra resolves to its own dedicated artwork').not.toBe(
      dedicated.signature
    )
    expect(listed.dedicatedVariant.signature).not.toBe(baseline.signature)
    expect(baseline.signature, 'the unrelated baseline must not share the dedicated icon').not.toBe(dedicated.signature)
    expect(listed.gluedSuffix.kind, 'gpt-6-astral falls back to real provider artwork').toBe('svg')
    expect(listed.gluedSuffix.signature, 'gpt-6-astral must not wear the GPT-6 Astra icon').not.toBe(
      dedicated.signature
    )
    expect(listed.gluedSuffix.signature, 'gpt-6-astral falls back to the generic OpenAI provider mark').toBe(
      listed.genericGptControl.signature
    )
    expect(listed.gluedPrefix.signature, 'acmegpt-6-astra must not wear the GPT-6 Astra icon').not.toBe(
      dedicated.signature
    )
    expect(
      listed.gluedPrefix.signature,
      'acmegpt-6-astra falls back to the icon-less avatar like the unrelated baseline'
    ).toBe(baseline.signature)
    const search = list.getByPlaceholder(en['models.search.placeholder'], { exact: true })
    await search.fill('gpt-6')
    await expect(list.getByRole('list').getByTitle(probes.dedicated, { exact: true })).toBeVisible()
    await screenshot('MP-184 provider model list with GPT-6 look-alike ids')

    // Step 5: the chat model selector resolves the same artwork for the key probes.
    const selected = await readSelectorSignatures(page, providerId, probes)
    await testInfo.attach('MP-184 chat model selector icon signatures', {
      body: JSON.stringify(selected, null, 2),
      contentType: 'application/json'
    })
    for (const probe of SELECTOR_PROBES) {
      expect(selected[probe]?.signature, `${probes[probe]} must resolve the same icon in the chat model selector`).toBe(
        listed[probe].signature
      )
    }
    bodyFailed = false
  } finally {
    // Best effort: a cleanup failure must not mask the original error, but fails a passing run.
    try {
      page = await app.mainWindow()
      if (created.length > 0) {
        const removed = await page.evaluate(
          (ids) =>
            Promise.all(
              ids.map((id) =>
                window.api.dataApi.request({ id: `mp184-cleanup-${id}`, method: 'DELETE', path: `/models/${id}` })
              )
            ),
          created
        )
        const failed = removed.filter(({ status }) => status !== 204 && status !== 404)
        if (failed.length > 0)
          throw new Error(`cleanup could not remove the probe models: ${failed.map(({ status }) => status).join(', ')}`)
      }
      const providerSearch = page.getByPlaceholder(en['settings.provider.search'], { exact: true })
      if (await providerSearch.isVisible()) await providerSearch.fill('')
    } catch (restoreError) {
      if (!bodyFailed) throw restoreError
      await testInfo.attach('MP-184 cleanup after failure', {
        body: restoreError instanceof Error ? (restoreError.stack ?? restoreError.message) : String(restoreError),
        contentType: 'text/plain'
      })
    }
  }
}
