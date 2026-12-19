import { randomBytes } from 'node:crypto'

import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import {
  clampImageForModel,
  clampImageToByteBudget,
  compactHistoricalImage,
  cropPng,
  ImageByteBudgetExceededError,
  reencodeAsJpeg,
  reencodeImageSameDimensions,
  transcodeToEntityWebp
} from '../image'

/** Attachment-layer per-image byte cap under test; the utility takes it as a parameter. */
const MODEL_IMAGE_MAX_BYTES = 10_485_760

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

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** Mark a static PNG as animated by inserting an `acTL` chunk after `IHDR`. */
function withAnimationHeader(base: Buffer, numFrames: number): Buffer {
  const ihdrLength = base.readUInt32BE(8)
  const insertAt = 8 + 12 + ihdrLength
  const chunk = Buffer.alloc(8 + 8 + 4)
  chunk.writeUInt32BE(8, 0)
  chunk.write('acTL', 4, 'latin1')
  chunk.writeUInt32BE(numFrames, 8)
  chunk.writeUInt32BE(0, 12)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 16)), 16)
  return Buffer.concat([base.subarray(0, insertAt), chunk, base.subarray(insertAt)])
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

  it('applies EXIF orientation to the pixels so the photo is not shown rotated', async () => {
    // Stored 3000×100 with orientation 6 displays as 100×3000 portrait.
    const stored = await sharp({ create: { width: 3000, height: 100, channels: 3, background: '#ff0000' } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer()

    const out = await clampImageForModel(stored, 2000)

    expect(out).not.toBeNull()
    const meta = await sharp(out!).metadata()
    expect(meta).toMatchObject({ width: 67, height: 2000 })
    // Normalized or stripped, but no longer claiming orientation 6.
    expect([1, undefined]).toContain(meta.orientation)
  })

  it('throws on undecodable input', async () => {
    await expect(clampImageForModel(new Uint8Array([1, 2, 3]))).rejects.toThrow()
  })
})

