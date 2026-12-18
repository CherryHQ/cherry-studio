import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { inflateSync } from 'node:zlib'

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

  it('keeps both frames of a 4×4 APNG instead of padding only the default image', async () => {
    const part = partFor(
      inflateSync(
        Buffer.from(
          'eNrrDPBz5+WS4mJgYOD19HAJAtIsIMzBBCTVJnNqAimOxOQQHyANEmL43Du5AEhJpUHEGGAaGGCAkQFoWHgR80Mg297TxTGkgpHRhOH0f4b/DAhEJGfdZP6PhVu1/JEsZMRu4RnGl6ZAtnNaimMIyKkwSxlIt7ZvM//HulTftSCzPV39XNY5JTQBAOpEQVY=',
          'base64'
        )
      )
    )
    const original = part.url
    expect((await materializeNativeFilePart(part))?.url).toBe(original)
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

  // Deflated copies of uncompressed red/blue APNGs keep the fixtures small in source.
  const apng = inflateSync(
    Buffer.from(
      'eNrt1bFKQmEYgOHvlwhR3Jq8ggYvQsNQSSrCobEwHJpqcwtyamhq7B7aG8JG6RaqJegKagmJ0x/hNRj4HB7O93PgnOGDl3O1v9upVeqViKj1uu2DiNTI51m5lO+vDzu/o3w8HPTz/D3Hx/XNWR710d+zWLwQiytF/tjL/flGlKbfvXZrME4xL9YiCmCprABECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBBFaAYgQRAiIEEQIiBBECP/AV7EeSgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIEEVoBiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIhwxaXPabVpDUoERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIErABECCIERAgiBJZl723SjfeLZs6xPhoO+nmmrJHnLBZXikpE5+n2MUqPaXTSGuRnpXGKebEWOgY/UxAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQIWAFIEIQISBCECEgQhAhIEL4KtaVCIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgREuOrS57TatAYlAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEYIIrQBECCIElqW3PemeHj5v5hijt73bvts6uvwBzU01ew==',
      'base64'
    )
  )
  const wideApng = inflateSync(
    Buffer.from(
      'eNrt2rFKQlEYwPHvRJAIgmP5CEFCgzQnSgkiEneOwnBoatPZqYKmoMFXCFoD38KpGnqKpnCwE+Eb5BD9Dj/uJwfuHb7xjzf93lGlXCtHRKVz3DqJ2Jrn39XSRn7WX7Z38yidD4punt9X8XF3f5VHbfhzF6sXYnVS5I9NPt8fIo36ndZhMU6xWG5GLAEAAAAAgN9gBQAAAAAAoLkDAAAAAIDmDgAAAAAAmjsAAAAAAKC5AwAAAACA5g4AAAAAAJo7AAAAAABo7gAAAAAAgOYOAAAAAACaOwAAAADAH5bao9m1NQjvAAAAAACA5g4AAAAAAJo7AAAAAABo7gAAAAAAgOYOAAAAAABrU3meNvqvl/WIqA0HRTfPFLE1z7Maq5OiHLFze9CMNCqGF4dFvtsYp1gsN0O2BwAAAAAAf5UHAAAAAADNHQAAAAAANHcAAAAAAEBzBwAAAAAAzR0AAAAAADR3AAAAAADQ3AEAAAAAAM0dAAAAAAA0dwAAAAAA0NwBAAAAAP691B7Nrq1BeLcCAAAAAADQ3AEAAAAAQHMHAAAAAADNHQAAAAAA0NwBAAAAAGBt3vanjb3O6WPk02n3Wk/Ns8kXKG1dFg==',
      'base64'
    )
  )
  it.each([
    ['full', apng],
    ['preserve-geometry', apng],
    ['full', wideApng]
  ] as const)('skips APNG re-encoding in %s mode (case %#) and caches the decision', async (mode, bytes) => {
    expect(bytes.length).toBeGreaterThan(128 * 1024)
    const cache = new CompressedImageCache()
    const result = await compressImagePayload(bytes, 'image/png', mode, { cache })
    expect(result?.mediaType ?? null).toBeNull()
    expect(cache.unchangedSize).toBe(1)
    const calls = sharpCalls.count
    expect(await compressImagePayload(bytes, 'image/png', mode, { cache })).toBeNull()
    expect(sharpCalls.count).toBe(calls)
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
    await expect(
      compressImagePayload(gif, 'image/png', 'full', { cache: new CompressedImageCache() })
    ).resolves.toBeNull()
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
    await expect(
      compressImagePayload(webp, 'image/png', 'full', { cache: new CompressedImageCache() })
    ).resolves.toBeNull()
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
