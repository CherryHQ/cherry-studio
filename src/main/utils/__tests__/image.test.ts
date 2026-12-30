import UPNG from '@pdf-lib/upng'
import { makeRepeatedFrameApng } from '@test-helpers/file/animatedPng'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'

import {
  clampImageForModel,
  compactHistoricalImage,
  cropPng,
  fitImageToWireBudget,
  ImageDecodeBudgetError,
  padApng,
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

  it('returns null for an animated WebP whose frames already fit', async () => {
    const raw = Buffer.concat([
      Buffer.alloc(1000 * 1000 * 4, 80),
      Buffer.alloc(1000 * 1000 * 4, 160),
      Buffer.alloc(1000 * 1000 * 4, 240)
    ])
    const bytes = await sharp(raw, { raw: { width: 1000, height: 3000, channels: 4, pageHeight: 1000 } })
      .webp({ delay: [100, 100, 100] })
      .toBuffer()

    await expect(clampImageForModel(bytes)).resolves.toBeNull()
  })

  it('applies EXIF orientation before resizing a JPEG', async () => {
    const bytes = await sharp({ create: { width: 4000, height: 1000, channels: 3, background: '#ff0000' } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer()

    const out = await clampImageForModel(bytes, 2000, 'preserve')

    expect(await sharp(out!).metadata()).toMatchObject({ format: 'jpeg', width: 500, height: 2000 })
  })

  it('preserves APNG frames and delays while resizing', async () => {
    const width = 3000
    const height = 1000
    const frame = (red: number) => {
      const rgba = new Uint8Array(width * height * 4)
      for (let index = 0; index < rgba.length; index += 4) {
        rgba[index] = red
        rgba[index + 3] = 255
      }
      return rgba.buffer
    }
    const bytes = Buffer.from(UPNG.encode([frame(40), frame(200)], width, height, 0, [100, 200]))

    const out = await clampImageForModel(bytes, 2000, 'preserve')

    const decoded = UPNG.decode(out!.buffer.slice(out!.byteOffset, out!.byteOffset + out!.byteLength) as ArrayBuffer)
    expect(decoded.width).toBe(2000)
    expect(decoded.height).toBe(667)
    expect(decoded.frames.map((entry) => entry.delay)).toEqual([100, 200])
    expect(UPNG.toRGBA8(decoded)).toHaveLength(2)
  })

  it('throws on undecodable input', async () => {
    await expect(clampImageForModel(new Uint8Array([1, 2, 3]))).rejects.toThrow()
  })

  it('retains both edges of every panoramic APNG frame when the resized height rounds up', async () => {
    const width = 6000
    const height = 5
    const frame = (green: number) => {
      const rgba = new Uint8Array(width * height * 4)
      for (let pixel = 0; pixel < width * height; pixel++) {
        const x = pixel % width
        rgba.set([x < 100 ? 255 : 0, green, x >= width - 100 ? 255 : 0, 255], pixel * 4)
      }
      return rgba.buffer
    }
    const bytes = Buffer.from(UPNG.encode([frame(0), frame(255)], width, height, 0, [100, 200]))

    const out = await clampImageForModel(bytes, 2000, 'preserve')

    const decoded = UPNG.decode(out!.buffer.slice(out!.byteOffset, out!.byteOffset + out!.byteLength) as ArrayBuffer)
    expect([decoded.width, decoded.height]).toEqual([2000, 2])
    const frames = UPNG.toRGBA8(decoded)
    expect(frames).toHaveLength(2)
    for (const [index, data] of frames.entries()) {
      const pixels = new Uint8Array(data)
      expect([...pixels.slice(0, 4)]).toEqual([255, index * 255, 0, 255])
      expect([...pixels.slice(-4)]).toEqual([0, index * 255, 255, 255])
    }
  })

  it('counts decoder buffers before expanding an APNG whose frame pixels alone would fit', async () => {
    const png = await sharp({ create: { width: 3000, height: 3000, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer()
    const bytes = makeRepeatedFrameApng(png, 2)
    // Two input and two output frames account for only 26M pixels, but the decoder
    // also retains inflated scanlines and multiple full-size compositing canvases.
    const decode = vi.spyOn(UPNG, 'decode').mockImplementation(() => {
      throw new Error('unexpected APNG decode')
    })
    try {
      await expect(clampImageForModel(bytes, 2000, 'preserve')).rejects.toThrow(ImageDecodeBudgetError)
      expect(decode).not.toHaveBeenCalled()
    } finally {
      decode.mockRestore()
    }
  })

  it('keeps the first-frame resize for tool results without expanding the animation', async () => {
    const png = await sharp({ create: { width: 2100, height: 12, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer()
    const out = await clampImageForModel(makeRepeatedFrameApng(png, 2))
    expect(await sharp(out!).metadata()).toMatchObject({ width: 2000, height: 11 })
    expect(Buffer.from(out!).includes('acTL')).toBe(false)
  })

  it('refuses an APNG whose aggregate frame expansion exceeds the decode budget', async () => {
    // A small file can declare a huge canvas and many frames: decoding would expand
    // width × height × frames RGBA buffers in memory (here 72M pixels ≈ 288 MB).
    // The budget must reject it from the header alone, before any decode work.
    const big = await sharp({ create: { width: 3000, height: 3000, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer()
    const bytes = makeRepeatedFrameApng(big, 8)

    await expect(clampImageForModel(bytes, 2000, 'preserve')).rejects.toThrow(ImageDecodeBudgetError)
  })

  it('counts actual frame records when acTL understates the frame count', async () => {
    // 2001×100×320 frames is just over budget while the declared single frame is far
    // below it, so trusting acTL would let the expansion through.
    const wide = await sharp({ create: { width: 2001, height: 100, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer()
    const bytes = makeRepeatedFrameApng(wide, 320, 1)

    await expect(clampImageForModel(bytes, 2000, 'preserve')).rejects.toThrow(ImageDecodeBudgetError)
  })
})

describe('padApng', () => {
  it('rejects excessive frame counts even when tiny canvases fit the pixel budget', async () => {
    const bytes = makeRepeatedFrameApng(PNG_1X1, 4097)
    await expect(padApng(bytes, 1, 1, 15, 15)).rejects.toThrow(ImageDecodeBudgetError)
  })

  it('refuses output whose padded frames exceed the decode budget before decoding', async () => {
    // Source and padded output are each under budget (12M and 60M pixels), but
    // both frame sets coexist during padding and their 72M-pixel total is not.
    const narrow = await sharp({ create: { width: 2000, height: 3, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer()
    const bytes = makeRepeatedFrameApng(narrow, 2000)

    await expect(padApng(bytes, 2000, 3, 2000, 15)).rejects.toThrow(ImageDecodeBudgetError)
  })

  const frame = (red: number, width: number, height: number) => {
    const rgba = new Uint8Array(width * height * 4)
    for (let index = 0; index < rgba.length; index += 4) {
      rgba[index] = red
      rgba[index + 3] = 255
    }
    return rgba.buffer
  }

  it('pads every frame to the target dimensions without dropping the animation', async () => {
    const width = 20
    const height = 4
    const bytes = Buffer.from(
      UPNG.encode([frame(40, width, height), frame(200, width, height)], width, height, 0, [100, 200])
    )

    const out = await padApng(bytes, width, height, 20, 15)

    const decoded = UPNG.decode(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer)
    expect(decoded.width).toBe(20)
    expect(decoded.height).toBe(15)
    expect(decoded.frames.map((entry) => entry.delay)).toEqual([100, 200])
    const rgba8 = UPNG.toRGBA8(decoded)
    expect(rgba8).toHaveLength(2)
    // First frame keeps its red level inside the centered content region (5 padding rows on top);
    // the padding rows themselves are white.
    const first = new Uint8Array(rgba8[0])
    expect(first[5 * 20 * 4]).toBe(40)
    expect([first[0], first[1], first[2], first[3]]).toEqual([255, 255, 255, 255])
    const paddingPixel = (15 - 1) * 20 * 4
    expect([first[paddingPixel], first[paddingPixel + 1], first[paddingPixel + 2], first[paddingPixel + 3]]).toEqual([
      255, 255, 255, 255
    ])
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

describe('animated image guards', () => {
  it('keeps APNG frames intact in current and historical image budget passes', async () => {
    const bytes = makeRepeatedFrameApng(await makeTwoTonePng(), 2)
    await expect(reencodeImageSameDimensions(bytes)).resolves.toBeNull()
    await expect(compactHistoricalImage(bytes)).resolves.toBeNull()
    await expect(fitImageToWireBudget(bytes, 64 * 1024)).resolves.toBeNull()
  })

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
