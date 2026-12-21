import { expect, type Page, test } from '@playwright/test'

async function expectFittedImage(page: Page, inset: number) {
  const image = page.getByRole('img')
  await expect(image).toBeVisible()
  await expect
    .poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth === 640))
    .toBe(true)
  await expect
    .poll(async () => {
      const picture = await image.boundingBox()
      const content = await page.getByTestId('file-preview-content').boundingBox()
      if (!picture || !content) return false
      return (
        picture.width > 0 &&
        picture.height > 0 &&
        picture.x >= content.x &&
        picture.y >= content.y &&
        picture.x + picture.width <= content.x + content.width + 1 &&
        picture.y + picture.height <= content.y + content.height - inset + 1 &&
        Math.abs(picture.x + picture.width / 2 - content.x - content.width / 2) < 1 &&
        Math.abs(picture.y + picture.height / 2 - content.y - (content.height - inset) / 2) < 1
      )
    })
    .toBe(true)
  const bounds = (await image.boundingBox())!
  expect(bounds.width / bounds.height).toBeCloseTo(2)
  return bounds
}

for (const { format, inset, bottomInset } of [
  { format: 'svg', inset: 0, bottomInset: 'viewport' },
  { format: 'svg', inset: 96, bottomInset: 'viewport' },
  { format: 'svg', inset: 96, bottomInset: 'content' },
  { format: 'png', inset: 96, bottomInset: 'content' }
]) {
  test(`${format} fits on first display and after reset: ${bottomInset} inset ${inset}`, async ({ page }) => {
    await page.setViewportSize({ width: 1512, height: 956 })
    await page.goto(`/tests/browser/image.html?format=${format}&inset=${inset}&bottomInset=${bottomInset}`)
    const initial = await expectFittedImage(page, inset)
    if (format === 'png') {
      expect(initial.width).toBe(640)
      expect(initial.height).toBe(320)
    }
    await page.getByRole('button', { name: 'Zoom In', exact: true }).click()
    await expect.poll(async () => (await page.getByRole('img').boundingBox())!.width).toBeGreaterThan(initial.width)
    await page.getByRole('button', { name: 'Reset', exact: true }).click()
    expect(await expectFittedImage(page, inset)).toEqual(initial)
  })
}
