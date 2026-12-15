import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'

import type { Page, TestInfo } from '@playwright/test'

import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import { createUniqueModelId } from '@shared/data/types/model'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { expect } from '../fixture'
import { selectSidebarApp } from '../helpers/navigation'
import { closeOpenSettingsDrawer } from '../helpers/settings'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const SOURCE_MARKDOWN = ['**核心结论**', '', '- 第一项：保留格式', '- 第二项：不含工具条', '', '公式：$E = mc^2$'].join(
  '\n'
)

const TRANSLATED_MARKDOWN = [
  '**Key takeaway**',
  '',
  '- First item: preserve formatting',
  '- Second item: exclude toolbar',
  '',
  'Formula: $E = mc^2$'
].join('\n')

interface ClipboardImageSnapshot {
  isEmpty: boolean
  width: number
  height: number
  pngBase64: string
  /** Corner background luminance (0-255) sampled from the BGRA bitmap. */
  backgroundLuma: number
  /** Luminance spread (max - min) across sampled pixels to confirm non-blank content. */
  lumaSpread: number
}

async function readClipboardImage(page: Page): Promise<ClipboardImageSnapshot> {
  await page.bringToFront()
  return page.evaluate(async () => {
    const items = await navigator.clipboard.read()
    const imageItem = items.find((item) => item.types.includes('image/png'))
    if (!imageItem) {
      return { isEmpty: true, width: 0, height: 0, pngBase64: '', backgroundLuma: 0, lumaSpread: 0 }
    }
    const blob = await imageItem.getType('image/png')
    const bytes = new Uint8Array(await blob.arrayBuffer())
    let binary = ''
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    }
    const pngBase64 = btoa(binary)

    const bitmap = await createImageBitmap(blob)
    try {
      const { width, height } = bitmap
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('2D canvas context unavailable')
      ctx.drawImage(bitmap, 0, 0)
      const { data } = ctx.getImageData(0, 0, width, height)
      const lumaAt = (offset: number) => 0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]
      const backgroundLuma = lumaAt(0)
      let minLuma = 255
      let maxLuma = 0
      const stride = Math.max(1, Math.floor(data.length / 4 / 4000)) * 4
      for (let i = 0; i + 3 < data.length; i += stride) {
        const luma = lumaAt(i)
        if (luma < minLuma) minLuma = luma
        if (luma > maxLuma) maxLuma = luma
      }
      return { isEmpty: false, width, height, pngBase64, backgroundLuma, lumaSpread: maxLuma - minLuma }
    } finally {
      bitmap.close()
    }
  })
}

async function clearClipboard(page: Page): Promise<void> {
  await page.bringToFront()
  await page.evaluate(() => navigator.clipboard.writeText('MP177 clipboard sentinel'))
}

function decodeAndVerifyPng(snapshot: ClipboardImageSnapshot): Buffer {
  expect(snapshot.isEmpty).toBe(false)
  expect(snapshot.width).toBeGreaterThan(40)
  expect(snapshot.height).toBeGreaterThan(20)
  expect(snapshot.lumaSpread).toBeGreaterThan(40)
  const png = Buffer.from(snapshot.pngBase64, 'base64')
  expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true)
  return png
}

