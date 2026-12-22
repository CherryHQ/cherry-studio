import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { crc32, deflateSync } from 'node:zlib'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { selectVisibleModel } from '../helpers/models'
import { selectSidebarApp } from '../helpers/navigation'

type ImageRequestBody = Record<string, unknown>

/** SiliconFlow model ids; the registry resolves `kolors` and `cogview-4` from them. */
const KOLORS = 'Kwai-Kolors/Kolors'
const COGVIEW = 'Pro/CogView-4'
const PROMPT = 'A lighthouse on a cliff at dawn, long exposure, soft pastel sky.'
const NEGATIVE_PROMPT = '模糊、文字'
const IMAGE_PATH = '/v1/images/generations'
/** Bounds the fixture allocator; every size in this case is far below them. */
const MAX_FIXTURE_SIDE = 4096
const MAX_FIXTURE_IMAGES = 4

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(typeAndData))
  return Buffer.concat([length, typeAndData, crc])
}

/** Solid gray PNG of the requested size, so the artboard renders exactly the `image_size` the app asked for. */
function solidPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: truecolor RGB
  const row = Buffer.alloc(1 + width * 3, 0x80)
  row[0] = 0 // filter: none
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

/** A real image endpoint honors `image_size` and `batch_size`; so does the loopback. */
function imageResponse(body: ImageRequestBody): object {
  const dims = /^(\d+)x(\d+)$/.exec(String(body.image_size ?? ''))
  const side = (value: number) => Math.min(Math.max(value, 1), MAX_FIXTURE_SIDE)
  const width = side(dims ? Number(dims[1]) : 1024)
  const height = side(dims ? Number(dims[2]) : 1024)
  const count = Math.min(Math.max(Number(body.batch_size) || 1, 1), MAX_FIXTURE_IMAGES)
  const b64_json = solidPng(width, height).toString('base64')
  return { images: Array.from({ length: count }, () => ({ b64_json })) }
}

