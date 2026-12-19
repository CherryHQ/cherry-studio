import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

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

import { MODEL_IMAGE_MAX_BYTES } from '@main/utils/image'

import { makeWhiteLetterPng } from '../../__tests__/fixtures/transparentPng'
import {
  AttachmentImageTooLargeError,
  CompressedImageCache,
  compressImagePayload,
  materializeNativeFilePart
} from '../fileProcessor'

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
    // Both the byte-budget probe and the pad probe read metadata: the planned
    // animation exceeds the pixel budget at each stage, so the original is kept.
    const metadata = vi.spyOn(sharp.prototype, 'metadata').mockResolvedValue({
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

  it('re-encodes an over-cap PNG at same dimensions in materializeNativeFilePart, without CherryIN edge resizing', async () => {
    const png = await makeTexturedPng(2200, 1400)
    expect(png.length).toBeGreaterThan(MODEL_IMAGE_MAX_BYTES)
    const part = filePart({
      url: `data:image/png;base64,${png.toString('base64')}`,
      mediaType: 'image/png',
      filename: 'screenshot.png'
    })
    const out = await materializeNativeFilePart(part)
    // Materialize enforces only the per-image byte cap. For an over-cap still
    // image the same-dimension re-encode fits the cap, so the presented
    // geometry survives materialization untouched; CherryIN edge policy
    // (full-mode resize to 2000px) stays in `compressImagePayload`. This
    // RGBA fixture re-encodes to WebP (alpha-aware), not JPEG.
    expect(out?.mediaType).toBe('image/webp')
    expect(out?.filename).toBe('screenshot.png')
    const bytes = Buffer.from(out!.url.split(',')[1], 'base64')
    expect(bytes.length).toBeLessThanOrEqual(MODEL_IMAGE_MAX_BYTES)
    expect(bytes.length).toBeLessThan(png.length)
    const meta = await sharp(bytes).metadata()
    expect(meta.format).toBe('webp')
    expect(meta.width).toBe(2200)
    expect(meta.height).toBe(1400)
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
      const outMeta = await sharp(outBytes).metadata()
      // Materialize already byte-clamped the >10 MiB fixture, so full-mode
      // compression may start below (or resize down to) the 2000px edge; the
      // JPEG output keeps the materialized aspect ratio and never upscales.
      expect(outMeta.format).toBe('jpeg')
      expect(outMeta.width).toBeLessThanOrEqual(2000)
      expect(Math.abs((outMeta.height ?? 0) - (outMeta.width ?? 0) * (1800 / 2880))).toBeLessThanOrEqual(1)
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

describe('materializeNativeFilePart — per-image byte cap (#27254)', () => {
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

  async function makeNoisyPng(edge: number): Promise<Buffer> {
    const raw = randomBytes(edge * edge * 3)
    return sharp(raw, { raw: { width: edge, height: edge, channels: 3 } })
      .png()
      .toBuffer()
  }

  it('re-encodes an over-cap still image at same dimensions instead of downscaling, preserving filename', async () => {
    const noisy = await makeNoisyPng(2000)
    expect(noisy.length).toBeGreaterThan(MODEL_IMAGE_MAX_BYTES)

    const part = filePart({
      url: `data:image/png;base64,${noisy.toString('base64')}`,
      mediaType: 'image/png',
      filename: 'photo.png'
    })
    const out = await materializeNativeFilePart(part)

    // The same-dimension JPEG re-encode fits the cap for this fixture, so
    // materialization must keep the presented 2000x2000 geometry (a resize
    // would have shrunk it below 2000px) while preserving the filename.
    expect(out).not.toBeNull()
    expect(out?.mediaType).toBe('image/jpeg')
    expect(out?.filename).toBe('photo.png')
    const bytes = Buffer.from(out!.url.split(',')[1], 'base64')
    expect(bytes.length).toBeLessThanOrEqual(MODEL_IMAGE_MAX_BYTES)
    const meta = await sharp(bytes).metadata()
    expect(meta.format).toBe('jpeg')
    expect(meta.width).toBe(2000)
    expect(meta.height).toBe(2000)
  })

  it('falls back to format-preserving downscale when the same-dimension re-encode fails', async () => {
    const noisy = await makeNoisyPng(2000)
    expect(noisy.length).toBeGreaterThan(MODEL_IMAGE_MAX_BYTES)
    const jpegSpy = vi.spyOn(sharp.prototype, 'jpeg').mockImplementationOnce(() => {
      throw new Error('jpeg encode failed')
    })
    try {
      const part = filePart({
        url: `data:image/png;base64,${noisy.toString('base64')}`,
        mediaType: 'image/png',
        filename: 'photo.png'
      })
      const out = await materializeNativeFilePart(part)

      expect(out).not.toBeNull()
      expect(out?.mediaType).toBe('image/png')
      expect(out?.filename).toBe('photo.png')
      const bytes = Buffer.from(out!.url.split(',')[1], 'base64')
      expect(bytes.length).toBeLessThanOrEqual(MODEL_IMAGE_MAX_BYTES)
      const meta = await sharp(bytes).metadata()
      expect(meta.format).toBe('png')
      expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThan(2000)
    } finally {
      jpegSpy.mockRestore()
    }
  })

  it('passes an over-edge but byte-fitting image through unchanged', async () => {
    // Edge sizing is provider-specific downstream (outbound media budget,
    // CherryIN middleware with fallback isolation / preserve-geometry), so
    // materialization must not resize a byte-fitting tall image: doing so
    // would defeat tall-screenshot readability protection and geometry
    // preservation before the provider-specific layer ever sees it.
    const tall = await sharp({ create: { width: 100, height: 3000, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer()
    expect(tall.length).toBeLessThan(MODEL_IMAGE_MAX_BYTES)

    const part = filePart({
      url: `data:image/png;base64,${tall.toString('base64')}`,
      mediaType: 'image/png',
      filename: 'tall.png'
    })
    const out = await materializeNativeFilePart(part)

    expect(out).toEqual(part)
  })

  it('passes an animated PNG over the edge cap but within the byte cap through unchanged', async () => {
    // A sharp edge resize would drop all but the first APNG frame, and the
    // bytes fit the cap, so materialization must keep the original bytes
    // instead of degrading to a misleading byte-limit omission note.
    const base = await sharp({ create: { width: 3000, height: 3000, channels: 3, background: '#00ff00' } })
      .png()
      .toBuffer()
    const apng = withAnimationHeader(base, 2)
    expect(apng.length).toBeLessThan(MODEL_IMAGE_MAX_BYTES)

    const url = `data:image/png;base64,${apng.toString('base64')}`
    const out = await materializeNativeFilePart(filePart({ url, mediaType: 'image/png', filename: 'anim.png' }))

    expect(out).not.toBeNull()
    expect(Buffer.from(out!.url.split(',')[1], 'base64')).toEqual(apng)
  })

  it('fails closed for an animated PNG over the byte cap through materialization, naming the file and numeric limit', async () => {
    // Real entrypoint (not a constructed error): an over-cap APNG cannot be
    // shrunk without dropping frames, so materialization must reject it with
    // the caller's filename and the numeric per-image limit instead of
    // dispatching a first-frame still or the oversized original.
    const noisy = await makeNoisyPng(2000)
    const apng = withAnimationHeader(noisy, 2)
    expect(apng.length).toBeGreaterThan(MODEL_IMAGE_MAX_BYTES)

    const part = filePart({
      url: `data:image/png;base64,${apng.toString('base64')}`,
      mediaType: 'image/png',
      filename: 'anim-big.png'
    })
    const error = await materializeNativeFilePart(part).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(AttachmentImageTooLargeError)
    expect(error).toMatchObject({
      filename: 'anim-big.png',
      originalBytes: apng.length,
      maxBytes: MODEL_IMAGE_MAX_BYTES
    })
    expect((error as Error).message).toContain('anim-big.png')
    expect((error as Error).message).toContain('10 MiB')
  })

  it('caches a too-large rejection by digest and reconstructs it per filename', async () => {
    const noisy = await makeNoisyPng(2000)
    expect(noisy.length).toBeGreaterThan(MODEL_IMAGE_MAX_BYTES)
    const url = `data:image/png;base64,${noisy.toString('base64')}`
    // Two probes run before the fail-closed throw: the same-dimension
    // re-encode probe and the byte-budget clamp probe. Reject both so the
    // first call exercises the real failure path instead of recovering.
    const metadata = vi
      .spyOn(sharp.prototype, 'metadata')
      .mockRejectedValueOnce(new Error('Input pixels exceed limit'))
      .mockRejectedValueOnce(new Error('Input pixels exceed limit'))
    try {
      const first = await materializeNativeFilePart(
        filePart({ url, mediaType: 'image/png', filename: 'first.png' })
      ).catch((e: unknown) => e)
      expect(first).toBeInstanceOf(AttachmentImageTooLargeError)
      expect((first as AttachmentImageTooLargeError).filename).toBe('first.png')

      // Same digest, new filename: the cached rejection is rebuilt for this
      // caller without re-decoding (an uncached retry would clamp and succeed).
      const second = await materializeNativeFilePart(
        filePart({ url, mediaType: 'image/png', filename: 'second.png' })
      ).catch((e: unknown) => e)
      expect(second).toBeInstanceOf(AttachmentImageTooLargeError)
      expect((second as AttachmentImageTooLargeError).filename).toBe('second.png')
      expect((second as AttachmentImageTooLargeError).originalBytes).toBe(
        (first as AttachmentImageTooLargeError).originalBytes
      )
      expect((first as AttachmentImageTooLargeError).maxBytes).toBe(MODEL_IMAGE_MAX_BYTES)
      expect((second as AttachmentImageTooLargeError).maxBytes).toBe(MODEL_IMAGE_MAX_BYTES)
    } finally {
      metadata.mockRestore()
    }
  })

  it('names the file and the limit when the image cannot be shrunk to fit', async () => {
    const error = new AttachmentImageTooLargeError('big-photo.png', 19_948_980)
    expect(error.message).toContain('big-photo.png')
    expect(error.message).toContain('MiB')
    expect(error.maxBytes).toBe(MODEL_IMAGE_MAX_BYTES)
  })

  it('fails closed when clamping an over-cap image throws', async () => {
    const noisy = await makeNoisyPng(2000)
    expect(noisy.length).toBeGreaterThan(MODEL_IMAGE_MAX_BYTES)
    // Reject the re-encode probe and the clamp probe alike (see the cache
    // test above); a single rejection would now be absorbed by the fallback.
    const metadata = vi
      .spyOn(sharp.prototype, 'metadata')
      .mockRejectedValueOnce(new Error('Input pixels exceed limit'))
      .mockRejectedValueOnce(new Error('Input pixels exceed limit'))
    try {
      const part = filePart({
        url: `data:image/png;base64,${noisy.toString('base64')}`,
        mediaType: 'image/png',
        filename: 'huge.png'
      })
      const error = await materializeNativeFilePart(part).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(AttachmentImageTooLargeError)
      expect((error as AttachmentImageTooLargeError).filename).toBe('huge.png')
      expect((error as AttachmentImageTooLargeError).maxBytes).toBe(MODEL_IMAGE_MAX_BYTES)
    } finally {
      metadata.mockRestore()
    }
  })

  it('uses the original bytes when clamping a within-cap image fails', async () => {
    const small = await sharp({ create: { width: 48, height: 48, channels: 3, background: '#808080' } })
      .png()
      .toBuffer()
    const metadata = vi.spyOn(sharp.prototype, 'metadata').mockRejectedValueOnce(new Error('decoder quirk'))
    try {
      const out = await materializeNativeFilePart(
        filePart({ url: `data:image/png;base64,${small.toString('base64')}`, mediaType: 'image/png' })
      )
      expect(out).not.toBeNull()
      expect(Buffer.from(out!.url.split(',')[1], 'base64')).toEqual(small)
    } finally {
      metadata.mockRestore()
    }
  })
})