export async function runTranslationCopyImageScenario(page: Page, testInfo: TestInfo): Promise<void> {
  const prefKeys = [
    'feature.translate.model_id',
    'feature.translate.page.source_language',
    'feature.translate.page.target_language',
    'feature.translate.page.enable_markdown',
    'feature.translate.page.auto_copy',
    'feature.translate.page.bidirectional_enabled',
    'ui.theme_mode'
  ] as const

  const originalPrefs = await page.evaluate(
    async (keys) =>
      Object.fromEntries(await Promise.all(keys.map(async (key) => [key, await window.api.preference.get(key)]))),
    prefKeys
  )

  const server = await startMockChatServer()
  const providerId = `regression-mp177-${randomUUID()}`
  const modelId = server.modelId

  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  const attachClipboardPng = async (name: string, png: Buffer) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, png)
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  const setMarkdownPreview = async (enabled: boolean) => {
    await page.getByRole('button', { name: 'Translation Settings', exact: true }).click()
    const panel = page.locator('[data-slot="page-side-panel"][role="dialog"]:visible')
    await expect(panel).toBeVisible()
    const markdownSwitch = panel
      .locator('[data-ui~="ui.page-side-panel-item"]')
      .filter({ hasText: 'Markdown Preview' })
      .getByRole('switch')
    if (enabled) {
      await markdownSwitch.check()
      await expect(markdownSwitch).toBeChecked()
    } else {
      await markdownSwitch.uncheck()
      await expect(markdownSwitch).not.toBeChecked()
    }
    await closeOpenSettingsDrawer(page)
  }

  try {
    const created = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: 'mp177-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP-177 mock translation provider',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        }),
      { providerId, baseUrl: server.baseUrl }
    )
    expect(created.status).toBe(201)

    const enabled = await page.evaluate(
      (providerId) =>
        window.api.dataApi.request({
          id: 'mp177-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        }),
      providerId
    )
    expect(enabled.status).toBe(200)

    const models = await page.evaluate(
      ({ providerId, modelId }) =>
        window.api.dataApi.request({
          id: 'mp177-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        }),
      { providerId, modelId }
    )
    expect(models.status).toBe(201)

    await page.evaluate(
      ({ translateModelId, lightTheme }) =>
        window.api.preference.setMultiple({
          'feature.translate.model_id': translateModelId,
          'feature.translate.page.source_language': 'zh-cn',
          'feature.translate.page.target_language': 'en-us',
          'feature.translate.page.enable_markdown': true,
          'feature.translate.page.auto_copy': false,
          'feature.translate.page.bidirectional_enabled': false,
          'ui.theme_mode': lightTheme
        }),
      { translateModelId: createUniqueModelId(providerId, modelId), lightTheme: ThemeMode.light }
    )

    await selectSidebarApp(page, 'Translation')
    const view = page.locator('[data-ui~="translate.view"]')
    const input = view.locator('[data-ui~="translate.input"] textarea')
    const output = view.locator('[data-ui~="translate.output"]')
    const outputContent = output.locator('[data-ui~="translate.output-content"]')
    const copyImageButton = output.getByRole('button', { name: 'Copy as image', exact: true })
    const translateButton = view.getByRole('button', { name: 'Translate', exact: true })

    // Step 1: Translate Markdown Chinese text containing bold, list, and formula.
    const firstRequestPromise = server.nextRequest()
    await input.fill(SOURCE_MARKDOWN)
    await translateButton.click()
    const firstRequest = await firstRequestPromise
    firstRequest.complete(TRANSLATED_MARKDOWN)

    await expect(outputContent.locator('[data-streamdown="strong"]', { hasText: 'Key takeaway' })).toBeVisible({
      timeout: 30_000
    })
    await expect(outputContent.locator('li')).toHaveCount(2)
    await expect(outputContent.locator('.katex')).toBeVisible()
    await expect(copyImageButton).toBeEnabled()
    await expect(outputContent.getByRole('button', { name: 'Copy as image', exact: true })).toHaveCount(0)

    // Step 2 & 3: Copy Markdown result as image and verify clipboard PNG.
    const contentPixelHeight = await outputContent.evaluate((element) => element.scrollHeight * window.devicePixelRatio)
    const panePixelHeight = await output.evaluate((element) => element.scrollHeight * window.devicePixelRatio)
    await clearClipboard(page)
    await copyImageButton.click()
    await expect(page.getByText('Copied!', { exact: true }).first()).toBeVisible()
    await expect.poll(async () => (await readClipboardImage(page)).isEmpty).toBe(false)
    const markdownSnapshot = await readClipboardImage(page)
    const markdownPng = decodeAndVerifyPng(markdownSnapshot)
    // The short fixture leaves the counter and toolbar below the translated content.
    expect(Math.abs(markdownSnapshot.height - contentPixelHeight)).toBeLessThanOrEqual(1)
    expect(markdownSnapshot.height).toBeLessThan(panePixelHeight)
    expect(markdownSnapshot.backgroundLuma).toBeGreaterThan(180)
    await attachClipboardPng('MP-177-markdown-clipboard', markdownPng)
    await attachScreenshot('MP-177-markdown-light')

    // Step 4: Switch to plain text mode and verify literal Markdown markers are captured.
    await setMarkdownPreview(false)
    await expect(outputContent).toContainText('**Key takeaway**')
    await expect(outputContent).toContainText('$E = mc^2$')
    await expect(outputContent.locator('[data-streamdown="strong"]')).toHaveCount(0)
    await expect(outputContent.locator('.katex')).toHaveCount(0)

    await clearClipboard(page)
    await copyImageButton.click()
    await expect(page.getByText('Copied!', { exact: true }).first()).toBeVisible()
    await expect.poll(async () => (await readClipboardImage(page)).isEmpty).toBe(false)
    const plainSnapshot = await readClipboardImage(page)
    const plainPng = decodeAndVerifyPng(plainSnapshot)
    expect(Buffer.compare(plainPng, markdownPng)).not.toBe(0)
    await attachClipboardPng('MP-177-plaintext-clipboard', plainPng)

    // Restore Markdown preview before streaming & dark theme checks.
    await setMarkdownPreview(true)
    await expect(outputContent.locator('[data-streamdown="strong"]', { hasText: 'Key takeaway' })).toBeVisible()

    // Step 5: Unfinished streaming state disables Copy as image and does not write to clipboard.
    await clearClipboard(page)
    const streamRequestPromise = server.nextRequest()
    await input.fill('流式翻译中的未完成状态测试')
    await translateButton.click()
    const streamRequest = await streamRequestPromise
    streamRequest.sendText('Streaming partial output...')

    await expect(outputContent).toContainText('Streaming partial output...')
    await expect(copyImageButton).toBeDisabled()
    expect((await readClipboardImage(page)).isEmpty).toBe(true)

    streamRequest.complete('\n\n**Completed** with $a^2 + b^2 = c^2$.')
    await expect(outputContent.locator('[data-streamdown="strong"]', { hasText: 'Completed' })).toBeVisible({
      timeout: 30_000
    })
    await expect(copyImageButton).toBeEnabled()

    // Step 6: Verify the first successful PNG after a rapid double click.
    // TranslateOutputPane.image.test.tsx covers write count with a controlled clipboard promise.
    await expect(page.getByText('Copied!', { exact: true })).toHaveCount(0, { timeout: 10_000 })
    await clearClipboard(page)
    await copyImageButton.evaluate((button) => {
      ;(button as HTMLButtonElement).click()
      ;(button as HTMLButtonElement).click()
    })
    await expect(page.getByText('Copied!', { exact: true })).toHaveCount(1)
    await expect.poll(async () => (await readClipboardImage(page)).isEmpty).toBe(false)
    const doubleClickSnapshot = await readClipboardImage(page)
    decodeAndVerifyPng(doubleClickSnapshot)

    // Step 7: Dark theme produces a dark-background readable PNG.
    await page.evaluate((darkTheme) => window.api.preference.set('ui.theme_mode', darkTheme), ThemeMode.dark)
    await expect
      .poll(() =>
        page.evaluate(() => {
          const bg = getComputedStyle(document.body).backgroundColor
          const match = bg.match(/\d+/g)?.map(Number) ?? [255, 255, 255]
          return 0.299 * match[0] + 0.587 * match[1] + 0.114 * match[2]
        })
      )
      .toBeLessThan(80)

    await clearClipboard(page)
    await copyImageButton.click()
    await expect(page.getByText('Copied!', { exact: true }).first()).toBeVisible()
    await expect.poll(async () => (await readClipboardImage(page)).isEmpty).toBe(false)
    const darkSnapshot = await readClipboardImage(page)
    const darkPng = decodeAndVerifyPng(darkSnapshot)
    expect(darkSnapshot.backgroundLuma).toBeLessThan(80)
    expect(darkSnapshot.backgroundLuma).toBeLessThan(markdownSnapshot.backgroundLuma - 100)
    await attachClipboardPng('MP-177-dark-clipboard', darkPng)
    await attachScreenshot('MP-177-dark-theme')
  } finally {
    await clearClipboard(page).catch(() => undefined)
    await server.close()
    await page.evaluate(
      async ({ originalPrefs, providerId }) => {
        await window.api.preference.setMultiple(originalPrefs)
        await window.api.dataApi.request({ id: 'mp177-delete', method: 'DELETE', path: `/providers/${providerId}` })
      },
      { originalPrefs, providerId }
    )
  }
}