describe('clampImageToByteBudget', () => {
  /** Incompressible pixels: random bytes defeat PNG/zlib so the file exceeds the byte cap within the edge cap. */
  async function makeNoisyPng(edge: number): Promise<Buffer> {
    const raw = randomBytes(edge * edge * 3)
    return sharp(raw, { raw: { width: edge, height: edge, channels: 3 } })
      .png()
      .toBuffer()
  }

  it('returns null when edge and bytes already fit', async () => {
    await expect(clampImageToByteBudget(new Uint8Array(PNG_1X1), MODEL_IMAGE_MAX_BYTES)).resolves.toBeNull()
  })

  it('enforces the edge cap even when bytes already fit', async () => {
    const tall = await sharp({ create: { width: 100, height: 3000, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer()
    expect(tall.length).toBeLessThan(MODEL_IMAGE_MAX_BYTES)

    const out = await clampImageToByteBudget(tall, MODEL_IMAGE_MAX_BYTES)

    expect(out).not.toBeNull()
    const meta = await sharp(out!).metadata()
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBe(2000)
    expect(out!.length).toBeLessThan(MODEL_IMAGE_MAX_BYTES)
  })

  it('downscales an image over the per-image byte cap but within the edge cap', async () => {
    const noisy = await makeNoisyPng(2000)
    // Guard the fixture: the regression only exists when the input exceeds the
    // provider per-image byte cap while fitting the 2000px edge cap.
    expect(noisy.length).toBeGreaterThan(MODEL_IMAGE_MAX_BYTES)
    const before = await sharp(noisy).metadata()
    expect(Math.max(before.width ?? 0, before.height ?? 0)).toBeLessThanOrEqual(2000)

    const out = await clampImageToByteBudget(noisy, MODEL_IMAGE_MAX_BYTES)

    expect(out).not.toBeNull()
    expect(out!.length).toBeLessThanOrEqual(MODEL_IMAGE_MAX_BYTES)
    const after = await sharp(out!).metadata()
    expect(after.format).toBe('png')
    expect(Math.max(after.width ?? 0, after.height ?? 0)).toBeLessThanOrEqual(2000)
    expect(Math.max(after.width ?? 0, after.height ?? 0)).toBeLessThan(2000)
  })

  it('checks the edge-only result against the byte cap before returning it', async () => {
    // High-entropy palette input fits the byte cap but exceeds the edge cap;
    // its full-color edge-clamped re-encode can exceed the cap, so the helper
    // must keep shrinking instead of returning the inflated result.
    const palette = await sharp(randomBytes(100 * 3000 * 3), { raw: { width: 100, height: 3000, channels: 3 } })
      .png({ palette: true })
      .toBuffer()
    const edgeOnly = await clampImageForModel(palette, 2000)
    // Guard: the fixture really expands through the edge-only path.
    expect(edgeOnly!.length).toBeGreaterThan(palette.length)

    const out = await clampImageToByteBudget(palette, palette.length, 2000)

    expect(out).not.toBeNull()
    expect(out!.length).toBeLessThanOrEqual(palette.length)
    const meta = await sharp(out!).metadata()
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(2000)
  })

  it('applies EXIF orientation while shrinking toward the byte cap', async () => {
    // Stored 2000×1000 with orientation 6 displays as 1000×2000 portrait.
    const stored = await sharp(randomBytes(2000 * 1000 * 3), { raw: { width: 2000, height: 1000, channels: 3 } })
      .jpeg({ quality: 100 })
      .withMetadata({ orientation: 6 })
      .toBuffer()
    const out = await clampImageToByteBudget(stored, stored.length - 1, 2000)

    expect(out).not.toBeNull()
    expect(out!.length).toBeLessThanOrEqual(stored.length - 1)
    const meta = await sharp(out!).metadata()
    // Displayed 1000×2000 portrait: the long edge stays vertical after rotation.
    expect(meta).toMatchObject({ width: 1000, height: 2000 })
    expect([1, undefined]).toContain(meta.orientation)
  })

  it('passes an animated PNG over the edge cap but within the byte cap through unchanged', async () => {
    // Sharp reports one page for APNG input, so an edge resize would silently
    // drop every frame after the first. Within the byte cap the original
    // bytes are the sendable form (pre-clamp behavior), edge notwithstanding.
    const base = await sharp({ create: { width: 3000, height: 3000, channels: 3, background: '#00ff00' } })
      .png()
      .toBuffer()
    const apng = withAnimationHeader(base, 2)
    expect(apng.length).toBeLessThan(MODEL_IMAGE_MAX_BYTES)
    expect((await sharp(apng).metadata()).pages ?? 1).toBe(1)

    await expect(clampImageToByteBudget(apng, MODEL_IMAGE_MAX_BYTES)).resolves.toBeNull()
  })

  it('fails closed for an animated PNG over the byte cap instead of dropping frames', async () => {
    const base = await sharp({ create: { width: 8300, height: 20, channels: 3, background: '#00ff00' } })
      .png()
      .toBuffer()
    const apng = withAnimationHeader(base, 2)

    const error = await clampImageToByteBudget(apng, apng.length - 1).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ImageByteBudgetExceededError)
    expect(error).toMatchObject({ originalBytes: apng.length, maxBytes: apng.length - 1 })
  })

  it('leaves a fitting animated PNG untouched so its frames survive', async () => {
    const base = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#00ff00' } })
      .png()
      .toBuffer()
    await expect(clampImageToByteBudget(withAnimationHeader(base, 2), MODEL_IMAGE_MAX_BYTES)).resolves.toBeNull()
  })

  it('preserves animation frames when downscaling an animated image', async () => {
    const frame = (value: number): Buffer => Buffer.alloc(500 * 500 * 3, value)
    const animated = await sharp(Buffer.concat([frame(40), frame(200)]), {
      raw: { width: 500, height: 1000, channels: 3, pageHeight: 500 }
    })
      .gif()
      .toBuffer()
    // Force a resize via a byte budget just under the original size.
    const out = await clampImageToByteBudget(animated, animated.length - 1, 2000)
    expect(out).not.toBeNull()
    expect(out!.length).toBeLessThanOrEqual(animated.length - 1)
    const meta = await sharp(out!, { animated: true }).metadata()
    expect(meta.pages).toBe(2)
  })

  it('throws when the floor still exceeds the byte cap', async () => {
    const noisy = await makeNoisyPng(500)
    await expect(clampImageToByteBudget(noisy, 5_000)).rejects.toBeInstanceOf(ImageByteBudgetExceededError)
  })

  it('throws on undecodable input', async () => {
    await expect(clampImageToByteBudget(new Uint8Array([1, 2, 3]), MODEL_IMAGE_MAX_BYTES)).rejects.toThrow()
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

describe('animated image guards (Finding #11)', () => {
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

  it('skips reencodeImageSameDimensions and compactHistoricalImage for animated PNGs', async () => {
    // Sharp reports one page for APNG input, so a still re-encode would keep
    // only the first frame. The guards must reject APNG input outright.
    const base = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#00ff00' } })
      .png()
      .toBuffer()
    const apng = withAnimationHeader(base, 2)
    expect((await sharp(apng).metadata()).pages ?? 1).toBe(1)

    await expect(reencodeImageSameDimensions(apng)).resolves.toBeNull()
    await expect(compactHistoricalImage(apng)).resolves.toBeNull()
  })

  it('rescues an animated PNG as a first-frame still when the caller allows it', async () => {
    // Transport path for an APNG whose base64 wire length exceeds the provider
    // encoded ceiling: unreachable intact, so the first frame is sent as a
    // still at the same dimensions instead of the oversized original.
    const base = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#00ff00' } })
      .png()
      .toBuffer()
    const apng = withAnimationHeader(base, 2)

    const reencoded = await reencodeImageSameDimensions(apng, 80, { allowAnimatedPng: true })
    expect(reencoded).not.toBeNull()
    expect(reencoded!.mimeType).toBe('image/jpeg')
    const meta = await sharp(reencoded!.data).metadata()
    expect(meta).toMatchObject({ width: 40, height: 20 })

    const compacted = await compactHistoricalImage(apng, { allowAnimatedPng: true })
    expect(compacted).not.toBeNull()
    expect(compacted!.mimeType).toBe('image/jpeg')
  })
})
