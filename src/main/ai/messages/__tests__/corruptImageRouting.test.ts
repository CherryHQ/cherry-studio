import sharp from 'sharp'
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({ loggerService: { withContext: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }) } }))
const { files } = vi.hoisted(() => ({ files: new Map<string, Buffer>() }))
vi.mock('@application', () => ({
  application: {
    get: () => ({
      read: async (id: string) => ({ content: files.get(id)!.toString('base64'), mime: 'image/png' }),
      getById: async () => ({ ext: 'png' })
    })
  }
}))
vi.mock('@main/utils/file', () => ({
  read: async (path: string) => ({ data: files.get(path)!.toString('base64'), mime: 'image/png' })
}))
vi.mock('../attachmentTextExtraction', () => ({ extractDocumentText: vi.fn(), noExtractableTextNote: vi.fn() }))

import { prepareChatMessages } from '../attachmentRouting'
import { decodeBmpToRgba } from '../bmpDecoder'
import { materializeNativeFilePart } from '../fileProcessor'

let valid: Buffer
let corrupt: Buffer
beforeAll(async () => {
  valid = await sharp({ create: { width: 120, height: 50, channels: 3, background: '#7f521e' } })
    .png()
    .toBuffer()
  corrupt = valid.subarray(0, Math.floor(valid.length / 2))
  files.set('/broken.png', corrupt)
  files.set('broken-entry', corrupt)
})
const context = {
  attachments: [],
  nativeSupport: { image: true, pdf: false, audio: false, video: false },
  isToolCapable: false
}

