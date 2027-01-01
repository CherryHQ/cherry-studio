import { crc32 } from 'node:zlib'

import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import {
  clampImageForModel,
  compactHistoricalImage,
  cropPng,
  fitImageToWireBudget,
  reencodeAsJpeg,
  reencodeImageSameDimensions,
  transcodeToEntityWebp,
  transcodeToPng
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

describe('transcodeToPng', () => {
  it.each([
    ['jpeg', 6, 80, 20, 40, 'red'],
    ['webp', 6, 20, 10, 20, 'red'],
    ['png', 2, 80, 40, 20, 'blue']
  ] as const)(
    'applies the display orientation to %s pixels before OCR',
    async (format, orientation, limit, width, height, topLeft) => {
      const input = await sharp(await makeTwoTonePng())
        .withMetadata({ orientation })
        .toFormat(format)
        .toBuffer()
      const output = await transcodeToPng(input, limit)

      expect(await sharp(output).metadata()).toMatchObject({ format: 'png', width, height })
      const [red, , blue] = await sharp(output).raw().toBuffer()
      expect(red > blue ? 'red' : 'blue').toBe(topLeft)
    }
  )

  it('re-encodes APNG to static PNG when forceStaticPng is enabled', async () => {
    const chunk = (name: string, data: Buffer) => {
      const type = Buffer.from(name, 'ascii')
      const len = Buffer.alloc(4)
      len.writeUInt32BE(data.length, 0)
      const crc = Buffer.alloc(4)
      crc.writeUInt32BE(crc32(Buffer.concat([type, data])) >>> 0, 0)
      return Buffer.concat([len, type, data, crc])
    }
    const png1 = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer()
    const png2 = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#00ff00' } })
      .png()
      .toBuffer()
    let idat2 = Buffer.alloc(0)
    for (let off = 8; off < png2.length;) {
      const l = png2.readUInt32BE(off)
      if (png2.subarray(off + 4, off + 8).toString('ascii') === 'IDAT') idat2 = png2.subarray(off + 8, off + 8 + l)
      off += 12 + l
    }
    const actl = Buffer.alloc(8)
    actl.writeUInt32BE(2, 0)
    const fctl0 = Buffer.alloc(26)
    fctl0.writeUInt32BE(0, 0)
    fctl0.writeUInt32BE(8, 4)
    fctl0.writeUInt32BE(8, 8)
    fctl0.writeUInt16BE(1, 20)
    fctl0.writeUInt16BE(10, 22)
    const fctl1 = Buffer.from(fctl0)
    fctl1.writeUInt32BE(1, 0)
    const fdat = Buffer.alloc(4 + idat2.length)
    fdat.writeUInt32BE(2, 0)
    idat2.copy(fdat, 4)
    const apng = Buffer.concat([
      png1.subarray(0, 33),
      chunk('acTL', actl),
      chunk('fcTL', fctl0),
      png1.subarray(33, png1.length - 12),
      chunk('fcTL', fctl1),
      chunk('fdAT', fdat),
      png1.subarray(png1.length - 12)
    ])

    const output = await transcodeToPng(apng, { forceStaticPng: true })
    expect(Buffer.from(output).includes(Buffer.from('acTL', 'ascii'))).toBe(false)
    expect(Buffer.from(output).includes(Buffer.from('fdAT', 'ascii'))).toBe(false)
    expect(await sharp(output).metadata()).toMatchObject({ format: 'png', width: 8, height: 8 })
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
