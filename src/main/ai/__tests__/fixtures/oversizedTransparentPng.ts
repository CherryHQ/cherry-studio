import sharp from 'sharp'
import { expect } from 'vitest'

// A detailed alpha mask keeps even a level-9 PNG above the current-turn threshold.
// The white H survives historical resizing but disappears on a white background.
export function whiteOnTransparent(size = 1100) {
  const raw = Buffer.alloc(size * size * 4, 255)
  let seed = 1
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0
      const dx = Math.abs(x - size / 2)
      const dy = Math.abs(y - size / 2)
      const letter = dx < 100 && dy < 140 && (dx >= 68 || dy < 16)
      raw[(y * size + x) * 4 + 3] = x < 32 && y < 32 ? 0 : letter ? 255 : seed >>> 24
    }
  }
  return sharp(raw, { raw: { width: size, height: size, channels: 4 } })
}

export async function expectWhiteOnTransparent(bytes: Uint8Array, size = 1100) {
  const image = sharp(bytes)
  expect(await image.metadata()).toMatchObject({ format: 'png', width: size, height: size, hasAlpha: true })
  expect((await image.stats()).isOpaque).toBe(false)
  const pixels = await image.raw().toBuffer()
  expect(pixels[3]).toBe(0)
  const center = (size * (size / 2) + size / 2) * 4
  expect([...pixels.subarray(center, center + 4)]).toEqual([255, 255, 255, 255])
}