describe('normal chat corrupt image handling', () => {
  it.each(['file', 'entry', 'data'] as const)(
    'uses an explicit note for %s history and leaves stored content intact',
    async (kind) => {
      const part = {
        type: 'file' as const,
        filename: 'broken.png',
        mediaType: 'image/png',
        url: kind === 'data' ? `data:image/png;base64,${corrupt.toString('base64')}` : 'file:///broken.png',
        ...(kind === 'entry' ? { providerMetadata: { cherry: { fileEntryId: 'broken-entry' } } } : {})
      }
      const messages = [
        { id: 'old', role: 'user' as const, parts: [part] },
        { id: 'new', role: 'user' as const, parts: [{ type: 'text' as const, text: 'Next question without an image' }] }
      ]
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      const stored = structuredClone(messages)
      const out = await prepareChatMessages(messages, context)
      expect(out[0].parts).toEqual([{ type: 'text', text: 'Attached file "broken.png": [could not read this file].' }])
      expect(out[1]).toEqual(messages[1])
      expect(messages).toEqual(stored)
      // The same input on the current turn receives the same explicit fallback.
      expect((await prepareChatMessages([messages[0]], context))[0].parts).toEqual(out[0].parts)
    }
  )

  it.each(['png', 'jpeg', 'webp', 'gif'] as const)('keeps valid %s byte-for-byte', async (format) => {
    const bytes = await sharp(valid).toFormat(format).toBuffer()
    const part = {
      type: 'file' as const,
      filename: `valid.${format}`,
      mediaType: `image/${format}`,
      url: `data:image/${format};base64,${bytes.toString('base64')}`
    }
    expect(await materializeNativeFilePart(part)).toEqual(part)
  })

  it('keeps valid percent-encoded image data unchanged', async () => {
    const url = 'data:image/png,' + [...valid].map((b) => '%' + b.toString(16).padStart(2, '0')).join('')
    const part = { type: 'file' as const, mediaType: 'image/png', url }
    expect(await materializeNativeFilePart(part)).toEqual(part)
  })

  it('accepts a valid JPEG with trailing padding', async () => {
    const bytes = Buffer.concat([await sharp(valid).jpeg().toBuffer(), Buffer.from([0, 0, 0])])
    const part = {
      type: 'file' as const,
      mediaType: 'image/jpeg',
      url: `data:image/jpeg;base64,${bytes.toString('base64')}`
    }
    expect(await materializeNativeFilePart(part)).toEqual(part)
  })

  it('documents strict-vs-tolerant decoding of a truncated PNG', async () => {
    await expect(sharp(corrupt, { failOn: 'none' }).stats()).resolves.toBeDefined()
    await expect(sharp(corrupt, { failOn: 'error' }).stats()).rejects.toThrow()
  })

  it('leaves remote images untouched', async () => {
    const part = { type: 'file' as const, mediaType: 'image/png', url: 'https://example.com/image.png' }
    expect(await materializeNativeFilePart(part)).toEqual(part)
  })

  it('drops local bytes that no supported format can hold', async () => {
    const part = { type: 'file' as const, mediaType: 'image/avif', url: 'data:image/avif;base64,AAA' }
    expect(await materializeNativeFilePart(part)).toBeNull()
  })

  it('re-encodes a BMP attachment to a format providers accept', async () => {
    const out = await materializeNativeFilePart(bmpPart('screenshot.bmp', bmp24(2, 2, [204, 102, 51])))
    expect(out?.mediaType).toBe('image/png')
    const bytes = Buffer.from(out!.url.slice(out!.url.indexOf(',') + 1), 'base64')
    const metadata = await sharp(bytes).metadata()
    expect(metadata.format).toBe('png')
    expect([metadata.width, metadata.height]).toEqual([2, 2])
  })

  it('keeps 24-bit BMP channel order and treats it as opaque', async () => {
    // BI_RGB has no alpha channel; providers must not receive a see-through image.
    expect(await readPixels(await materializeBmp(bmp24(1, 1, [204, 102, 51])))).toEqual([204, 102, 51, 255])
  })

  it('treats the reserved byte of a 32-bit BI_RGB BMP as opaque', async () => {
    // The fourth byte of a BI_RGB 32-bit file is reserved, not alpha.
    expect(await readPixels(await materializeBmp(bmp32Rgb(1, 1, [10, 20, 30, 128])))).toEqual([10, 20, 30, 255])
  })

  it('keeps colour and opacity of a V4 BI_BITFIELDS BMP', async () => {
    // Real V4 layout: 108-byte header, masks inline, colour space at 70, pixels at 122.
    const bmp = bmpBitfieldsV(108, 1, 1, [[[10, 20, 30, 255]]])
    expect(await readPixels(await materializeBmp(bmp))).toEqual([10, 20, 30, 255])
  })

  it('keeps colour and opacity of a V5 BI_BITFIELDS BMP', async () => {
    const bmp = bmpBitfieldsV(124, 1, 1, [[[10, 20, 30, 200]]])
    expect(await readPixels(await materializeBmp(bmp))).toEqual([10, 20, 30, 200])
  })

  it('keeps a pixel whose declared alpha mask yields zero', async () => {
    const bmp = bmpBitfieldsV(108, 1, 1, [[[10, 20, 30, 0]]])
    expect(await readPixels(await materializeBmp(bmp))).toEqual([10, 20, 30, 0])
  })

  it('reads a V4 bitmap from the declared offset, bottom-up', async () => {
    const pixels: Rgba[][] = [
      [
        [1, 2, 3, 255],
        [4, 5, 6, 255],
        [7, 8, 9, 255]
      ],
      [
        [10, 11, 12, 255],
        [13, 14, 15, 255],
        [16, 17, 18, 255]
      ]
    ]
    const bmp = bmpBitfieldsV(108, 3, 2, pixels)
    expect(await readPixels(await materializeBmp(bmp))).toEqual([
      1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255, 13, 14, 15, 255, 16, 17, 18, 255
    ])
  })

  it('reads a top-down bitmap in file order', async () => {
    const pixels: Rgba[][] = [
      [
        [1, 2, 3, 255],
        [4, 5, 6, 255]
      ],
      [
        [7, 8, 9, 255],
        [10, 11, 12, 255]
      ]
    ]
    const bmp = bmpBitfieldsV(108, 2, 2, pixels, { topDown: true })
    expect(await readPixels(await materializeBmp(bmp))).toEqual([
      1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255
    ])
  })

  it('skips the row padding of a 24-bit bitmap', async () => {
    // 3 px per row is 9 bytes, padded to 12; reading 9 would shear the rows.
    const bmp = bmp24(3, 2, [204, 102, 51])
    expect(await readPixels(await materializeBmp(bmp))).toEqual(new Array(6).fill([204, 102, 51, 255]).flat())
  })

  it('treats a 40-byte BITFIELDS header without an alpha mask as opaque', async () => {
    expect(await readPixels(await materializeBmp(bmpBitfieldsNoAlpha(1, 1, [10, 20, 30])))).toEqual([10, 20, 30, 255])
  })

  it('rejects a BMP that declares more pixels than the budget before decoding', async () => {
    const header = bmp24(1, 1, [0, 0, 0])
    header.writeInt32LE(20000, 18)
    header.writeInt32LE(20000, 22)
    expect(decodeBmpToRgba(header, 100_000_000)).toBeNull()
    expect(await materializeNativeFilePart(bmpPart('huge.bmp', header))).toBeNull()
  })

  it('rejects a BMP whose pixel data falls outside the file', async () => {
    const truncated = bmp24(4, 4, [0, 0, 0]).subarray(0, 60)
    expect(decodeBmpToRgba(truncated, 100_000_000)).toBeNull()
  })

  it('rejects BMP layouts it cannot decode exactly', () => {
    const rle = bmp24(2, 2, [0, 0, 0])
    rle.writeUInt32LE(1, 30) // BI_RLE8
    expect(decodeBmpToRgba(rle, 100_000_000)).toBeNull()

    const noMasks = bmpBitfieldsNoAlpha(1, 1, [0, 0, 0])
    noMasks.writeUInt32LE(0, 54)
    expect(decodeBmpToRgba(noMasks, 100_000_000)).toBeNull()

    const overlapping = bmpBitfieldsV(108, 1, 1, [[[0, 0, 0, 0]]])
    overlapping.writeUInt32LE(0x0000f000, 54)
    overlapping.writeUInt32LE(0x00000f00, 58)
    overlapping.writeUInt32LE(0x000000f0, 62)
    overlapping.writeUInt32LE(0x0000000f, 66) // alpha shares no bits, masks are valid
    expect(decodeBmpToRgba(overlapping, 100_000_000)).not.toBeNull()
    overlapping.writeUInt32LE(0x00000ff0, 66) // now it overlaps blue
    expect(decodeBmpToRgba(overlapping, 100_000_000)).toBeNull()
  })

  it('keeps transparency by re-encoding to PNG when the source has an alpha channel', async () => {
    const tiff = await sharp({
      create: { width: 3, height: 2, channels: 4, background: { r: 20, g: 80, b: 160, alpha: 0.4 } }
    })
      .tiff({ compression: 'lzw' })
      .toBuffer()
    const part = {
      type: 'file' as const,
      filename: 'logo.tiff',
      mediaType: 'image/tiff',
      url: `data:image/tiff;base64,${tiff.toString('base64')}`
    }
    const out = await materializeNativeFilePart(part)
    expect(out?.mediaType).toBe('image/png')
    const bytes = Buffer.from(out!.url.slice(out!.url.indexOf(',') + 1), 'base64')
    const metadata = await sharp(bytes).metadata()
    expect(metadata.format).toBe('png')
    expect(metadata.hasAlpha).toBe(true)
  })
})

