import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { crc32 } from 'node:zlib'

import { fileTypeFromBuffer } from 'file-type'
import sharp from 'sharp'
import type * as SharpModule from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { FileUIPart } from '@shared/data/types/message'

const sharpCalls = vi.hoisted(() => ({ count: 0 }))
vi.mock('sharp', async (importOriginal) => {
  const actual = (await importOriginal<typeof SharpModule>()).default
  // A proxy keeps `sharp.prototype` spies working while counting decoder instances.
  const counted = new Proxy(actual, {
    apply: (target, self, args) => {
      sharpCalls.count++
      return Reflect.apply(target, self, args)
    }
  })
  return { default: counted }
})

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }
}))

const { readMock } = vi.hoisted(() => ({
  readMock: vi.fn<(id: string, options: { encoding: 'base64' }) => Promise<{ content: string; mime: string }>>()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const overrides = { FileManager: { read: readMock } } as Parameters<typeof mockApplicationFactory>[0]
  return mockApplicationFactory(overrides)
})

import { makeWhiteLetterPng } from '../../__tests__/fixtures/transparentPng'
import { CompressedImageCache, compressImagePayload, materializeNativeFilePart } from '../fileProcessor'

const filePart = (p: Partial<FileUIPart>): FileUIPart => ({
  type: 'file',
  url: '',
  mediaType: 'application/octet-stream',
  ...p
})

describe('materializeNativeFilePart — file:// inline', () => {
  let tmpDir: string
  let imgPath: string

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-fp-'))
    imgPath = path.join(tmpDir, 'pixel.png')
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64'
    )
    await fs.writeFile(imgPath, png)
  })

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('rewrites a file:// URL to a base64 data URL', async () => {
    const out = await materializeNativeFilePart(
      filePart({ url: `file://${imgPath}`, mediaType: 'image/png', filename: 'pixel.png' })
    )
    expect(out?.url.startsWith('data:image/png;base64,')).toBe(true)
  })

  it('sends the oriented primary image as a standalone JPEG when a .jpg contains MPO data', async () => {
    const mpo = await fs.readFile(new URL('./fixtures/two-images.mpo', import.meta.url))
    const mislabeled = path.join(tmpDir, 'photo.jpg')
    await fs.writeFile(mislabeled, mpo)

    const part = await materializeNativeFilePart(
      filePart({ url: pathToFileURL(mislabeled).href, mediaType: 'image/jpeg', filename: 'photo.jpg' })
    )

    expect(part?.mediaType).toBe('image/jpeg')
    expect(part?.url).toMatch(/^data:image\/jpeg;base64,/)
    const bytes = Buffer.from(part!.url.split(',')[1], 'base64')
    expect(bytes.includes('MPF\0')).toBe(false)
    expect(await sharp(bytes).metadata()).toMatchObject({ format: 'jpeg', width: 48, height: 120 })
    expect(await fs.readFile(mislabeled)).toEqual(mpo)
  })

  it('normalizes a bare-extension mediaType (.png) from the on-disk file', async () => {
    const out = await materializeNativeFilePart(filePart({ url: `file://${imgPath}`, mediaType: '.png' }))
    expect(out?.mediaType).toBe('image/png')
    expect(out?.url.startsWith('data:image/png;base64,')).toBe(true)
  })

  it('upgrades application/octet-stream from the on-disk file', async () => {
    const out = await materializeNativeFilePart(
      filePart({ url: `file://${imgPath}`, mediaType: 'application/octet-stream' })
    )
    expect(out?.mediaType).toBe('image/png')
  })

  it('rejects undecodable image data: URLs', async () => {
    const out = await materializeNativeFilePart(filePart({ url: 'data:image/png;base64,AAA', mediaType: 'image/png' }))
    expect(out).toBeNull()
  })

  it('rejects undecodable image data: URLs with a mixed-case scheme', async () => {
    const out = await materializeNativeFilePart(filePart({ url: 'DATA:image/png;base64,AAA', mediaType: 'image/png' }))
    expect(out).toBeNull()
  })

  it('leaves http(s) URLs untouched', async () => {
    const out = await materializeNativeFilePart(filePart({ url: 'https://example.com/a.png', mediaType: 'image/png' }))
    expect(out?.url).toBe('https://example.com/a.png')
  })

  it('sanitizes a bare-extension mediaType on a passthrough part (no disk read to overwrite)', async () => {
    // The http(s)/data: passthrough path skips fsRead/FileManager, so a stale `.png`
    // mediaType would survive and blow up the ai-sdk provider. The tail-end
    // sanitize is the only guard covering it.
    const out = await materializeNativeFilePart(
      filePart({ url: 'https://example.com/a.png', mediaType: '.png', filename: 'a.png' })
    )
    expect(out?.mediaType).toBe('image/png')
    expect(out?.url).toBe('https://example.com/a.png')
  })

  it('preserves the ai-sdk `image/*` placeholder on a passthrough part with no discoverable extension', async () => {
    // OpenAiMessageConverter / OpenAiResponsesMessageConverter / gatewayImageModel
    // emit `image/*` when the remote URL carries no mime hint. Sanitize must let
    // it through; downgrading to application/octet-stream would make the provider
    // stop treating the file as an image.
    const out = await materializeNativeFilePart(
      filePart({ url: 'https://example.com/generate?id=abc', mediaType: 'image/*' })
    )
    expect(out?.mediaType).toBe('image/*')
    expect(out?.url).toBe('https://example.com/generate?id=abc')
  })

  it('drops a file:// part that cannot be read', async () => {
    const out = await materializeNativeFilePart(
      filePart({ url: `file://${path.join(tmpDir, 'nope.png')}`, mediaType: 'image/png' })
    )
    expect(out).toBeNull()
  })
})

