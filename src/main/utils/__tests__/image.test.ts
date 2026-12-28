import { readFileSync } from 'node:fs'

import type * as HeifBundle from 'libheif-js/libheif-wasm/libheif-bundle.mjs'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  clampImageForModel,
  compactHistoricalImage,
  cropPng,
  fitImageToWireBudget,
  HEIF_MAX_BYTES,
  reencodeAsJpeg,
  reencodeImageSameDimensions,
  transcodeHeifToPng,
  transcodeToEntityWebp,
  validateHeifDimensions
} from '../image'

const { factoryOverride } = vi.hoisted(() => ({ factoryOverride: vi.fn() }))
vi.mock('libheif-js/libheif-wasm/libheif-bundle.mjs', async (importOriginal) => {
  const original = await importOriginal<typeof HeifBundle>()
  return { default: (options?: unknown) => factoryOverride(options) ?? original.default(options) }
})
afterEach(() => factoryOverride.mockReset())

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
    await expect(fitImageToWireBudget(animated, 64 * 1024)).resolves.toBeNull()
  })
})

describe('fitImageToWireBudget', () => {
  it('skips duplicate effective maxEdge/quality rungs when the source image is smaller than upper ladder edges', async () => {
    const width = 900
    const height = 600
    const raw = Buffer.alloc(width * height * 3)
    let seed = 98765
    for (let i = 0; i < raw.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      raw[i] = seed & 0xff
    }
    const denseSmallPng = await sharp(raw, { raw: { width, height, channels: 3 } })
      .png({ compressionLevel: 1 })
      .toBuffer()

    let resizeCalls = 0
    const origResize = sharp.prototype.resize
    sharp.prototype.resize = function (...args: Parameters<typeof origResize>) {
      resizeCalls++
      return origResize.apply(this, args)
    }
    try {
      // Impossible 1-byte target forces traversal of every unique ladder rung.
      // For a 900x600 image, the 8-rung ladder collapses to 5 unique `(min(maxEdge, 900), quality)` pairs:
      // (900,75), (900,60), (900,50), (768,50), (512,45).
      const fitted = await fitImageToWireBudget(denseSmallPng, 1)
      expect(fitted).not.toBeNull()
      expect(fitted?.mimeType).toBe('image/jpeg')
      expect(resizeCalls).toBe(5)
      const meta = await sharp(fitted!.data).metadata()
      expect(meta.width).toBe(512)
    } finally {
      sharp.prototype.resize = origResize
    }
  })
})

describe('HEIF primary rendition', () => {
  it('decodes real HEVC bytes to PNG without changing the source', async () => {
    const bytes = readFileSync('tests/fixtures/heif/quadrants.heic')
    const original = Buffer.from(bytes)
    const png = await transcodeHeifToPng(bytes)
    expect([png.width, png.height, png.mediaType]).toEqual([96, 64, 'image/png'])
    expect(Buffer.from(png.content).subarray(0, 4).toString('hex')).toBe('89504e47')
    const { data, info } = await sharp(png.content).raw().toBuffer({ resolveWithObject: true })
    expect([info.width, info.height, info.channels]).toEqual([96, 64, 4])
    for (const [x, y, color] of [
      [24, 16, [220, 30, 40]],
      [72, 16, [30, 160, 60]],
      [24, 48, [40, 60, 200]],
      [72, 48, [245, 245, 245]],
      [12, 12, [0, 0, 0]]
    ] as const) {
      for (const [channel, expected] of color.entries())
        expect(Math.abs(data[(y * info.width + x) * 4 + channel] - expected)).toBeLessThanOrEqual(12)
      expect(data[(y * info.width + x) * 4 + 3]).toBe(255)
    }
    expect(bytes).toEqual(original)
  })
  it.each(['quadrants-truncated.heic', 'not-heif.heic'])('rejects %s with a domain error', async (name) => {
    await expect(transcodeHeifToPng(readFileSync('tests/fixtures/heif/' + name))).rejects.toMatchObject({
      code: 'FILE_HEIF_INVALID'
    })
  })
  it.each([
    [0, 1, 'dimensions'],
    [16385, 1, 'dimensions'],
    [8000, 8000, 'pixels']
  ])('rejects invalid dimensions %s × %s before RGBA allocation', (width, height, limit) => {
    expect(() => validateHeifDimensions(Number(width), Number(height))).toThrow(
      expect.objectContaining({
        code: 'FILE_HEIF_TOO_LARGE',
        data: { limit }
      })
    )
  })
  it('propagates an already aborted signal', async () => {
    const signal = AbortSignal.abort(new Error('cancelled'))
    await expect(transcodeHeifToPng(new Uint8Array(), signal)).rejects.toThrow('cancelled')
  })
})