type Rgb = [number, number, number]
type Rgba = [number, number, number, number]

function bmpPart(filename: string, bytes: Buffer) {
  return {
    type: 'file' as const,
    filename,
    mediaType: 'image/bmp',
    url: `data:image/bmp;base64,${bytes.toString('base64')}`
  }
}

async function materializeBmp(bytes: Buffer): Promise<string> {
  const out = await materializeNativeFilePart(bmpPart('fixture.bmp', bytes))
  expect(out?.mediaType).toBe('image/png')
  return out!.url
}

async function readPixels(url: string): Promise<number[]> {
  const bytes = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')
  return [...(await sharp(bytes).ensureAlpha().raw().toBuffer())]
}

/** No encoder in sharp produces BMP, so build the header and rows by hand. */
function bmp24(width: number, height: number, [red, green, blue]: Rgb, { topDown = false } = {}): Buffer {
  const rowSize = Math.ceil((width * 3) / 4) * 4
  const pixelBytes = rowSize * height
  const buffer = Buffer.alloc(54 + pixelBytes)
  writeFileHeader(buffer, 54)
  writeInfoHeader(buffer, { width, height, bitCount: 24, compression: 0, imageSize: pixelBytes })
  for (let row = 0; row < height; row++) {
    const start = 54 + (topDown ? row : height - 1 - row) * rowSize
    for (let column = 0; column < width; column++) {
      const offset = start + column * 3
      buffer[offset] = blue
      buffer[offset + 1] = green
      buffer[offset + 2] = red
    }
  }
  return buffer
}

