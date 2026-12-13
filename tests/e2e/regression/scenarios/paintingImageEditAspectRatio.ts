import { mkdir, writeFile } from 'node:fs/promises'

import { expect, type CDPSession, type Page, type TestInfo } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import {
  IMAGE_EDIT_ASPECT_RATIO_DATA_SOURCE,
  startImageEditAspectRatioServer
} from '../fixtures/imageEditAspectRatioServer'
import { encodePng } from '../fixtures/samplePng'
import { selectVisibleModel } from '../helpers/models'
import { selectSidebarApp } from '../helpers/navigation'

const GROK_IMAGE_MODEL = 'grok-imagine-image'
// Registry model whose only mode is `edit`, which makes an uploaded image mandatory.
const EDIT_ONLY_MODEL = 'qwen-image-edit'
const EDIT_PROMPT = 'Change the background to a starry night sky'
const DRAW_PROMPT = 'A lone lighthouse on a cliff at dusk'

/**
 * MP-89: painting image edit with reference images, and the Grok Imagine aspect-ratio
 * control (#23050) that decides the output shape instead of the prompt wording.
 *
 * The composer has no explicit Edit tab: attaching an image is what switches a request to
 * the edits endpoint, so "Edit" below means "with an uploaded image" and "Draw" means without.
 * Grok Imagine offers no masked repainting (`supportsMaskedEditing` is Nano Banana 3 only),
 * so that conditional step has no UI to exercise for this model.
 */
