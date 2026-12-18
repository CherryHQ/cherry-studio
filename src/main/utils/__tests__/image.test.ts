import { inflateSync } from 'node:zlib'

import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import {
  clampImageForModel,
  compactHistoricalImage,
  cropPng,
  isAnimatedPng,
  reencodeAsJpeg,
  reencodeImageSameDimensions,
  transcodeToEntityWebp
} from '../image'

/** A valid 1×1 PNG. */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
)

/** A 40×20 PNG whose left half is red and right half is blue. */
async function makeTwoTonePng(): Promise<Buffer> {
  const left = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#ff0000' } })
    .png()
    .toBuffer()
  const right = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#0000ff' } })
    .png()
    .toBuffer()
  return sharp({ create: { width: 40, height: 20, channels: 3, background: '#000000' } })
    .composite([
      { input: left, left: 0, top: 0 },
      { input: right, left: 20, top: 0 }
    ])
    .png()
    .toBuffer()
}

describe('transcodeToEntityWebp', () => {
  it('normalizes arbitrary image bytes to WebP', async () => {
    const out = await transcodeToEntityWebp(new Uint8Array(PNG_1X1))
    const meta = await sharp(out).metadata()
    expect(meta.format).toBe('webp')
  })

  it('throws on undecodable input', async () => {
    await expect(transcodeToEntityWebp(new Uint8Array([1, 2, 3]))).rejects.toThrow()
  })
})