describe('materializeNativeFilePart — fileEntryId inline', () => {
  it('reads via FileManager and applies its MIME (overriding a bad hint)', async () => {
    readMock.mockReset()
    readMock.mockResolvedValueOnce({
      content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      mime: 'image/png'
    })
    const out = await materializeNativeFilePart(
      filePart({ mediaType: '.png', providerMetadata: { cherry: { fileEntryId: 'entry-1' } } })
    )
    expect(out?.mediaType).toBe('image/png')
    const output = Buffer.from(out!.url.split(',')[1], 'base64')
    expect(await sharp(output).metadata()).toMatchObject({ width: 15, height: 15 })
    const pixel = await sharp(output).extract({ left: 7, top: 7, width: 1, height: 1 }).raw().toBuffer()
    expect([...pixel]).toEqual([255, 0, 0])
    expect(readMock).toHaveBeenCalledWith('entry-1', { encoding: 'base64' })
  })

  it('drops the part when the entry is unreadable and there is no file:// rescue', async () => {
    readMock.mockReset()
    readMock.mockRejectedValueOnce(new Error('entry not found'))
    const out = await materializeNativeFilePart(
      filePart({ url: '', providerMetadata: { cherry: { fileEntryId: 'gone' } } })
    )
    expect(out).toBeNull()
  })
})