export async function paintingImageEditAspectRatio(page: Page, testInfo: TestInfo): Promise<void> {
  const server = await startImageEditAspectRatioServer()
  const stamp = Date.now()
  const providerIds = { grok: `regression-mp89-grok-${stamp}`, editOnly: `regression-mp89-edit-${stamp}` }
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const attachRequests = () =>
    testInfo.attach('MP-89 provider request details (loopback fixture)', {
      body: JSON.stringify(server.requests, null, 2),
      contentType: 'application/json'
    })
  testInfo.annotations.push({ type: 'data-source', description: IMAGE_EDIT_ASPECT_RATIO_DATA_SOURCE })
  let cdp: CDPSession | undefined

  try {
    const session = await page.context().newCDPSession(page)
    cdp = session
    await mkdir(testInfo.outputDir, { recursive: true })
    const sample = encodePng(640, 480, [36, 120, 200])
    const samplePath = testInfo.outputPath('sample.png')
    const extraSamplePaths = [0, 1, 2].map((index) => testInfo.outputPath(`sample-${index + 2}.png`))
    await writeFile(samplePath, sample)
    for (const [index, path] of extraSamplePaths.entries()) {
      await writeFile(path, encodePng(320, 240, [180, 60, 90 + index * 30]))
    }

    const statuses = await page.evaluate(
      async ({ providerIds, baseUrl, models }) => {
        const createProvider = (providerId: string, presetProviderId: string, name: string, endpointTypes: string[]) =>
          window.api.dataApi.request({
            id: `mp89-${presetProviderId}`,
            method: 'POST',
            path: '/providers',
            body: {
              providerId,
              presetProviderId,
              name,
              // Every endpoint points at the loopback so no request can leave the machine.
              endpointConfigs: Object.fromEntries(endpointTypes.map((type) => [type, { baseUrl }])),
              apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
            }
          })
        const enableProvider = (providerId: string) =>
          window.api.dataApi.request({
            id: `mp89-enable-${providerId}`,
            method: 'PATCH',
            path: `/providers/${providerId}`,
            body: { isEnabled: true }
          })
        const grok = await createProvider(providerIds.grok, 'grok', 'MP89 Grok Imagine loopback', [
          'openai-chat-completions',
          'openai-responses',
          'openai-image-generation'
        ])
        const grokEnabled = await enableProvider(providerIds.grok)
        const editOnly = await createProvider(providerIds.editOnly, 'dashscope', 'MP89 edit-only loopback', [
          'anthropic-messages',
          'openai-chat-completions',
          'openai-responses'
        ])
        const editOnlyEnabled = await enableProvider(providerIds.editOnly)
        const created = await window.api.dataApi.request({
          id: 'mp89-models',
          method: 'POST',
          path: '/models',
          body: models
        })
        return [grok, grokEnabled, editOnly, editOnlyEnabled, created].map(({ status }) => status)
      },
      {
        providerIds,
        baseUrl: server.baseUrl,
        models: [
          {
            providerId: providerIds.grok,
            modelId: GROK_IMAGE_MODEL,
            presetModelId: GROK_IMAGE_MODEL,
            capabilities: ['image-generation'],
            inputModalities: ['text', 'image'],
            outputModalities: ['image']
          },
          {
            providerId: providerIds.editOnly,
            modelId: EDIT_ONLY_MODEL,
            presetModelId: EDIT_ONLY_MODEL,
            capabilities: ['image-generation'],
            inputModalities: ['text', 'image'],
            outputModalities: ['image']
          }
        ]
      }
    )
    expect(statuses).toEqual([201, 200, 201, 200, 201])

    await page.reload()
    await selectSidebarApp(page, 'Paintings')
    const view = page.locator('[data-ui~="paintings.view"]:visible')
    await expect(view).toBeVisible()
    await view.getByRole('button', { name: 'New Image', exact: true }).click()
    const composer = view.locator('[data-ui~="chat.composer"]')
    const editor = composer.locator('[contenteditable="true"]').first()
    await expect(editor).toBeEditable()
    const settings = composer.getByRole('button', { name: /^Settings(:|$)/ })
    const send = composer.getByRole('button', { name: 'Send', exact: true })
    const panel = page.locator('[data-slot="popover-content"]:visible')
    const tiles = composer.getByRole('img', { name: /^sample/ })
    const tileDeleteButtons = composer.getByRole('button', { name: 'Delete', exact: true })
    const result = view.getByTestId('artboard-image-transform').last()
    const alerts = page.getByRole('region', { name: 'notifications', exact: true }).getByRole('alert')
    const naturalSize = () =>
      result.evaluate((element) => {
        const image = element instanceof HTMLImageElement ? element : element.querySelector('img')
        return image?.complete && image.naturalWidth > 0 ? [image.naturalWidth, image.naturalHeight] : null
      })
    const drop = async (paths: string[]) => {
      const bounds = await editor.boundingBox()
      if (!bounds) throw new Error('Painting composer editor has no bounds')
      const position = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
      // CDP supplies native, path-backed File objects to Electron's real drop handler.
      for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
        await session.send('Input.dispatchDragEvent', {
          type,
          ...position,
          data: { items: [], files: paths, dragOperationsMask: 1 }
        })
      }
    }
    const selectModel = async (modelId: string, providerId: string) => {
      await view.locator('[data-selector-shell-root="true"] > button').first().click()
      await selectVisibleModel(page, modelId, providerId)
    }
    const removeTiles = async () => {
      for (let remaining = await tileDeleteButtons.count(); remaining > 0; remaining--) {
        // Hovering the remove control also reveals it; it stays hidden until the tile is hovered.
        await tileDeleteButtons.first().hover()
        await tileDeleteButtons.first().click()
      }
      await expect(tiles).toHaveCount(0)
    }
    // The section is the innermost container holding both the title and its chips.
    const openAspectRatio = async () => {
      await settings.click()
      const section = panel
        .locator('div')
        .filter({ has: page.getByText('Aspect Ratio', { exact: true }) })
        .filter({ has: page.getByRole('button', { name: 'Auto', exact: true }) })
        .last()
      await expect(section).toBeVisible()
      return section
    }
    const chooseAspectRatio = async (chip: string) => {
      const section = await openAspectRatio()
      await section.getByRole('button', { name: chip, exact: true }).click()
      await expect(settings).toHaveAccessibleName(`Settings: ${chip}`)
      await page.keyboard.press('Escape')
      await expect(panel).toHaveCount(0)
    }

    // Grok Imagine exposes the aspect ratio with `auto` as the default.
    await selectModel(GROK_IMAGE_MODEL, providerIds.grok)
    await expect(settings).toHaveAccessibleName('Settings: Auto')
    const ratioSection = await openAspectRatio()
    for (const chip of ['Auto', '1:1', '3:4', '4:3', '9:16', '16:9']) {
      await expect(ratioSection.getByRole('button', { name: chip, exact: true })).toBeVisible()
    }
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)

    // An edit-only model without an upload must explain the blocker instead of sending.
    await editor.fill(EDIT_PROMPT)
    await selectModel(EDIT_ONLY_MODEL, providerIds.editOnly)
    await expect(settings).toHaveAccessibleName('Settings')
    await expect(send).toBeDisabled()
    await send.click({ force: true })
    await expect(alerts.filter({ hasText: 'Please upload an image to edit first' })).toBeVisible()
    expect(server.requests).toEqual([])

    // Back on Grok Imagine: the uploaded image previews, can be removed and uploaded again.
    await selectModel(GROK_IMAGE_MODEL, providerIds.grok)
    await expect(settings).toHaveAccessibleName('Settings: Auto')
    await expect(editor).toHaveText(EDIT_PROMPT)
    await drop([samplePath])
    await expect(tiles).toHaveCount(1)
    await screenshot('MP-89 uploaded image preview')
    await removeTiles()
    await expect(send).toBeEnabled()
    await drop([samplePath])
    await expect(tiles).toHaveCount(1)

    // Edit with 3:4: the original bytes reach the edits endpoint and the result is portrait.
    await chooseAspectRatio('3:4')
    await send.click()
    await expect.poll(() => server.requests.length).toBe(1)
    const edit = server.requests[0]
    expect(edit?.endpoint).toBe('edits')
    expect(edit?.body).toMatchObject({
      model: GROK_IMAGE_MODEL,
      prompt: EDIT_PROMPT,
      n: 1,
      aspect_ratio: '3:4',
      response_format: 'b64_json'
    })
    const [mime, payload] = String((edit?.body.image as { url: string }).url).split(',')
    expect(mime).toMatch(/^data:image\/png;base64$/)
    expect(payload, 'The edit must carry the uploaded image unchanged').toBe(sample.toString('base64'))
    expect(edit?.body).not.toHaveProperty('images')
    await expect(result).toBeVisible({ timeout: 60_000 })
    await expect.poll(naturalSize).toEqual([768, 1024])
    await expect(view.getByTestId('artboard-prompt-bar-measure')).toContainText(EDIT_PROMPT)
    await screenshot('MP-89 edit result at 3:4')

    // Draw with 16:9: without an image the request goes to the generations endpoint and is landscape.
    await view.getByRole('button', { name: 'Expand prompt', exact: true }).click()
    await expect(tiles).toHaveCount(1)
    await removeTiles()
    await chooseAspectRatio('16:9')
    await editor.fill(DRAW_PROMPT)
    await send.click()
    await expect.poll(() => server.requests.length).toBe(2)
    const draw = server.requests[1]
    expect(draw?.endpoint).toBe('generations')
    expect(draw?.body).toMatchObject({
      model: GROK_IMAGE_MODEL,
      prompt: DRAW_PROMPT,
      n: 1,
      aspect_ratio: '16:9',
      response_format: 'b64_json'
    })
    expect(draw?.body).not.toHaveProperty('image')
    expect(draw?.body).not.toHaveProperty('images')
    await expect.poll(naturalSize).toEqual([1280, 720])
    await screenshot('MP-89 draw result at 16:9')

    // Grok Imagine accepts three reference images; a fourth is rejected before any request.
    await view.getByRole('button', { name: 'Expand prompt', exact: true }).click()
    await expect(tiles).toHaveCount(0)
    await drop([samplePath, ...extraSamplePaths])
    await expect(tiles).toHaveCount(4)
    await send.click()
    const limitDialog = page.locator('[data-confirm-popup="true"]:visible')
    await expect(limitDialog).toContainText(
      'Too many reference images for the selected model. Remove some images and try again.'
    )
    await screenshot('MP-89 reference image limit')
    await limitDialog.getByRole('button', { name: 'Confirm', exact: true }).click()
    await expect(limitDialog).toHaveCount(0)
    expect(server.requests).toHaveLength(2)

    // Draw without an image at the default `auto` ratio: no aspect ratio reaches the provider.
    await removeTiles()
    await chooseAspectRatio('Auto')
    await send.click()
    await expect.poll(() => server.requests.length).toBe(3)
    const auto = server.requests[2]
    expect(auto?.endpoint).toBe('generations')
    expect(auto?.body).toMatchObject({ model: GROK_IMAGE_MODEL, prompt: DRAW_PROMPT, n: 1 })
    expect(auto?.body).not.toHaveProperty('aspect_ratio')
    expect(auto?.body).not.toHaveProperty('image')
    await expect.poll(naturalSize).toEqual([1024, 1024])
    await screenshot('MP-89 draw result at the default ratio')
  } finally {
    await cdp?.detach().catch(() => undefined)
    await page.evaluate(async (ids: string[]) => {
      for (const id of ids) {
        await window.api.dataApi.request({ id: `mp89-cleanup-${id}`, method: 'DELETE', path: `/providers/${id}` })
      }
    }, Object.values(providerIds))
    await attachRequests()
    await server.close()
  }
}