describe('clampImageForModel', () => {
  it('shrinks a tall image until its longest edge fits, keeping aspect ratio and format', async () => {
    // A full-page browser screenshot: narrow, and far taller than any provider's per-edge limit.
    const tall = await sharp({ create: { width: 100, height: 3000, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer()

    const out = await clampImageForModel(tall)

    expect(out).not.toBeNull()
    const meta = await sharp(out!).metadata()
    expect(meta.format).toBe('png')
    expect(meta.height).toBe(2000)
    expect(meta.width).toBe(67)
  })

  it('returns null for an image that already fits, so callers can skip re-encoding', async () => {
    await expect(clampImageForModel(new Uint8Array(PNG_1X1))).resolves.toBeNull()
  })

  it('throws on undecodable input', async () => {
    await expect(clampImageForModel(new Uint8Array([1, 2, 3]))).rejects.toThrow()
  })
})

describe('cropPng', () => {
  it('extracts exactly the requested region, at the requested offset', async () => {
    // Asserting the pixel colour, not just the size: an off-by-one or a swapped
    // left/top would still produce a 20×20 image, just of the wrong half.
    const cropped = await cropPng(await makeTwoTonePng(), { x: 20, y: 0, width: 20, height: 20 })

    const { data, info } = await sharp(cropped).raw().toBuffer({ resolveWithObject: true })
    expect([info.width, info.height]).toEqual([20, 20])
    expect([data[0], data[1], data[2]]).toEqual([0, 0, 255])
  })

  it('rejects a region reaching past the image instead of returning a smaller crop', async () => {
    // Pins the contract so nobody adds a silent clamp here: callers compute the
    // region from a scaled selection, and a clamp would hide their coordinate bug.
    await expect(cropPng(await makeTwoTonePng(), { x: 30, y: 0, width: 20, height: 20 })).rejects.toThrow()
  })
})

describe('reencodeAsJpeg', () => {
  it('keeps the pixel dimensions and flattens transparency onto white', async () => {
    const transparent = await sharp({
      create: { width: 30, height: 12, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
    })
      .png()
      .toBuffer()

    const out = await reencodeAsJpeg(transparent)

    const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true })
    expect([info.width, info.height, info.channels]).toEqual([30, 12, 3])
    expect(Math.min(...data)).toBeGreaterThan(250)
  })

  it('applies EXIF orientation to the pixels so the photo is not shown rotated', async () => {
    // 40×20 two-tone PNG stored with orientation 6: viewers show it 20×40, red on top.
    const rotated = await sharp(await makeTwoTonePng())
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer()

    const out = await reencodeAsJpeg(rotated)

    const meta = await sharp(out).metadata()
    expect([meta.width, meta.height, meta.orientation]).toEqual([20, 40, undefined])
    const { data } = await sharp(out)
      .extract({ left: 10, top: 5, width: 1, height: 1 })
      .raw()
      .toBuffer({ resolveWithObject: true })
    expect(data[0]).toBeGreaterThan(200)
    expect(data[2]).toBeLessThan(60)
  })

  it('throws on undecodable input', async () => {
    await expect(reencodeAsJpeg(new Uint8Array([1, 2, 3]))).rejects.toThrow()
  })
})

const apng = inflateSync(
  Buffer.from(
    'eNrrDPBz5+WS4mJgYOD19HAJAtIsIMzBBCTVJnNqAimOxOQQHyANEmL43Du5AEhJpUHEGGAaGGCAkQFoWHgR80Mg297TxTGkgpHRhOH0f4b/DAhEJGfdZP6PhVu1/JEsZMRu4RnGl6ZAtnNaimMIyKkwSxlIt7ZvM//HulTftSCzPV39XNY5JTQBAOpEQVY=',
    'base64'
  )
)

describe('isAnimatedPng', () => {
  const header = apng.subarray(0, 33)
  const control = apng.subarray(33, 53)
  const frame = apng.subarray(53, 91)
  const pixels = apng.subarray(91)

  it('finds animation control after a large ancillary chunk in a byte view', () => {
    const text = Buffer.alloc(65536 + 12)
    text.writeUInt32BE(65536)
    text.write('tEXt', 4)
    const bytes = Buffer.concat([Buffer.alloc(7), header, text, control, frame, pixels])
    expect(isAnimatedPng(bytes.subarray(7))).toBe(true)
    expect(isAnimatedPng(apng)).toBe(true)
  })

  it('protects a single animation frame only when the default image is separate', () => {
    const single = Buffer.from(control)
    single.writeUInt32BE(1, 8)
    expect(isAnimatedPng(Buffer.concat([header, single, pixels]))).toBe(true)
    expect(isAnimatedPng(Buffer.concat([header, single, frame, pixels]))).toBe(false)
    single.writeUInt32BE(0, 8)
    expect(isAnimatedPng(Buffer.concat([header, single, pixels]))).toBe(false)
  })

  it('rejects static PNG, late control chunks and invalid chunk boundaries', () => {
    expect(isAnimatedPng(PNG_1X1)).toBe(false)
    expect(isAnimatedPng(Buffer.concat([header, PNG_1X1.subarray(33, -12), control]))).toBe(false)
    expect(isAnimatedPng(apng.subarray(0, 7))).toBe(false)
    expect(isAnimatedPng(apng.subarray(0, 52))).toBe(false)
    const invalid = Buffer.from(apng)
    invalid.writeUInt32BE(0xffffffff, 8)
    expect(isAnimatedPng(invalid)).toBe(false)
  })

  it.each(['jpeg', 'gif', 'webp'] as const)('rejects %s', async (format) => {
    expect(isAnimatedPng(await sharp(PNG_1X1).toFormat(format).toBuffer())).toBe(false)
  })
})

describe('animated image guards (Finding #11)', () => {
  it.each([{ encode: reencodeImageSameDimensions }, { encode: compactHistoricalImage }])(
    'preserves both APNG frames with $encode.name',
    async ({ encode }) => {
      await expect(encode(apng)).resolves.toBeNull()
      await expect(encode(apng.subarray(0, 53))).rejects.toThrow()
    }
  )

  it('skips reencodeImageSameDimensions and compactHistoricalImage for animated multi-frame WebP', async () => {
    const frame1 = await sharp({ create: { width: 16, height: 16, channels: 4, background: '#ff0000ff' } })
      .png()
      .toBuffer()
    const frame2 = await sharp({ create: { width: 16, height: 16, channels: 4, background: '#0000ffff' } })
      .png()
      .toBuffer()
    const animated = await sharp([frame1, frame2], { join: { animated: true } })
      .webp()
      .toBuffer()
    const meta = await sharp(animated, { pages: -1 }).metadata()
    expect(meta.pages).toBe(2)

    await expect(reencodeImageSameDimensions(animated)).resolves.toBeNull()
    await expect(compactHistoricalImage(animated)).resolves.toBeNull()
  })
})
