import { writeFile } from 'node:fs/promises'

import sharp from 'sharp'

import en from '../../../src/renderer/i18n/locales/en-us.json'
import { uiSelector } from '../../../src/renderer/utils/uiContract'
import type { AbsoluteFilePath } from '../../../src/shared/types/file'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { selectSidebarApp } from '../regression/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

test('blocks Send for a mask with Layered SVG and restores it with Auto', async ({ mainWindow: page }, testInfo) => {
  test.setTimeout(180000)
  await expect(
    uiLocator(page, 'app.content')
      .or(page.locator('[data-onboarding-language-select]'))
      .filter({ visible: true })
      .first()
  ).toBeVisible({ timeout: 60000 })
  await page.evaluate(async (privacyVersion) => {
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
    await window.api.preference.set('app.privacy.policy_version', privacyVersion)
  }, LATEST_PRIVACY_POLICY_VERSION)

  const basePath = testInfo.outputPath('base.png')
  await sharp({ create: { width: 512, height: 512, channels: 3, background: { r: 128, g: 128, b: 128 } } })
    .png()
    .toFile(basePath)
  const seeded = await page.evaluate(async (path) => {
    const providerId = 'probe-google-26992'
    const modelId = 'gemini-nano-banana-3'
    const provider = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/providers',
      body: {
        providerId,
        presetProviderId: 'google',
        name: 'ProbeGoogle',
        apiKeys: [{ id: 'probe-key-1', key: 'probe-key', label: 'probe', isEnabled: true }]
      }
    })
    if (provider.status !== 201) throw new Error(`POST /providers failed: ${JSON.stringify(provider)}`)
    const enabled = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'PATCH',
      path: '/providers/probe-google-26992',
      body: { isEnabled: true }
    })
    if (enabled.status !== 200) throw new Error(`PATCH /providers failed: ${JSON.stringify(enabled)}`)
    const model = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/models',
      body: [{ providerId, modelId, presetModelId: 'gemini-nano-banana-3', endpointTypes: ['google-generate-content'] }]
    })
    if (model.status !== 201) throw new Error(`POST /models failed: ${JSON.stringify(model)}`)
    const entry = (await window.api.ipcApi.request('file.create_internal_entry', {
      source: 'path',
      path,
      cleanupPolicy: 'delete_when_unreferenced'
    })) as { data?: { id?: string }; id?: string; status?: number }
    const fileId = entry.data?.id ?? entry.id
    if (!fileId) throw new Error(`Image seed failed: ${JSON.stringify(entry)}`)
    const painting = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/paintings',
      body: { providerId, modelId, prompt: 'probe image', files: { input: [fileId], output: [] } }
    })
    const paintingId = (painting.data as { id?: string } | undefined)?.id
    if (painting.status !== 201 || !paintingId) throw new Error(`POST /paintings failed: ${JSON.stringify(painting)}`)
    return {
      providerId,
      modelId,
      fileId,
      paintingId,
      statuses: {
        provider: provider.status,
        providerEnabled: enabled.status,
        model: model.status,
        file: entry.status ?? null,
        painting: painting.status
      }
    }
  }, basePath as AbsoluteFilePath)

  await page.reload()
  await expect(uiLocator(page, 'app.content').first()).toBeVisible({ timeout: 60000 })
  await selectSidebarApp(page, 'Paintings')
  const view = uiLocator(page, 'paintings.view').filter({ visible: true })
  await expect(view).toBeVisible()

  const labels = {
    selectImage: en['paintings.button.select.image'],
    editMask: en['paintings.mask.edit'],
    applyMask: en['paintings.mask.apply'],
    maskActive: en['paintings.mask.active'],
    settings: en['common.settings'],
    outputFormat: en['paintings.ppio.output_format'],
    auto: en['paintings.output_format_options.auto'],
    svg: en['paintings.output_format_options.svg'],
    conflict: en['paintings.mask.svg_conflict']
  }
  await view.getByRole('button', { name: labels.selectImage }).first().click()
  const gallery = view.locator(uiSelector({ semanticId: 'paintings.painting-image-gallery' }))
  await gallery.locator('img').click()
  await page.getByRole('button', { name: labels.editMask }).click()

  // The dialog exposes a stable canvas test ID and no authored data-ui part.
  const canvas = page.getByTestId('painting-mask-canvas')
  await expect(canvas).toBeVisible()
  const bounds = await canvas.boundingBox()
  if (!bounds) throw new Error('Mask canvas has no bounds')
  const centerY = bounds.y + bounds.height / 2
  await page.mouse.move(bounds.x + bounds.width * 0.35, centerY)
  await page.mouse.down()
  await page.mouse.move(bounds.x + bounds.width * 0.65, centerY, { steps: 10 })
  await page.mouse.up()
  await page.getByRole('button', { name: labels.applyMask }).click()

  const maskActive = view.getByLabel(labels.maskActive).first()
  await expect(maskActive).toBeVisible()
  const send = uiLocator(view, 'chat.composer.action.send')
  const pause = uiLocator(view, 'chat.composer.action.pause')
  const settings = view.getByRole('button', { name: new RegExp(`^${labels.settings}:`) })
  const outputFormat = page.getByRole('combobox', { name: labels.outputFormat })

  await settings.click()
  await expect(outputFormat).toHaveText(labels.auto)
  await settings.click()
  await expect(send).toBeVisible()
  await expect(send).not.toHaveAttribute('aria-disabled', 'true')
  const autoWithMask = await send.getAttribute('aria-disabled')
  const autoPath = testInfo.outputPath('01-auto-with-mask-send-enabled.png')
  await page.screenshot({ path: autoPath })
  await testInfo.attach('01-auto-with-mask-send-enabled.png', { path: autoPath, contentType: 'image/png' })

  await settings.click()
  await outputFormat.click()
  await page.getByRole('option', { name: labels.svg, exact: true }).click()
  await expect(outputFormat).toHaveText(labels.svg)
  await settings.click()
  await expect(send).toHaveAttribute('aria-disabled', 'true')
  const svgWithMask = await send.getAttribute('aria-disabled')
  const svgPath = testInfo.outputPath('02-svg-with-mask-send-disabled.png')
  await page.screenshot({ path: svgPath })
  await testInfo.attach('02-svg-with-mask-send-disabled.png', { path: svgPath, contentType: 'image/png' })

  await send.click({ force: true })
  const alert = page.getByRole('alert').filter({ hasText: labels.conflict })
  await expect(alert).toBeVisible()
  await expect(alert).toHaveText(labels.conflict)
  const toastText = await alert.innerText()
  const toastPath = testInfo.outputPath('03-blocked-toast.png')
  await page.screenshot({ path: toastPath })
  await testInfo.attach('03-blocked-toast.png', { path: toastPath, contentType: 'image/png' })
  await expect(pause).toHaveCount(0)

  await settings.click()
  await outputFormat.click()
  await page.getByRole('option', { name: labels.auto, exact: true }).click()
  await expect(outputFormat).toHaveText(labels.auto)
  await settings.click()
  await expect(maskActive).toBeVisible()
  await expect(send).not.toHaveAttribute('aria-disabled', 'true')
  const recoveredAuto = await send.getAttribute('aria-disabled')
  const recoveredPath = testInfo.outputPath('04-recovered-auto.png')
  await page.screenshot({ path: recoveredPath })
  await testInfo.attach('04-recovered-auto.png', { path: recoveredPath, contentType: 'image/png' })

  await expect(pause).toHaveCount(0)
  // Generated images appear in the Artboard viewer. The composer gallery holds the reference image.
  await expect(uiLocator(view, 'paintings.artboard')).toBeVisible()
  await expect(uiLocator(view, 'paintings.artboard.artboard-viewer').locator('img')).toHaveCount(0)

  const probePath = testInfo.outputPath('probe.json')
  const probe = { seeded, ariaDisabled: { autoWithMask, svgWithMask, recoveredAuto }, toastText, labels }
  await writeFile(probePath, JSON.stringify(probe, null, 2))
  await testInfo.attach('probe.json', { path: probePath, contentType: 'application/json' })
})