describe('attachment image padding', () => {
  const input = async (width: number, height: number) =>
    sharp({ create: { width, height, channels: 4, background: { r: 12, g: 34, b: 56, alpha: 0.5 } } })
      .png()
      .toBuffer()
  const partFor = (bytes: Buffer): FileUIPart =>
    filePart({
      url: `data:image/png;base64,${bytes.toString('base64')}`,
      mediaType: 'image/png',
      filename: 'strip.png'
    })

  it.each([
    [1000, 4, 1000, 15, 0, 5],
    [4, 1000, 15, 1000, 5, 0],
    [1, 1, 15, 15, 7, 7],
    [1000, 13, 1000, 15, 0, 1],
    [1000, 14, 1000, 15, 0, 0]
  ])('pads %i×%i without changing its pixels', async (width, height, outWidth, outHeight, left, top) => {
    const bytes = await input(width, height)
    const part = partFor(bytes)
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const snapshot = structuredClone(part)
    const result = await materializeNativeFilePart(part)
    const output = Buffer.from(result!.url.split(',')[1], 'base64')
    expect(await sharp(output).metadata()).toMatchObject({ width: outWidth, height: outHeight })
    expect(await sharp(output).extract({ left, top, width, height }).raw().toBuffer()).toEqual(
      await sharp(bytes).raw().toBuffer()
    )
    const border = await sharp(output)
      .extract({ left: outWidth - 1, top: outHeight - 1, width: 1, height: 1 })
      .raw()
      .toBuffer()
    expect([...border]).toEqual([255, 255, 255, 255])
    expect(part).toEqual(snapshot)
    expect(result?.filename).toBe('strip.png')
  })

  it.each([
    [1000, 15],
    [15, 1000],
    [15, 15]
  ])('retains compliant %i×%i encoded bytes', async (width, height) => {
    const part = partFor(await input(width, height))
    expect(await materializeNativeFilePart(part)).toEqual(part)
  })

  it('pads a percent-encoded image', async () => {
    const bytes = await input(4, 4)
    const part = partFor(bytes)
    part.url = `data:image/png,${[...bytes].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join('')}`
    const result = await materializeNativeFilePart(part)
    expect(await sharp(Buffer.from(result!.url.split(',')[1], 'base64')).metadata()).toMatchObject({
      width: 15,
      height: 15
    })
  })

  it('returns the original image if padding fails after decoding', async () => {
    const part = partFor(await input(4, 4))
    const extend = vi.spyOn(sharp.prototype, 'extend').mockImplementationOnce(() => {
      throw new Error('encoder failed')
    })
    try {
      expect(await materializeNativeFilePart(part)).toEqual(part)
    } finally {
      extend.mockRestore()
    }
  })

  it('retains the original when the planned animation exceeds the pixel budget', async () => {
    const part = partFor(await input(4, 4))
    const metadata = vi.spyOn(sharp.prototype, 'metadata').mockResolvedValueOnce({
      format: 'png',
      width: 4,
      height: 4,
      pageHeight: 4,
      pages: 500_000
    })
    try {
      expect(await materializeNativeFilePart(part)).toEqual(part)
    } finally {
      metadata.mockRestore()
    }
  })

  it('preserves both animation frames and their timing', async () => {
    const raw = Buffer.concat([Buffer.alloc(4 * 4 * 3, 40), Buffer.alloc(4 * 4 * 3, 200)])
    const bytes = await sharp(raw, { raw: { width: 4, height: 8, channels: 3, pageHeight: 4 } })
      .gif({ delay: [100, 200], loop: 3 })
      .toBuffer()
    const part = filePart({ url: `data:image/gif;base64,${bytes.toString('base64')}`, mediaType: 'image/gif' })
    const result = await materializeNativeFilePart(part)
    const output = Buffer.from(result!.url.split(',')[1], 'base64')
    const metadata = await sharp(output, { animated: true }).metadata()
    expect(metadata).toMatchObject({ width: 15, pageHeight: 15, pages: 2, delay: [100, 200], loop: 3 })
    const pixels = await sharp(output, { animated: true }).removeAlpha().raw().toBuffer()
    expect(pixels[(5 * 15 + 5) * 3]).toBe(40)
    expect(pixels[((15 + 5) * 15 + 5) * 3]).toBe(200)
  })

  it('normalizes managed, legacy, and rescued files without altering stored bytes', async () => {
    const bytes = await input(4, 4)
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-pad-'))
    const filename = path.join(directory, 'strip.png')
    await fs.writeFile(filename, bytes)
    try {
      const metadata = { cherry: { fileEntryId: 'entry' } }
      readMock.mockResolvedValueOnce({ content: bytes.toString('base64'), mime: 'image/png' })
      const managed = await materializeNativeFilePart(filePart({ providerMetadata: metadata }))
      const legacy = await materializeNativeFilePart(filePart({ url: `file://${filename}` }))
      readMock.mockRejectedValueOnce(new Error('missing'))
      const rescued = await materializeNativeFilePart(
        filePart({ url: `file://${filename}`, providerMetadata: metadata })
      )
      expect(managed?.url).toBe(legacy?.url)
      expect(rescued?.url).toBe(legacy?.url)
      expect(rescued?.providerMetadata).toEqual(metadata)
      expect(await fs.readFile(filename)).toEqual(bytes)
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
  })
})

describe('materializeNativeFilePart — repeated history images', () => {
  it('decodes each image once and repeats the same valid, padded and rejected decisions', async () => {
    const image = (edge: number) =>
      sharp({ create: { width: edge, height: edge, channels: 3, background: '#808080' } })
        .png()
        .toBuffer()
    const parts = [...(await Promise.all([image(3), image(48)])).map((bytes) => bytes.toString('base64')), 'AAAB'].map(
      (payload) => filePart({ url: `data:image/png;base64,${payload}`, mediaType: 'image/png' })
    )
    const first = await Promise.all(parts.map((part) => materializeNativeFilePart(part)))
    const decodes = sharpCalls.count
    const again = await Promise.all(parts.map((part) => materializeNativeFilePart({ ...part })))

    expect(sharpCalls.count).toBe(decodes)
    expect(again).toEqual(first)
    expect(await sharp(Buffer.from(first[0]!.url.split(',')[1], 'base64')).metadata()).toMatchObject({
      width: 15,
      height: 15
    })
    expect(first[1]).toEqual(parts[1])
    expect(first[2]).toBeNull()
  })
})

describe('compressImagePayload — CherryIN image compression', () => {
  async function makeTexturedPng(
    width: number,
    height: number,
    options?: { transparentCorner?: boolean; seed?: number }
  ) {
    const raw = Buffer.allocUnsafe(width * height * 4)
    let seed = options?.seed ?? 0x12345678
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) | 0
        const offset = (y * width + x) * 4
        const noise = (seed >>> 24) & 0x3f
        raw[offset] = ((x >> 2) * 5 + noise) & 0xff
        raw[offset + 1] = ((y >> 2) * 3 + noise) & 0xff
        raw[offset + 2] = (((x + y) >> 3) * 7 + noise) & 0xff
        raw[offset + 3] = options?.transparentCorner && x < 16 && y < 16 ? 0 : 255
      }
    }
    return sharp(raw, { raw: { width, height, channels: 4 } })
      .png({ compressionLevel: 1 })
      .toBuffer()
  }

  async function makeTexturedAnimatedFrames(width: number, height: number) {
    const raw = Buffer.allocUnsafe(width * height * 2 * 3)
    let seed = 0x9e3779b9
    for (let frame = 0; frame < 2; frame++) {
      const frameOffset = frame * width * height * 3
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) | 0
          const offset = frameOffset + (y * width + x) * 3
          raw[offset] = (frame * 120 + ((seed >>> 24) & 0x7f)) & 0xff
          raw[offset + 1] = ((x * 3 + (seed >>> 16)) ^ (frame * 90)) & 0xff
          raw[offset + 2] = ((y * 5 + (seed >>> 8)) ^ (frame * 45)) & 0xff
        }
      }
    }
    return raw
  }

  it('leaves large PNG untouched in materializeNativeFilePart', async () => {
    const png = await makeTexturedPng(2200, 1400)
    const part = filePart({
      url: `data:image/png;base64,${png.toString('base64')}`,
      mediaType: 'image/png',
      filename: 'screenshot.png'
    })
    const out = await materializeNativeFilePart(part)
    expect(out).toEqual(part)
  })

  it('resizes and re-encodes opaque Retina screenshot to JPEG under full mode without modifying disk file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-compress-'))
    const imgPath = path.join(tmpDir, 'retina.png')
    try {
      const png = await makeTexturedPng(2880, 1800)
      await fs.writeFile(imgPath, png)
      const part = filePart({
        url: pathToFileURL(imgPath).href,
        mediaType: 'image/png',
        filename: 'retina.png'
      })
      const materialized = await materializeNativeFilePart(part)
      const originalBytes = Buffer.from(materialized!.url.split(',')[1], 'base64')
      const out = await compressImagePayload(originalBytes, materialized!.mediaType, 'full', {
        filename: 'retina.png',
        originalBase64Length: materialized!.url.split(',')[1].length
      })
      expect(out?.mediaType).toBe('image/jpeg')
      expect(out!.base64.length).toBeLessThan(png.toString('base64').length)

      const outBytes = Buffer.from(out!.base64, 'base64')
      expect(await sharp(outBytes).metadata()).toMatchObject({ format: 'jpeg', width: 2000, height: 1250 })
      expect(await fs.readFile(imgPath)).toEqual(png)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('protects readable short edge on long vertical screenshots under full mode', async () => {
    const png = await makeTexturedPng(1200, 6000)
    const out = await compressImagePayload(png, 'image/png', 'full', { filename: 'long-page.png' })
    expect(out?.mediaType).toBe('image/jpeg')
    const outBytes = Buffer.from(out!.base64, 'base64')
    const meta = await sharp(outBytes).metadata()
    expect(meta.width).toBeGreaterThanOrEqual(768)
    expect(meta.height).toBeLessThanOrEqual(4096)
    expect(out!.base64.length).toBeLessThan(png.toString('base64').length)
  })

  it.each([
    [4000, 20],
    [20, 4000],
    [3000, 22]
  ])('never shrinks %i×%i strip below the 15 px minimum edge under full mode', async (width, height) => {
    const png = await makeTexturedPng(width, height)
    expect(png.length).toBeGreaterThanOrEqual(64 * 1024)
    const out = await compressImagePayload(png, 'image/png', 'full', { filename: `strip-${width}x${height}.png` })
    if (out) {
      const meta = await sharp(Buffer.from(out.base64, 'base64')).metadata()
      expect(meta.width).toBeGreaterThanOrEqual(15)
      expect(meta.height).toBeGreaterThanOrEqual(15)
      expect(meta).toMatchObject({ width, height })
    } else {
      expect(width).toBeGreaterThanOrEqual(15)
      expect(height).toBeGreaterThanOrEqual(15)
    }
  })

  it('preserves pixel geometry while converting heavy opaque PNG to JPEG under preserve-geometry mode', async () => {
    const png = await makeTexturedPng(2200, 1400)
    const out = await compressImagePayload(png, 'image/png', 'preserve-geometry', { filename: 'desktop.png' })
    expect(out?.mediaType).toBe('image/jpeg')
    expect(out!.base64.length).toBeLessThan(png.toString('base64').length)
    const outBytes = Buffer.from(out!.base64, 'base64')
    expect(await sharp(outBytes).metadata()).toMatchObject({ format: 'jpeg', width: 2200, height: 1400 })
  })

  it('preserves animated GIF frames, timing, and content when input exceeds size and dimension triggers', async () => {
    const width = 2200
    const frameHeight = 48
    const raw = await makeTexturedAnimatedFrames(width, frameHeight)
    const gif = await sharp(raw, { raw: { width, height: frameHeight * 2, channels: 3, pageHeight: frameHeight } })
      .gif({ delay: [100, 200], loop: 2 })
      .toBuffer()
    expect(gif.length).toBeGreaterThanOrEqual(64 * 1024)

    const out = await compressImagePayload(gif, 'image/gif', 'full')
    expect(out).toBeNull()

    const meta = await sharp(gif, { animated: true }).metadata()
    expect(meta).toMatchObject({ format: 'gif', width, pageHeight: frameHeight, pages: 2, delay: [100, 200], loop: 2 })
    const decoded = await sharp(gif, { animated: true }).removeAlpha().raw().toBuffer()
    expect(decoded.length).toBe(width * frameHeight * 2 * 3)
  })

  it('preserves animated WebP frames, timing, and content when input exceeds size and dimension triggers', async () => {
    const width = 2200
    const frameHeight = 64
    const raw = await makeTexturedAnimatedFrames(width, frameHeight)
    const webp = await sharp(raw, { raw: { width, height: frameHeight * 2, channels: 3, pageHeight: frameHeight } })
      .webp({ delay: [120, 240], loop: 3, lossless: true })
      .toBuffer()
    expect(webp.length).toBeGreaterThanOrEqual(64 * 1024)

    const out = await compressImagePayload(webp, 'image/webp', 'full')
    expect(out).toBeNull()

    const meta = await sharp(webp, { animated: true }).metadata()
    expect(meta).toMatchObject({
      format: 'webp',
      width,
      pageHeight: frameHeight,
      pages: 2,
      delay: [120, 240],
      loop: 3
    })
    const decoded = await sharp(webp, { animated: true }).removeAlpha().raw().toBuffer()
    expect(decoded.length).toBe(width * frameHeight * 2 * 3)
  })

  it('keeps small transparent PNG untouched under full mode', async () => {
    const png = await makeTexturedPng(128, 128, { transparentCorner: true })
    expect(png.length).toBeLessThan(128 * 1024)
    const out = await compressImagePayload(png, 'image/png', 'full', { filename: 'icon.png' })
    expect(out).toBeNull()
  })

  it.each(['full', 'preserve-geometry'] as const)(
    'preserves white lettering and transparency in %s mode',
    async (mode) => {
      const png = await makeWhiteLetterPng()
      expect(png.length).toBeGreaterThanOrEqual(128 * 1024)
      const out = await compressImagePayload(png, 'image/png', mode)
      expect(out?.mediaType).toBe('image/png')
      expect(out!.base64.length).toBeLessThan(png.toString('base64').length)
      const decoded = sharp(Buffer.from(out!.base64, 'base64'))
      expect((await decoded.stats()).isOpaque).toBe(false)
      const pixels = await decoded.raw().toBuffer()
      expect(pixels[3]).toBe(0)
      const center = (140 * 420 + 210) * 4
      expect([...pixels.subarray(center, center + 4)]).toEqual([255, 255, 255, 255])
    }
  )

  it('keeps a transparent PNG when lossless recompression saves no bytes', async () => {
    const textured = await makeTexturedPng(420, 280, { transparentCorner: true })
    const png = await sharp(textured).png({ compressionLevel: 9 }).toBuffer()
    expect(png.length).toBeGreaterThanOrEqual(128 * 1024)
    expect(await compressImagePayload(png, 'image/png', 'full')).toBeNull()
  })

  it('retains transparency when the resized PNG still exceeds 128 KiB', async () => {
    const texture = await makeTexturedPng(1980, 480)
    const png = await sharp(texture)
      .extend({ left: 420, background: 'transparent' })
      .composite([{ input: await makeWhiteLetterPng(), left: 0, top: 100 }])
      .png({ compressionLevel: 0 })
      .toBuffer()
    const out = await compressImagePayload(png, 'image/png', 'full')
    expect(out?.mediaType).toBe('image/png')
    const bytes = Buffer.from(out!.base64, 'base64')
    expect(bytes.length).toBeGreaterThan(128 * 1024)
    expect(await sharp(bytes).metadata()).toMatchObject({ format: 'png', width: 2000, height: 400 })
    const pixels = await sharp(bytes).raw().toBuffer()
    expect(pixels[3]).toBe(0)
    const center = (200 * 2000 + 175) * 4
    expect([...pixels.subarray(center, center + 4)]).toEqual([255, 255, 255, 255])
  })

  it('keeps large transparent WebP bytes when no resize is needed', async () => {
    const png = await makeTexturedPng(640, 480, { transparentCorner: true })
    const webp = await sharp(png).webp({ lossless: true }).toBuffer()
    expect(webp.length).toBeGreaterThanOrEqual(128 * 1024)
    expect(await compressImagePayload(webp, 'image/webp', 'full')).toBeNull()
  })

  it('isolates cache entries by compression mode and preserves mediaType on cache hits', async () => {
    const cache = new CompressedImageCache()
    const png = await makeTexturedPng(2200, 1400)

    const fullFirst = await compressImagePayload(png, 'image/png', 'full', { filename: 'cached.png', cache })
    const preserveOut = await compressImagePayload(png, 'image/png', 'preserve-geometry', {
      filename: 'cached.png',
      cache
    })
    const decodesBeforeHit = sharpCalls.count
    const fullHit = await compressImagePayload(png, 'image/png', 'full', { filename: 'cached.png', cache })

    expect(fullFirst?.mediaType).toBe('image/jpeg')
    expect(preserveOut?.mediaType).toBe('image/jpeg')
    expect(fullFirst?.base64).not.toBe(preserveOut?.base64)
    expect(sharpCalls.count).toBe(decodesBeforeHit)
    expect(fullHit).toEqual(fullFirst)
  })

  it('bounds compressed payload cache by aggregate bytes with LRU eviction and skips oversized single outputs', async () => {
    const pngA = await makeTexturedPng(320, 320, { seed: 0x11111111 })
    const pngB = await makeTexturedPng(320, 320, { seed: 0x22222222 })
    const pngC = await makeTexturedPng(320, 320, { seed: 0x33333333 })
    const smallPng = await makeTexturedPng(64, 64, { seed: 0x44444444 })
    const hugePng = await makeTexturedPng(2200, 1400, { seed: 0x55555555 })

    // Size the test cache to hold ~2 of the 320x320 compressed JPEGs, but reject the 2200x1400 output.
    const probeA = await compressImagePayload(pngA, 'image/png', 'preserve-geometry', {
      cache: new CompressedImageCache({ maxBytes: 0 })
    })
    const probeHuge = await compressImagePayload(hugePng, 'image/png', 'preserve-geometry', {
      cache: new CompressedImageCache({ maxBytes: 0 })
    })
    expect(probeA).not.toBeNull()
    expect(probeHuge).not.toBeNull()

    const entrySize = probeA!.base64.length
    expect(probeHuge!.base64.length).toBeGreaterThan(entrySize * 3)
    const cache = new CompressedImageCache({
      maxBytes: Math.floor(entrySize * 2.4),
      maxEntryBytes: entrySize * 2
    })

    const outA = await compressImagePayload(pngA, 'image/png', 'preserve-geometry', { cache })
    const outB = await compressImagePayload(pngB, 'image/png', 'preserve-geometry', { cache })
    expect(cache.size).toBe(2)
    expect(cache.totalBytes).toBeLessThanOrEqual(Math.floor(entrySize * 2.4))

    // Touch A so B becomes least-recently-used, then insert C -> B is evicted, A stays cached.
    const decodesBeforeTouch = sharpCalls.count
    expect(await compressImagePayload(pngA, 'image/png', 'preserve-geometry', { cache })).toEqual(outA)
    expect(sharpCalls.count).toBe(decodesBeforeTouch)

    await compressImagePayload(pngC, 'image/png', 'preserve-geometry', { cache })
    expect(cache.size).toBe(2)
    expect(cache.totalBytes).toBeLessThanOrEqual(Math.floor(entrySize * 2.4))

    const decodesBeforeACheck = sharpCalls.count
    expect(await compressImagePayload(pngA, 'image/png', 'preserve-geometry', { cache })).toEqual(outA)
    expect(sharpCalls.count).toBe(decodesBeforeACheck)

    // Oversized single output still returns compressed payload, but is skipped by cache and leaves A+C intact.
    const outHuge = await compressImagePayload(hugePng, 'image/png', 'preserve-geometry', { cache })
    expect(outHuge).toEqual(probeHuge)
    expect(cache.size).toBe(2)
    const decodesBeforeHugeRepeat = sharpCalls.count
    await compressImagePayload(hugePng, 'image/png', 'preserve-geometry', { cache })
    expect(sharpCalls.count).toBeGreaterThan(decodesBeforeHugeRepeat)

    // Lightweight unchanged decisions remain separate from heavy payloads and hit without re-decode.
    expect(await compressImagePayload(smallPng, 'image/png', 'preserve-geometry', { cache })).toBeNull()
    expect(cache.unchangedSize).toBe(1)
    const decodesBeforeSmallRepeat = sharpCalls.count
    expect(await compressImagePayload(smallPng, 'image/png', 'preserve-geometry', { cache })).toBeNull()
    expect(sharpCalls.count).toBe(decodesBeforeSmallRepeat)

    // B was evicted by C earlier, so requesting B must re-decode.
    const decodesBeforeB = sharpCalls.count
    expect(await compressImagePayload(pngB, 'image/png', 'preserve-geometry', { cache })).toEqual(outB)
    expect(sharpCalls.count).toBeGreaterThan(decodesBeforeB)
  })

  it('returns null when sharp fails during compression', async () => {
    const cache = new CompressedImageCache()
    const png = await makeTexturedPng(2204, 1400)
    const jpegSpy = vi.spyOn(sharp.prototype, 'jpeg').mockImplementationOnce(() => {
      throw new Error('jpeg encode failed')
    })
    try {
      const out = await compressImagePayload(png, 'image/png', 'full', { filename: 'fallback.png', cache })
      expect(out).toBeNull()
    } finally {
      jpegSpy.mockRestore()
    }
  })
})

