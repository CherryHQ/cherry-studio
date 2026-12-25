import UPNG from '@pdf-lib/upng'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import {
  clampImageForModel,
  compactHistoricalImage,
  cropPng,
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

    const out = await clampImageForModel(bytes)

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

    const out = await clampImageForModel(bytes)

    const decoded = UPNG.decode(out!.buffer.slice(out!.byteOffset, out!.byteOffset + out!.byteLength) as ArrayBuffer)
    expect(decoded.width).toBe(2000)
    expect(decoded.height).toBe(667)
    expect(decoded.frames.map((entry) => entry.delay)).toEqual([100, 200])
    expect(UPNG.toRGBA8(decoded)).toHaveLength(2)
  })

  it('throws on undecodable input', async () => {
    await expect(clampImageForModel(new Uint8Array([1, 2, 3]))).rejects.toThrow()
  })

  it('refuses an APNG whose aggregate frame expansion exceeds the decode budget', async () => {
    // A small file can declare a huge canvas and many frames: decoding would expand
    // width × height × frames RGBA buffers in memory (here 72M pixels ≈ 288 MB).
    // The budget must reject it from the header alone, before any decode work.
    const big = await sharp({ create: { width: 3000, height: 3000, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer()
    const bytes = makeRepeatedFrameApng(big, 8)

    await expect(clampImageForModel(bytes)).rejects.toThrow(ImageDecodeBudgetError)
  })

  it('counts actual frame records when acTL understates the frame count', async () => {
    // 2001×100×320 frames is just over budget while the declared single frame is far
    // below it, so trusting acTL would let the expansion through.
    const wide = await sharp({ create: { width: 2001, height: 100, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer()
    const bytes = makeRepeatedFrameApng(wide, 320, 1)

    await expect(clampImageForModel(bytes)).rejects.toThrow(ImageDecodeBudgetError)
  })
})

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(4 + 4 + data.length + 4)
  chunk.writeUInt32BE(data.length, 0)
  chunk.write(type, 4, 'ascii')
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length)
  return chunk
}

function fctlChunk(sequenceNumber: number, width: number, height: number): Buffer {
  const data = Buffer.alloc(26)
  data.writeUInt32BE(sequenceNumber, 0)
  data.writeUInt32BE(width, 4)
  data.writeUInt32BE(height, 8)
  data.writeUInt16BE(100, 20)
  data.writeUInt16BE(1000, 22)
  return pngChunk('fcTL', data)
}

/** Build a valid APNG by repeating the source PNG's compressed image data, with a mutable declared count. */
function makeRepeatedFrameApng(png: Buffer, frameCount: number, declaredFrameCount = frameCount): Buffer {
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  let offset = 8
  let firstIdat = -1
  let iend = -1
  const idatPayloads: Buffer[] = []
  while (offset < png.length) {
    const length = png.readUInt32BE(offset)
    const type = png.toString('ascii', offset + 4, offset + 8)
    if (type === 'IDAT') {
      if (firstIdat < 0) firstIdat = offset
      idatPayloads.push(png.subarray(offset + 8, offset + 8 + length))
    }
    if (type === 'IEND') {
      iend = offset
      break
    }
    offset += length + 12
  }
  if (firstIdat < 0 || iend < 0) throw new Error('fixture PNG is missing image data')

  const actlData = Buffer.alloc(8)
  actlData.writeUInt32BE(declaredFrameCount, 0)
  const imageData = Buffer.concat(idatPayloads)
  const parts = [
    png.subarray(0, firstIdat),
    pngChunk('acTL', actlData),
    fctlChunk(0, width, height),
    png.subarray(firstIdat, iend)
  ]
  let sequenceNumber = 1
  for (let frame = 1; frame < frameCount; frame++) {
    parts.push(fctlChunk(sequenceNumber++, width, height))
    const frameData = Buffer.alloc(4 + imageData.length)
    frameData.writeUInt32BE(sequenceNumber++, 0)
    imageData.copy(frameData, 4)
    parts.push(pngChunk('fdAT', frameData))
  }
  parts.push(png.subarray(iend))
  return Buffer.concat(parts)
}

describe('padApng', () => {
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
})