export async function paintingGenerationParams(page: Page, testInfo: TestInfo): Promise<void> {
  // The loopback verifies the request bodies the app emits (seed / negative prompt / steps /
  // count / size) and the custom-size validation; it says nothing about image-model quality.
  const requests: Array<{ path: string; body: ImageRequestBody }> = []
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock image-generation responses sized from each request; real Electron UI, IPC and persisted data. Does not validate external model quality.'
  })
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as ImageRequestBody
    requests.push({ path: req.url ?? '', body })
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/v1/chat/completions') {
      res.end(
        JSON.stringify({
          id: 'mp88-chat',
          object: 'chat.completion',
          created: 1,
          model: body.model,
          choices: [
            { index: 0, message: { role: 'assistant', content: String(body.prompt ?? '') }, finish_reason: 'stop' }
          ]
        })
      )
    } else if (req.url === IMAGE_PATH) {
      res.end(JSON.stringify(imageResponse(body)))
    } else {
      res.writeHead(404).end(JSON.stringify({ error: { message: 'Unexpected MP88 endpoint' } }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('MP88 HTTP fixture has no port')
  const providerId = `regression-mp88-${Date.now()}`
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const imageRequests = () => requests.filter(({ path }) => path === IMAGE_PATH).map(({ body }) => body)
  try {
    const responses = await page.evaluate(
      async ({ providerId, baseUrl, models }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp88-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            presetProviderId: 'silicon',
            name: 'MP88 loopback image fixture',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp88-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const created = await window.api.dataApi.request({
          id: 'mp88-models',
          method: 'POST',
          path: '/models',
          body: [
            {
              providerId,
              modelId: models.kolors,
              presetModelId: 'kolors',
              capabilities: ['image-generation'],
              inputModalities: ['text'],
              outputModalities: ['image']
            },
            {
              providerId,
              modelId: models.cogview,
              presetModelId: 'cogview-4',
              capabilities: ['image-generation'],
              inputModalities: ['text'],
              outputModalities: ['image']
            },
            { providerId, modelId: 'mp88-text', endpointTypes: ['openai-chat-completions'] }
          ]
        })
        return [provider, enabled, created].map(({ status }) => status)
      },
      { providerId, baseUrl: `http://127.0.0.1:${address.port}/v1`, models: { kolors: KOLORS, cogview: COGVIEW } }
    )
    expect(responses).toEqual([201, 200, 201])
    await page.reload()
    await selectSidebarApp(page, 'Paintings')
    const view = page.locator('[data-ui~="paintings.view"]:visible')
    await expect(view).toBeVisible()
    const panel = page.locator('[data-slot="popover-content"]:visible')
    const seedInput = panel
      .locator('div')
      .filter({ has: page.getByText('Seed', { exact: true }) })
      .filter({ has: page.locator('input') })
      .last()
      .locator('input')
    const negativePrompt = panel
      .locator('div')
      .filter({ has: page.getByText('Negative Prompt', { exact: true }) })
      .filter({ has: page.locator('textarea') })
      .last()
      .locator('textarea')
    const paramsButton = view.getByRole('button', { name: /^Settings(:|$)/ })
    const openSettings = async (): Promise<void> => {
      if (!(await panel.isVisible().catch(() => false))) await paramsButton.click()
      await expect(panel).toBeVisible()
    }
    // `InputNumber` stops Escape propagation (the field discards its own edit first), so Escape only
    // reaches the popover while focus is outside its number fields. Toggling the trigger closes it
    // regardless of where focus sits; the assertions confirm the popover actually went away.
    const closeSettings = async (): Promise<void> => {
      if (await panel.isVisible().catch(() => false)) await paramsButton.click()
      await expect(paramsButton).toHaveAttribute('aria-expanded', 'false')
      await expect(panel).toBeHidden()
    }
    // The dock folds onto the artboard once a painting has output files.
    const expandComposer = async (): Promise<void> => {
      const expand = view.getByRole('button', { name: 'Expand prompt', exact: true })
      await expect(expand).toBeVisible({ timeout: 30_000 })
      await expand.click()
    }
    const newPainting = async (model: string): Promise<void> => {
      await view.getByRole('button', { name: 'New Image', exact: true }).click()
      const editor = view.locator('[contenteditable="true"]').first()
      await expect(editor).toBeEditable()
      await editor.fill(PROMPT)
      await view.locator('[data-selector-shell-root="true"] > button').first().click()
      await selectVisibleModel(page, model, providerId)
    }
    // Returns the body of the one request this send produced; a stray request fails the count.
    const send = async (before = imageRequests().length): Promise<ImageRequestBody> => {
      await view.getByRole('button', { name: 'Send', exact: true }).click()
      await expect.poll(() => imageRequests().length, { timeout: 30_000 }).toBe(before + 1)
      const result = view.getByTestId('artboard-image-transform').last()
      await expect(result).toBeVisible({ timeout: 60_000 })
      expect(imageRequests()).toHaveLength(before + 1)
      return imageRequests()[before]
    }
    const expectDisplayedSize = async (width: number, height: number): Promise<void> => {
      const result = view.getByTestId('artboard-image-transform').last()
      await expect
        .poll(
          () =>
            result.evaluate((img) => {
              const image = img as HTMLImageElement
              return `${image.naturalWidth}x${image.naturalHeight}`
            }),
          { timeout: 30_000 }
        )
        .toBe(`${width}x${height}`)
      await expect(view.getByTestId('artboard-prompt-bar-measure')).toContainText(`${width}×${height}`)
      const box = await result.evaluate((img) => {
        const rect = img.getBoundingClientRect()
        return rect.width / rect.height
      })
      expect(box, 'The artboard keeps the returned aspect ratio').toBeCloseTo(width / height, 1)
    }

    // 1. Fixed seed twice, then a different seed.
    await newPainting(KOLORS)
    await openSettings()
    await seedInput.fill('12345')
    await seedInput.press('Tab')
    await closeSettings()
    const firstSeed = await send()
    expect(firstSeed).toMatchObject({ model: KOLORS, prompt: PROMPT, seed: 12345 })
    await expandComposer()
    await openSettings()
    await seedInput.fill('12345')
    await seedInput.press('Tab')
    await closeSettings()
    expect(await send(), 'The same seed and prompt produce the same request').toEqual(firstSeed)
    await expandComposer()
    await openSettings()
    await seedInput.fill('54321')
    await seedInput.press('Tab')
    await closeSettings()
    expect(await send()).toEqual({ ...firstSeed, seed: 54321 })
    await screenshot('MP-88 seed passthrough through HTTP fixture')

    // 2. Negative prompt, two images and a step count reach the request; the artboard shows both.
    await newPainting(KOLORS)
    await openSettings()
    await negativePrompt.fill(NEGATIVE_PROMPT)
    const numImages = panel.getByRole('spinbutton', { name: 'Number Images', exact: true })
    await numImages.fill('2')
    await numImages.press('Tab')
    await expect(numImages).toHaveValue('2')
    const steps = panel.getByRole('spinbutton', { name: 'Inference Steps', exact: true })
    await steps.fill('30')
    await steps.press('Tab')
    await expect(steps).toHaveValue('30')
    await closeSettings()
    expect(await send()).toMatchObject({
      model: KOLORS,
      prompt: PROMPT,
      negative_prompt: NEGATIVE_PROMPT,
      batch_size: 2,
      num_inference_steps: 30
    })
    const counter = view.getByTestId('artboard-viewer')
    await expect(counter.getByText(/^\s*1\s*\/\s*2\s*$/)).toBeVisible()
    await counter.getByRole('button', { name: 'Next Image', exact: true }).click()
    await expect(counter.getByText(/^\s*2\s*\/\s*2\s*$/)).toBeVisible()
    await screenshot('MP-88 batch of two images with negative prompt')

    // 3. A size preset (16:9) is sent as-is and the returned image is shown at that ratio.
    await newPainting(COGVIEW)
    await openSettings()
    await panel.getByRole('button', { name: '1344×768', exact: true }).click()
    await closeSettings()
    expect(await send()).toMatchObject({ model: COGVIEW, prompt: PROMPT, image_size: '1344x768' })
    await expectDisplayedSize(1344, 768)
    await screenshot('MP-88 size preset rendered at the requested ratio')

    // 4. Custom size: the request uses the clamped width and preserves an in-range size verbatim.
    await expandComposer()
    await openSettings()
    await panel.getByRole('button', { name: 'Custom Size', exact: true }).click()
    const width = panel.getByRole('spinbutton', { name: 'Width', exact: true })
    const height = panel.getByRole('spinbutton', { name: 'Height', exact: true })
    await expect(width).toHaveAttribute('aria-valuemin', '512')
    await expect(width).toHaveAttribute('aria-valuemax', '2048')
    await height.fill('1024')
    await height.press('Tab')
    await expect(height).toHaveValue('1024')
    const beforeClamp = imageRequests().length
    await width.fill('99999')
    await width.press('Tab')
    await expect(width, 'An out-of-range side is clamped to the published maximum').toHaveValue('2048')
    expect(imageRequests(), 'Committing an out-of-range side sends nothing').toHaveLength(beforeClamp)
    await screenshot('MP-88 out-of-range custom width clamped in the field')
    await closeSettings()
    expect(await send(beforeClamp)).toMatchObject({ model: COGVIEW, prompt: PROMPT, image_size: '2048x1024' })
    await expectDisplayedSize(2048, 1024)

    await expandComposer()
    await openSettings()
    await width.fill('1280')
    await width.press('Tab')
    await height.fill('720')
    await height.press('Tab')
    await expect(width).toHaveValue('1280')
    await expect(height).toHaveValue('720')
    await closeSettings()
    expect(await send()).toMatchObject({ model: COGVIEW, prompt: PROMPT, image_size: '1280x720' })
    await expectDisplayedSize(1280, 720)
    await screenshot('MP-88 legal custom size sent and rendered')
    await testInfo.attach('MP-88 provider request details (loopback fixture)', {
      body: JSON.stringify(requests, null, 2),
      contentType: 'application/json'
    })
  } finally {
    await page.evaluate(async (providerId) => {
      await window.api.dataApi.request({ id: 'mp88-cleanup', method: 'DELETE', path: `/providers/${providerId}` })
    }, providerId)
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }
}