describe('materializeNativeFilePart MIME compatibility', () => {
  const STANDARD = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
  const GEMINI = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'image/heif'])

  it.each(['avif', 'tiff'] as const)(
    'transcodes small unsupported %s data URLs to image/png when standard MIMEs are enforced',
    async (fmt) => {
      const raw = await sharp({
        create: { width: 32, height: 32, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } }
      })
        [fmt]()
        .toBuffer()
      const part: FileUIPart = {
        type: 'file',
        filename: `sample.${fmt}`,
        mediaType: `image/${fmt}`,
        url: `data:image/${fmt};base64,${raw.toString('base64')}`
      }

      const out = await materializeNativeFilePart(part, { supportedImageMimeTypes: STANDARD })
      expect(out).not.toBeNull()
      expect(out!.mediaType).toBe('image/png')
      expect(out!.url.startsWith('data:image/png;base64,')).toBe(true)
    }
  )

  it('normalizes image/apng to image/png when standard MIMEs are enforced', async () => {
    const chunk = (name: string, data: Buffer) => {
      const type = Buffer.from(name, 'ascii')
      const len = Buffer.alloc(4)
      len.writeUInt32BE(data.length, 0)
      const crc = Buffer.alloc(4)
      crc.writeUInt32BE(crc32(Buffer.concat([type, data])) >>> 0, 0)
      return Buffer.concat([len, type, data, crc])
    }
    const png1 = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 10, g: 200, b: 50 } } })
      .png()
      .toBuffer()
    const png2 = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 50, g: 10, b: 200 } } })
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
    fctl0.writeUInt32BE(32, 4)
    fctl0.writeUInt32BE(32, 8)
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
    const part: FileUIPart = {
      type: 'file',
      filename: 'anim.apng',
      mediaType: 'image/apng',
      url: `data:image/apng;base64,${apng.toString('base64')}`
    }

    const out = await materializeNativeFilePart(part, { supportedImageMimeTypes: STANDARD })
    expect(out).not.toBeNull()
    expect(out!.mediaType).toBe('image/png')
    expect(out!.url.startsWith('data:image/png;base64,')).toBe(true)
    const outputBytes = Buffer.from(out!.url.slice('data:image/png;base64,'.length), 'base64')
    expect(outputBytes.includes(Buffer.from('acTL', 'ascii'))).toBe(false)
    expect(outputBytes.includes(Buffer.from('fdAT', 'ascii'))).toBe(false)
    await expect(fileTypeFromBuffer(outputBytes)).resolves.toMatchObject({ mime: 'image/png' })
  })

  it.each([
    ['photo.heic', 'image/heic', 'data:image/heic;base64,AAAA'],
    ['favicon.ico', 'image/x-icon', 'data:image/x-icon;base64,AAAA'],
    ['remote.heic', 'image/heic', 'https://example.com/remote.heic']
  ])(
    'returns null for untranscodable or remote unsupported image %s under standard MIMEs',
    async (filename, mediaType, url) => {
      const out = await materializeNativeFilePart(
        { type: 'file', filename, mediaType, url },
        { supportedImageMimeTypes: STANDARD }
      )
      expect(out).toBeNull()
    }
  )

  it('preserves native HEIC and HEIF for Gemini-compatible MIME sets', async () => {
    for (const mediaType of ['image/heic', 'image/heif']) {
      const part: FileUIPart = {
        type: 'file',
        filename: 'photo.heic',
        mediaType,
        url: `data:${mediaType};base64,AAAA`
      }
      const out = await materializeNativeFilePart(part, { supportedImageMimeTypes: GEMINI })
      expect(out).toEqual(part)
    }
  })

  it('reuses cached PNG transcode results and deterministic failures across repeated turns', async () => {
    const avif = await sharp({
      create: { width: 24, height: 24, channels: 4, background: { r: 90, g: 40, b: 180, alpha: 1 } }
    })
      .avif()
      .toBuffer()
    const avifPart: FileUIPart = {
      type: 'file',
      filename: 'history.avif',
      mediaType: 'image/avif',
      url: `data:image/avif;base64,${avif.toString('base64')}`
    }

    const first = await materializeNativeFilePart(avifPart, { supportedImageMimeTypes: STANDARD })
    expect(first?.mediaType).toBe('image/png')

    const callsBeforeRepeat = sharpCalls.count
    const second = await materializeNativeFilePart(avifPart, { supportedImageMimeTypes: STANDARD })
    expect(second).toEqual(first)
    expect(sharpCalls.count).toBe(callsBeforeRepeat)

    const heicPart: FileUIPart = {
      type: 'file',
      filename: 'history-fail.heic',
      mediaType: 'image/heic',
      url: 'data:image/heic;base64,QUFBQUFBQUE='
    }
    expect(await materializeNativeFilePart(heicPart, { supportedImageMimeTypes: STANDARD })).toBeNull()
    const callsBeforeFailedRepeat = sharpCalls.count
    expect(await materializeNativeFilePart(heicPart, { supportedImageMimeTypes: STANDARD })).toBeNull()
    expect(sharpCalls.count).toBe(callsBeforeFailedRepeat)
  })
})