it('selects the primary handle, keeps transformed RGBA including alpha, and releases all allocations', async () => {
  const handle = {},
    image = {},
    context = {}
  const releaseImage = vi.fn(),
    releaseHandle = vi.fn(),
    freeContext = vi.fn()
  const decode = vi.fn(() => ({
    image,
    channels: [
      {
        id: 10,
        width: 1,
        height: 2,
        stride: 8,
        data: new Uint8Array([240, 20, 30, 128, 0, 0, 0, 0, 10, 40, 230, 255, 0, 0, 0, 0])
      }
    ]
  }))
  const fallback = vi.fn()
  factoryOverride.mockReturnValueOnce({
    heif_context_alloc: () => context,
    heif_context_read_from_memory: () => ({ code: { value: 0 } }),
    heif_context_get_primary_image_handle: () => handle,
    heif_context_get_list_of_top_level_image_IDs: fallback,
    heif_image_handle_get_width: () => 1,
    heif_image_handle_get_height: () => 2,
    heif_js_decode_image2: decode,
    heif_colorspace: { heif_colorspace_RGB: 1 },
    heif_chroma: { heif_chroma_interleaved_RGBA: 11 },
    heif_channel: { heif_channel_interleaved: 10 },
    heif_image_release: releaseImage,
    heif_image_handle_release: releaseHandle,
    heif_context_free: freeContext
  })
  const png = await transcodeHeifToPng(readFileSync('tests/fixtures/heif/quadrants.heic'))
  const rgba = await sharp(png.content).raw().toBuffer()
  expect([...rgba]).toEqual([240, 20, 30, 128, 10, 40, 230, 255])
  expect([png.width, png.height]).toEqual([1, 2])
  expect(fallback).not.toHaveBeenCalled()
  expect(decode).toHaveBeenCalledExactlyOnceWith(handle, 1, 11)
  expect(releaseImage).toHaveBeenCalledWith(image)
  expect(releaseHandle).toHaveBeenCalledWith(handle)
  expect(freeContext).toHaveBeenCalledWith(context)
})

function mockDecodedHeifFrame(width: number, height: number, data: Uint8Array) {
  const handle = {},
    image = {},
    context = {}
  factoryOverride.mockReturnValueOnce({
    heif_context_alloc: () => context,
    heif_context_read_from_memory: () => ({ code: { value: 0 } }),
    heif_context_get_primary_image_handle: () => handle,
    heif_context_get_list_of_top_level_image_IDs: () => [],
    heif_image_handle_get_width: () => width,
    heif_image_handle_get_height: () => height,
    heif_js_decode_image2: () => ({
      image,
      channels: [{ id: 10, width, height, stride: width * 4, data }]
    }),
    heif_colorspace: { heif_colorspace_RGB: 1 },
    heif_chroma: { heif_chroma_interleaved_RGBA: 11 },
    heif_channel: { heif_channel_interleaved: 10 },
    heif_image_release: vi.fn(),
    heif_image_handle_release: vi.fn(),
    heif_context_free: vi.fn()
  })
}

it('downscales a 48 MP noisy HEIF frame to fit HEIF_MAX_BYTES with matching PNG metadata', async () => {
  const width = 8064
  const height = 6048
  const data = new Uint8Array(width * height * 4)
  const words = new Uint32Array(data.buffer)
  let state = 0x12345678
  for (let i = 0; i < words.length; i++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    words[i] = (state | 0xff000000) >>> 0
  }
  mockDecodedHeifFrame(width, height, data)

  const png = await transcodeHeifToPng(readFileSync('tests/fixtures/heif/quadrants.heic'))
  const meta = await sharp(png.content).metadata()

  expect(png.mediaType).toBe('image/png')
  expect(png.content.byteLength).toBeLessThanOrEqual(HEIF_MAX_BYTES)
  expect([png.width, png.height]).toEqual([4096, 3072])
  expect(meta).toMatchObject({ format: 'png', width: 4096, height: 3072 })
}, 15_000)

it('keeps full resolution for a 12 MP HEIF frame within the PNG pixel cap', async () => {
  const width = 4032
  const height = 3024
  const data = new Uint8Array(width * height * 4)
  data.fill(255)
  mockDecodedHeifFrame(width, height, data)

  const png = await transcodeHeifToPng(readFileSync('tests/fixtures/heif/quadrants.heic'))
  const meta = await sharp(png.content).metadata()

  expect(png.mediaType).toBe('image/png')
  expect(png.content.byteLength).toBeLessThanOrEqual(HEIF_MAX_BYTES)
  expect([png.width, png.height]).toEqual([width, height])
  expect(meta).toMatchObject({ format: 'png', width, height })
}, 15_000)

it('reports decoder initialization failure without leaking its native diagnostic', async () => {
  factoryOverride.mockImplementationOnce(() => {
    throw new Error('/private/secret: native diagnostic')
  })
  await expect(transcodeHeifToPng(readFileSync('tests/fixtures/heif/quadrants.heic'))).rejects.toMatchObject({
    code: 'FILE_HEIF_UNAVAILABLE',
    message: 'FILE_HEIF_UNAVAILABLE'
  })
})