/** 32-bit BI_RGB: BGRA order, fourth byte reserved (a real file usually leaves it zero). */
function bmp32Rgb(width: number, height: number, [red, green, blue, reserved]: Rgba): Buffer {
  const pixelBytes = width * height * 4
  const buffer = Buffer.alloc(54 + pixelBytes)
  writeFileHeader(buffer, 54)
  writeInfoHeader(buffer, { width, height, bitCount: 32, compression: 0, imageSize: pixelBytes })
  for (let pixel = 0; pixel < width * height; pixel++) {
    const offset = 54 + pixel * 4
    buffer[offset] = blue
    buffer[offset + 1] = green
    buffer[offset + 2] = red
    buffer[offset + 3] = reserved
  }
  return buffer
}

/**
 * V4/V5 `BI_BITFIELDS`: masks inside the header, a colour-space field at byte 70
 * and pixel data at the offset the file header declares (122 / 138).
 */
function bmpBitfieldsV(
  headerSize: 108 | 124,
  width: number,
  height: number,
  pixels: Rgba[][],
  { topDown = false } = {}
): Buffer {
  const pixelOffset = 14 + headerSize
  const pixelBytes = width * height * 4
  const buffer = Buffer.alloc(pixelOffset + pixelBytes)
  writeFileHeader(buffer, pixelOffset)
  writeInfoHeader(buffer, {
    width,
    height: topDown ? -height : height,
    bitCount: 32,
    compression: 3,
    imageSize: pixelBytes,
    headerSize
  })
  buffer.writeUInt32LE(0x00ff0000, 54)
  buffer.writeUInt32LE(0x0000ff00, 58)
  buffer.writeUInt32LE(0x000000ff, 62)
  buffer.writeUInt32LE(0xff000000, 66)
  // sRGB as a little-endian tag — exactly where a 40-byte-header decoder reads pixels.
  buffer.writeUInt32LE(0x73524742, 70)
  for (let row = 0; row < height; row++) {
    const start = pixelOffset + (topDown ? row : height - 1 - row) * width * 4
    for (let column = 0; column < width; column++) {
      const [red, green, blue, alpha] = pixels[row][column]
      buffer.writeUInt32LE(((alpha << 24) | (red << 16) | (green << 8) | blue) >>> 0, start + column * 4)
    }
  }
  return buffer
}

/** 40-byte header plus three mask words: colour masks, no declared alpha. */
function bmpBitfieldsNoAlpha(width: number, height: number, [red, green, blue]: Rgb): Buffer {
  const pixelOffset = 54 + 12
  const pixelBytes = width * height * 4
  const buffer = Buffer.alloc(pixelOffset + pixelBytes)
  writeFileHeader(buffer, pixelOffset)
  writeInfoHeader(buffer, { width, height, bitCount: 32, compression: 3, imageSize: pixelBytes })
  buffer.writeUInt32LE(0x00ff0000, 54)
  buffer.writeUInt32LE(0x0000ff00, 58)
  buffer.writeUInt32LE(0x000000ff, 62)
  for (let pixel = 0; pixel < width * height; pixel++) {
    buffer.writeUInt32LE(((red << 16) | (green << 8) | blue) >>> 0, pixelOffset + pixel * 4)
  }
  return buffer
}

function writeFileHeader(buffer: Buffer, pixelOffset: number): void {
  buffer.write('BM', 0, 'ascii')
  buffer.writeUInt32LE(buffer.length, 2)
  buffer.writeUInt32LE(pixelOffset, 10)
}

function writeInfoHeader(
  buffer: Buffer,
  options: {
    width: number
    height: number
    bitCount: number
    compression: number
    imageSize: number
    headerSize?: number
  }
): void {
  const { width, height, bitCount, compression, imageSize, headerSize = 40 } = options
  buffer.writeUInt32LE(headerSize, 14)
  buffer.writeInt32LE(width, 18)
  buffer.writeInt32LE(height, 22)
  buffer.writeUInt16LE(1, 26)
  buffer.writeUInt16LE(bitCount, 28)
  buffer.writeUInt32LE(compression, 30)
  buffer.writeUInt32LE(imageSize, 34)
}
