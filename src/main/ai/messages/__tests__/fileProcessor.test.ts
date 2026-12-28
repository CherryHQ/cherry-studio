import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { MockApplicationUtils } from '@test-mocks/main/application'
import sharp from 'sharp'
import type * as SharpModule from 'sharp'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import { HeifRenditionService } from '@main/services/HeifRenditionService'
import { assertQuadrants } from '@main/utils/__tests__/heifFixture'
import type { CherryUIMessage, FileUIPart } from '@shared/data/types/message'
import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'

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

const { readMock, getByIdMock, renditionMock } = vi.hoisted(() => ({
  getByIdMock: vi.fn().mockResolvedValue({ ext: '.png' }),
  renditionMock: vi.fn(),
  readMock: vi.fn<(id: string, options: { encoding: 'base64' }) => Promise<{ content: string; mime: string }>>()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const overrides = {
    FileManager: { read: readMock, getById: getByIdMock },
    HeifRenditionService: { getRendition: renditionMock }
  } as Parameters<typeof mockApplicationFactory>[0]
  return mockApplicationFactory(overrides)
})

import * as imageUtils from '@main/utils/image'
import { transcodeHeifToPng } from '@main/utils/image'

import { makeWhiteLetterPng } from '../../__tests__/fixtures/transparentPng'
import { collectFileAttachments, prepareChatMessages } from '../attachmentRouting'
import { CompressedImageCache, compressImagePayload, materializeNativeFilePart } from '../fileProcessor'
import { HeifAttachmentError } from '../HeifAttachmentError'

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

  it('inlines managed PNG and WAV when FileManager only implements read', async () => {
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
    const wavBase64 = Buffer.from('RIFFtestWAVE').toString('base64')
    const readOnly = vi.fn(async (id: string) =>
      id === 'png-entry' ? { content: pngBase64, mime: 'image/png' } : { content: wavBase64, mime: 'audio/wav' }
    )
    MockApplicationUtils.setService('FileManager', { read: readOnly })
    try {
      const pngOut = await materializeNativeFilePart(
        filePart({ url: '', mediaType: 'image/png', providerMetadata: { cherry: { fileEntryId: 'png-entry' } } })
      )
      const wavOut = await materializeNativeFilePart(
        filePart({
          url: 'file:///nonexistent/stale.wav',
          mediaType: 'audio/wav',
          providerMetadata: { cherry: { fileEntryId: 'wav-entry' } }
        })
      )
      expect(pngOut?.mediaType).toBe('image/png')
      expect(pngOut?.url.startsWith('data:image/png;base64,')).toBe(true)
      expect(wavOut?.mediaType).toBe('audio/wav')
      expect(wavOut?.url).toBe(`data:audio/wav;base64,${wavBase64}`)
      expect(readOnly).toHaveBeenCalledWith('png-entry', { encoding: 'base64' })
      expect(readOnly).toHaveBeenCalledWith('wav-entry', { encoding: 'base64' })
    } finally {
      MockApplicationUtils.resetServices()
    }
  })

  it('inlines normally and still transcodes HEIC when FileManager.getById returns undefined', async () => {
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
    const pngBytes = Buffer.from(pngBase64, 'base64')
    const wavBase64 = Buffer.from('RIFFtestWAVE').toString('base64')
    const heicBytes = Buffer.from('fake-heic-bytes')
    const getByIdUndefined = vi.fn().mockResolvedValue(undefined)
    const read = vi.fn(async (id: string) =>
      id === 'wav-entry'
        ? { content: wavBase64, mime: 'audio/wav' }
        : { content: heicBytes.toString('base64'), mime: 'image/heic' }
    )
    renditionMock.mockClear()
    renditionMock.mockResolvedValueOnce({ content: pngBytes, mediaType: 'image/png', width: 1, height: 1 })
    MockApplicationUtils.setService('FileManager', { getById: getByIdUndefined, read })
    try {
      const wavOut = await materializeNativeFilePart(
        filePart({
          url: 'file:///nonexistent/stale.wav',
          mediaType: 'audio/wav',
          providerMetadata: { cherry: { fileEntryId: 'wav-entry' } }
        })
      )
      expect(wavOut?.mediaType).toBe('audio/wav')
      expect(wavOut?.url).toBe(`data:audio/wav;base64,${wavBase64}`)

      const heicOut = await materializeNativeFilePart(
        filePart({
          url: '',
          filename: 'photo.heic',
          mediaType: 'image/heic',
          providerMetadata: { cherry: { fileEntryId: 'heic-entry' } }
        })
      )
      expect(renditionMock).toHaveBeenCalledWith({ kind: 'bytes', content: heicBytes }, undefined)
      expect(heicOut?.mediaType).toBe('image/png')
      expect(heicOut?.filename).toBe('photo.png')
      expect(heicOut?.url.startsWith('data:image/png;base64,')).toBe(true)
    } finally {
      MockApplicationUtils.resetServices()
    }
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

describe('HEIF wire normalization', () => {
  const fixture = path.resolve('tests/fixtures/heif/quadrants.heic')
  it.each(['entry', 'path', 'data', 'data-percent'])(
    'emits PNG for the %s branch and preserves the original hash',
    async (branch) => {
      const bytes = await fs.readFile(fixture)
      const png = await transcodeHeifToPng(bytes)
      renditionMock.mockImplementationOnce(async (source) =>
        source.kind === 'bytes' ? transcodeHeifToPng(source.content) : png
      )
      if (branch === 'entry') getByIdMock.mockResolvedValueOnce({ ext: '.heic' })
      const input = filePart({
        filename: '目录/photo.HEIC',
        mediaType: 'image/heic',
        url:
          branch === 'data'
            ? 'data:image/heic;base64,' + bytes.toString('base64')
            : branch === 'data-percent'
              ? 'data:image/heic,' + [...bytes].map((b) => '%' + b.toString(16).padStart(2, '0')).join('')
              : 'file://' + fixture,
        ...(branch === 'entry' && { providerMetadata: { cherry: { fileEntryId: 'entry-1' } } })
      })
      const out = await materializeNativeFilePart(input)
      expect(out?.mediaType).toBe('image/png')
      expect(out?.filename).toBe('photo.png')
      expect(Buffer.from(out!.url.split(',')[1], 'base64').subarray(0, 4).toString('hex')).toBe('89504e47')
      await assertQuadrants(Buffer.from(out!.url.split(',')[1], 'base64'))
      expect(out?.providerMetadata).toEqual(input.providerMetadata)
      expect(
        createHash('sha256')
          .update(await fs.readFile(fixture))
          .digest('hex')
      ).toBe(createHash('sha256').update(bytes).digest('hex'))
      expect(input.mediaType).toBe('image/heic')
    }
  )
  it('does not rescue a failed canonical HEIF conversion from a stale PNG path', async () => {
    getByIdMock.mockResolvedValueOnce({ ext: '.heic' })
    renditionMock.mockRejectedValueOnce(new Error('native diagnostic'))
    await expect(
      materializeNativeFilePart(
        filePart({
          mediaType: 'image/heic',
          url: 'file:///stale/photo.png',
          providerMetadata: { cherry: { fileEntryId: 'entry-1' } }
        })
      )
    ).rejects.toBeInstanceOf(HeifAttachmentError)
  })
})

it('rejects oversized inline HEIF before passing decoded bytes to the rendition service', async () => {
  renditionMock.mockClear()
  const payload = 'A'.repeat(Math.ceil(((64 * 1024 * 1024 + 1) * 4) / 3))
  await expect(
    materializeNativeFilePart(filePart({ mediaType: 'image/heic', url: 'data:image/heic;base64,' + payload }))
  ).rejects.toMatchObject({ name: 'HeifAttachmentError', detailI18nKey: 'heif_detail_too_large' })
  expect(renditionMock).not.toHaveBeenCalled()
})

describe('HEIF history concurrency', () => {
  let service: HeifRenditionService
  let tmpDir: string
  let inputs: Buffer[]
  let png: { content: Buffer; mediaType: 'image/png'; width: number; height: number }

  beforeAll(async () => {
    png = {
      content: await sharp({ create: { width: 15, height: 15, channels: 3, background: '#ff0000' } })
        .png()
        .toBuffer(),
      mediaType: 'image/png',
      width: 15,
      height: 15
    }
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-heif-history-'))
    const fixture = await fs.readFile('tests/fixtures/heif/quadrants.heic')
    // 26 exceeds eight waiting + one active + sixteen cached renditions, so cache growth cannot hide overload.
    inputs = Array.from({ length: 26 }, (_, i) => Buffer.concat([fixture, Buffer.from([i])]))
    await Promise.all(inputs.map((content, i) => fs.writeFile(path.join(tmpDir, `${i}.heic`), content)))
  })

  beforeEach(() => {
    BaseService.resetInstances()
    service = new HeifRenditionService()
    MockApplicationUtils.setService('HeifRenditionService', service)
    MockApplicationUtils.setService('FileManager', {
      getById: async () => ({ ext: '.heic' }),
      getVersion: async (id: string) => ({ size: inputs[Number(id)].length, mtime: 1 }),
      readChunk: async (id: string) => ({
        content: inputs[Number(id)],
        version: { size: inputs[Number(id)].length, mtime: 1 }
      })
    })
  })

  afterEach(async () => {
    await service._doStop()
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  const history = (branch = 'data', count = inputs.length): CherryUIMessage[] =>
    inputs.slice(0, count).map((content, i) => ({
      id: `history-${i}`,
      role: 'user',
      parts: [
        { type: 'text', text: `photo ${i}` },
        filePart({
          filename: `${i}.heic`,
          mediaType: 'image/heic',
          url:
            branch === 'data'
              ? 'data:image/heic;base64,' + content.toString('base64')
              : `file://${path.join(tmpDir, `${i}.heic`)}`,
          ...(branch === 'entry' && { providerMetadata: { cherry: { fileEntryId: String(i) } } })
        })
      ]
    }))

  const prepare = (messages: CherryUIMessage[], signal?: AbortSignal) =>
    prepareChatMessages(messages, {
      attachments: collectFileAttachments(messages),
      nativeSupport: { image: true, pdf: false, audio: false, video: false },
      isToolCapable: false,
      signal
    })

  const expected = (messages: CherryUIMessage[]) =>
    messages.map((message, i) => ({
      ...message,
      parts: [
        message.parts[0],
        {
          ...message.parts[1],
          filename: `${i}.png`,
          mediaType: 'image/png',
          url: `data:image/png;base64,${png.content.toString('base64')}`
        }
      ]
    }))

  it.each(['entry', 'path', 'data'])(
    'prepares 26 distinct %s HEIF attachments in order within capacity',
    async (branch) => {
      let transcodes = 0,
        peakTranscodes = 0,
        consumers = 0,
        peakConsumers = 0
      vi.spyOn(imageUtils, 'transcodeHeifToPng').mockImplementation(async () => {
        peakTranscodes = Math.max(peakTranscodes, ++transcodes)
        await new Promise((resolve) => setTimeout(resolve, 5))
        transcodes--
        return png
      })
      const getRendition = service.getRendition.bind(service)
      vi.spyOn(service, 'getRendition').mockImplementation(async (...args) => {
        peakConsumers = Math.max(peakConsumers, ++consumers)
        try {
          return await getRendition(...args)
        } finally {
          consumers--
        }
      })
      const messages = history(branch)
      await expect(prepare(messages)).resolves.toEqual(expected(messages))
      expect(peakTranscodes).toBeGreaterThan(0)
      expect(peakTranscodes).toBeLessThanOrEqual(4)
      // The service serializes transcodes itself; admitted consumers expose whether chat work is actually bounded.
      expect(peakConsumers).toBeLessThanOrEqual(4)
    }
  )

  it('retries a transient busy attachment and prepares the turn', async () => {
    vi.spyOn(imageUtils, 'transcodeHeifToPng').mockResolvedValue(png)
    const attempts = vi.spyOn(service, 'getRendition').mockRejectedValueOnce(new IpcError(fileErrorCodes.HEIF_BUSY))
    const messages = history('data', 1)
    await expect(prepare(messages)).resolves.toEqual(expected(messages))
    expect(attempts.mock.calls.length).toBe(2)
  })

  it('rejects the turn with the busy detail after at most two retries', async () => {
    const attempts = vi.spyOn(service, 'getRendition').mockRejectedValue(new IpcError(fileErrorCodes.HEIF_BUSY))
    await expect(prepare(history('data', 1))).rejects.toMatchObject({
      name: 'HeifAttachmentError',
      detailI18nKey: 'heif_detail_busy'
    })
    expect(attempts.mock.calls.length).toBe(3)
  })

  it('releases active and queued work on abort even while a rendition remains pending', async () => {
    const controller = new AbortController()
    const reason = new DOMException('history cancelled', 'AbortError')
    const admitted: string[] = []
    let recoveryCount = 0
    let releaseRecovery!: () => void
    const recoveryGate = new Promise<void>((resolve) => {
      releaseRecovery = resolve
    })
    const getRendition = service.getRendition.bind(service)
    vi.spyOn(imageUtils, 'transcodeHeifToPng').mockResolvedValue(png)
    vi.spyOn(service, 'getRendition').mockImplementation(async (source, signal) => {
      if (signal === controller.signal) {
        admitted.push(source.kind)
        return new Promise(() => {})
      }
      recoveryCount++
      await recoveryGate
      return getRendition(source, signal)
    })
    const pending = prepare(history(), controller.signal).catch((error: unknown) => error)
    await vi.waitFor(() => expect(admitted.length).toBeGreaterThan(0))
    controller.abort(reason)
    const outcome = await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve('abort did not release HEIF work'), 100))
    ])
    expect(outcome).toBe(reason)
    const messages = history('data', 4)
    const recovery = prepare(messages)
    await vi.waitFor(() => expect(recoveryCount).toBe(4))
    releaseRecovery()
    await expect(recovery).resolves.toEqual(expected(messages))
    expect(admitted.length).toBeLessThanOrEqual(4)
  })

  it('cancels busy backoff with the original abort and does not retry cancelled work', async () => {
    const controller = new AbortController()
    const reason = new DOMException('cancel busy retry', 'AbortError')
    vi.spyOn(imageUtils, 'transcodeHeifToPng').mockResolvedValue(png)
    const attempts = vi.spyOn(service, 'getRendition').mockRejectedValueOnce(new IpcError(fileErrorCodes.HEIF_BUSY))
    const pending = prepare(history('data', 1), controller.signal)
    const rejected = expect(pending).rejects.toBe(reason)
    await vi.waitFor(() => expect(attempts.mock.calls.length).toBe(1), { interval: 1 })
    controller.abort(reason)
    await rejected
    const messages = history('data', 1)
    await expect(prepare(messages)).resolves.toEqual(expected(messages))
    expect(attempts.mock.calls.length).toBe(2)
  })
})
