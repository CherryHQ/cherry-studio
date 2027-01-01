import { deflateSync } from 'node:zlib'

import { expect, test } from '@playwright/test'

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i)
  chunk.set(data, 8)
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)))
  return chunk
}

function createSolidPng(width: number, height: number): Buffer {
  const signature = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = new Uint8Array(13)
  const ihdrView = new DataView(ihdr.buffer)
  ihdrView.setUint32(0, width)
  ihdrView.setUint32(4, height)
  ihdr[8] = 8
  ihdr[9] = 2

  const stride = 1 + width * 3
  const raw = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride
    raw[rowStart] = 0
    const isBorder = y < 24 || y >= height - 24
    for (let x = 0; x < width; x++) {
      const offset = rowStart + 1 + x * 3
      const edge = isBorder || x < 24 || x >= width - 24
      raw[offset] = edge ? 37 : 219
      raw[offset + 1] = edge ? 99 : 234
      raw[offset + 2] = edge ? 235 : 254
    }
  }

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', new Uint8Array(0))
  ])
}

const fixtures: Record<string, { body: Buffer | string; contentType: string }> = {
  'landscape.png': { body: createSolidPng(1920, 1080), contentType: 'image/png' },
  'portrait.png': { body: createSolidPng(800, 1600), contentType: 'image/png' },
  'diagram.svg': {
    body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1200" width="100%" height="100%"><rect width="1600" height="1200" fill="#dbeafe" stroke="#2563eb" stroke-width="32"/><circle cx="800" cy="600" r="240" fill="#2563eb"/></svg>',
    contentType: 'image/svg+xml'
  }
}

for (const fileName of ['landscape.png', 'portrait.png', 'diagram.svg'] as const) {
  test(`centers and fits ${fileName} inside the preview pane without vertical overflow`, async ({ page }) => {
    const fixture = fixtures[fileName]
    await page.route(`**/fixtures/${fileName}`, (route) =>
      route.fulfill({ body: fixture.body, contentType: fixture.contentType })
    )
    await page.goto(`/tests/browser/image.html?file=${encodeURIComponent(fileName)}`)

    const image = page.getByAltText(fileName)
    await expect(image).toBeVisible()

    const metrics = await page.evaluate((alt) => {
      const scrollViewport = document.querySelector<HTMLElement>('[data-testid="file-preview-content"]')!
      const imageViewport = document.querySelector<HTMLElement>('[data-testid="image-preview-viewport"]')!
      const img = document.querySelector<HTMLImageElement>(`img[alt="${alt}"]`)!
      const scrollRect = scrollViewport.getBoundingClientRect()
      const imageViewportRect = imageViewport.getBoundingClientRect()
      const imgRect = img.getBoundingClientRect()
      return {
        scrollHeight: scrollViewport.scrollHeight,
        clientHeight: scrollViewport.clientHeight,
        imageViewportHeight: imageViewportRect.height,
        expectedImageViewportHeight: scrollRect.height - 32,
        centerDx: imgRect.left + imgRect.width / 2 - (scrollRect.left + scrollRect.width / 2),
        centerDy: imgRect.top + imgRect.height / 2 - (scrollRect.top + scrollRect.height / 2),
        fitsVertically: imgRect.top >= scrollRect.top - 1 && imgRect.bottom <= scrollRect.bottom + 1,
        fitsHorizontally: imgRect.left >= scrollRect.left - 1 && imgRect.right <= scrollRect.right + 1
      }
    }, fileName)

    expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.clientHeight + 1)
    expect(Math.abs(metrics.imageViewportHeight - metrics.expectedImageViewportHeight)).toBeLessThanOrEqual(1)
    expect(Math.abs(metrics.centerDx)).toBeLessThanOrEqual(1)
    expect(Math.abs(metrics.centerDy)).toBeLessThanOrEqual(1)
    expect(metrics.fitsVertically).toBe(true)
    expect(metrics.fitsHorizontally).toBe(true)
  })
}

test('preserves bottom inset while keeping the image centered in bottomInset=content mode', async ({ page }) => {
  const fixture = fixtures['landscape.png']
  await page.route('**/fixtures/landscape.png', (route) =>
    route.fulfill({ body: fixture.body, contentType: fixture.contentType })
  )
  await page.goto('/tests/browser/image.html?file=landscape.png&bottomInset=content&inset=80')

  const image = page.getByAltText('landscape.png')
  await expect(image).toBeVisible()

  const metrics = await page.evaluate(() => {
    const scrollViewport = document.querySelector<HTMLElement>('[data-testid="file-preview-content"]')!
    const img = document.querySelector<HTMLImageElement>('img[alt="landscape.png"]')!
    const scrollRect = scrollViewport.getBoundingClientRect()
    const imgRect = img.getBoundingClientRect()
    const usableHeight = scrollRect.height - 80
    return {
      scrollHeight: scrollViewport.scrollHeight,
      clientHeight: scrollViewport.clientHeight,
      centerDy: imgRect.top + imgRect.height / 2 - (scrollRect.top + usableHeight / 2),
      bottomClearance: scrollRect.bottom - imgRect.bottom
    }
  })

  expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.clientHeight + 1)
  expect(Math.abs(metrics.centerDy)).toBeLessThanOrEqual(1)
  expect(metrics.bottomClearance).toBeGreaterThanOrEqual(80)
})
