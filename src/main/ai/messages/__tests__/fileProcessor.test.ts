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

import { materializeNativeFilePart, measureMaxImageEdge, resolveImageEdgeLimit } from '../fileProcessor'

const filePart = (p: Partial<FileUIPart>): FileUIPart => ({
  type: 'file',
  url: '',
  mediaType: 'application/octet-stream',
  ...p
})

// A request routed to a provider with a known 8192 px edge limit (see resolveImageEdgeLimit).
const EDGE = { imageEdgeLimit: 8192 }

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

  it('pads a thin static image for a local agent without imposing a maximum edge', async () => {
    const bytes = await input(256, 4)
    const result = await materializeNativeFilePart(partFor(bytes), undefined, { enforceProviderImageEdges: false })
    const output = Buffer.from(result!.url.split(',')[1], 'base64')
    expect(await sharp(output).metadata()).toMatchObject({ width: 256, height: 15 })
    const wide = await input(8300, 40)
    const kept = partFor(wide)
    expect(await materializeNativeFilePart(kept, undefined, { enforceProviderImageEdges: false })).toEqual(kept)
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

  it('uses the named failure note when all-frame metadata rejects an oversized animation', async () => {
    const bytes = await input(23, 17)
    const part = filePart({ url: `data:image/gif;base64,${bytes.toString('base64')}`, mediaType: 'image/gif' })
    const metadata = vi
      .spyOn(sharp.prototype, 'metadata')
      .mockRejectedValueOnce(new Error('Input image exceeds pixel limit'))
      .mockResolvedValueOnce({ format: 'gif', width: 8400, height: 20, pageHeight: 20, pages: 600 })
    const reason = vi.fn()
    try {
      expect(await materializeNativeFilePart(part, reason, EDGE)).toBeNull()
      expect(reason).toHaveBeenCalledWith(expect.stringContaining('8192'))
    } finally {
      metadata.mockRestore()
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
      expect(await materializeNativeFilePart(part, undefined, EDGE)).toEqual(part)
    } finally {
      metadata.mockRestore()
    }
  })

  // Distinct background colors keep each fixture's bytes unique so the
  // per-image decision cache cannot replay another test's outcome.
  const uniqueInput = async (red: number) =>
    sharp({ create: { width: 4, height: 4, channels: 4, background: { r: red, g: 34, b: 56, alpha: 0.5 } } })
      .png()
      .toBuffer()

  it('emits the failure note when a thin many-frame animation cannot be padded within the pixel budget after downscale', async () => {
    const part = partFor(await uniqueInput(201))
    // 8400x8 with 820 frames: the 8192x7 downscale fits the pixel budget, but
    // padding to 8192x15 would exceed it, and 8192x7 violates the minimum
    // edge, so neither bound can be met and the named failure note must win
    // over returning the oversized original.
    const metadata = vi.spyOn(sharp.prototype, 'metadata').mockResolvedValueOnce({
      format: 'png',
      width: 8400,
      height: 8,
      pageHeight: 8,
      pages: 820
    })
    try {
      expect(await materializeNativeFilePart(part, undefined, EDGE)).toBeNull()
    } finally {
      metadata.mockRestore()
    }
  })

  it('emits the failure note when encoding fails after a downscale that left a sub-minimum edge', async () => {
    const part = partFor(await uniqueInput(202))
    const metadata = vi.spyOn(sharp.prototype, 'metadata').mockResolvedValueOnce({
      format: 'png',
      width: 9000,
      height: 10,
      pageHeight: 10,
      pages: 1
    })
    const extend = vi.spyOn(sharp.prototype, 'extend').mockImplementationOnce(() => {
      throw new Error('encoder failed')
    })
    try {
      // The 8192x9 downscale violates the minimum edge; the original violates
      // the maximum, so the named failure note wins over both fallbacks.
      expect(await materializeNativeFilePart(part, undefined, EDGE)).toBeNull()
    } finally {
      extend.mockRestore()
      metadata.mockRestore()
    }
  })

  it('preserves both animation frames and their timing', async () => {
    const raw = Buffer.concat([Buffer.alloc(4 * 4 * 3, 40), Buffer.alloc(4 * 4 * 3, 200)])
    const bytes = await sharp(raw, { raw: { width: 4, height: 8, channels: 3, pageHeight: 4 } })
      .gif({ delay: [100, 200], loop: 3 })
      .toBuffer()
    const part = filePart({ url: `data:image/gif;base64,${bytes.toString('base64')}`, mediaType: 'image/gif' })
    const result = await materializeNativeFilePart(part, undefined, EDGE)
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
      const managed = await materializeNativeFilePart(filePart({ providerMetadata: metadata }), undefined, EDGE)
      const legacy = await materializeNativeFilePart(filePart({ url: `file://${filename}` }), undefined, EDGE)
      readMock.mockRejectedValueOnce(new Error('missing'))
      const rescued = await materializeNativeFilePart(
        filePart({ url: `file://${filename}`, providerMetadata: metadata }),
        undefined,
        EDGE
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

describe('image edge limit gating', () => {
  it.each([
    [{ providerId: 'deepseek' }, 8192],
    [{ providerId: 'custom-1', presetProviderId: 'deepseek' }, 8192],
    [{ providerId: 'openrouter', modelId: 'deepseek/deepseek-chat' }, 8192],
    [{ providerId: 'openai', modelId: 'gpt-5' }, null],
    [{}, null]
  ])('resolves %j to %s', (target, expected) => {
    expect(resolveImageEdgeLimit(target)).toBe(expected)
  })

  it('keeps an oversized image untouched when the provider has no known edge limit', async () => {
    const bytes = await sharp({ create: { width: 8300, height: 40, channels: 3, background: '#0f1e2d' } })
      .png()
      .toBuffer()
    const part = filePart({ url: `data:image/png;base64,${bytes.toString('base64')}`, mediaType: 'image/png' })
    expect(await materializeNativeFilePart(part)).toEqual(part)
    expect(await materializeNativeFilePart(part, undefined, { imageEdgeLimit: null })).toEqual(part)
    const limited = await materializeNativeFilePart(part, undefined, EDGE)
    const metadata = await sharp(Buffer.from(limited!.url.split(',')[1], 'base64')).metadata()
    expect(metadata.width).toBe(8192)
  })

  it('still pads a thin image below the minimum edge without a provider edge limit', async () => {
    const bytes = await sharp({ create: { width: 8300, height: 10, channels: 3, background: '#0f1e2d' } })
      .png()
      .toBuffer()
    const part = filePart({ url: `data:image/png;base64,${bytes.toString('base64')}`, mediaType: 'image/png' })
    const out = await materializeNativeFilePart(part)
    const metadata = await sharp(Buffer.from(out!.url.split(',')[1], 'base64')).metadata()
    expect([metadata.width, metadata.height]).toEqual([8300, 15])
  })

  it('names the attachment dimensions and the limit when an oversized image cannot be resized', async () => {
    const bytes = await sharp({ create: { width: 9000, height: 20, channels: 3, background: '#0f1e2d' } })
      .png()
      .toBuffer()
    const part = filePart({ url: `data:image/png;base64,${bytes.toString('base64')}`, mediaType: 'image/png' })
    const reason = vi.fn()
    const resize = vi.spyOn(sharp.prototype, 'resize').mockImplementationOnce(() => {
      throw new Error('encoder failed')
    })
    try {
      expect(await materializeNativeFilePart(part, reason, EDGE)).toBeNull()
      expect(reason).toHaveBeenCalledWith('image is 9000x20, over the 8192 px provider limit, and could not be resized')
    } finally {
      resize.mockRestore()
    }
  })
})

describe('attachment image downscaling', () => {
  const input = async (width: number, height: number) =>
    sharp({ create: { width, height, channels: 4, background: { r: 12, g: 34, b: 56, alpha: 0.5 } } })
      .png()
      .toBuffer()
  const partFor = (bytes: Buffer): FileUIPart =>
    filePart({
      url: `data:image/png;base64,${bytes.toString('base64')}`,
      mediaType: 'image/png',
      filename: 'panorama.png'
    })

  it.each([
    [8300, 20, 8192, 19],
    [20, 8300, 19, 8192]
  ])('downscales %i×%i so no edge exceeds the provider limit', async (width, height, outWidth, outHeight) => {
    const part = partFor(await input(width, height))
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const snapshot = structuredClone(part)
    const result = await materializeNativeFilePart(part, undefined, EDGE)
    const output = Buffer.from(result!.url.split(',')[1], 'base64')
    expect(await sharp(output).metadata()).toMatchObject({ width: outWidth, height: outHeight })
    expect(part).toEqual(snapshot)
    expect(result?.filename).toBe('panorama.png')
    expect(result?.mediaType).toBe('image/png')
  })

  it.each([
    [8300, 15, 8192, 15],
    [15, 8300, 15, 8192],
    [9000, 10, 8192, 15]
  ])(
    'downscales %i×%i without dropping the short edge below the minimum',
    async (width, height, outWidth, outHeight) => {
      const part = partFor(await input(width, height))
      const result = await materializeNativeFilePart(part, undefined, EDGE)
      const output = Buffer.from(result!.url.split(',')[1], 'base64')
      expect(await sharp(output).metadata()).toMatchObject({ width: outWidth, height: outHeight })
    }
  )

  it('drops the attachment through the failure-note path when downscaling fails', async () => {
    const part = partFor(await input(8400, 20))
    const resize = vi.spyOn(sharp.prototype, 'resize').mockImplementationOnce(() => {
      throw new Error('encoder failed')
    })
    try {
      expect(await materializeNativeFilePart(part, undefined, EDGE)).toBeNull()
    } finally {
      resize.mockRestore()
    }
  })

  it('caches the downscaled result so history images are not re-encoded', async () => {
    const part = partFor(await input(8500, 20))
    const first = await materializeNativeFilePart(part, undefined, EDGE)
    const decodes = sharpCalls.count
    const second = await materializeNativeFilePart({ ...part }, undefined, EDGE)
    expect(sharpCalls.count).toBe(decodes)
    expect(second).toEqual(first)
  })
})

describe('bounded image replacements and APNG safety', () => {
  const noisyImage = async (height: number) =>
    sharp(randomBytes(8300 * height * 3), { raw: { width: 8300, height, channels: 3 } })
      .png()
      .toBuffer()
  const partFor = (bytes: Buffer): FileUIPart =>
    filePart({
      url: `data:image/png;base64,${bytes.toString('base64')}`,
      mediaType: 'image/png',
      filename: 'animation.png'
    })

  it('uses an explicit failure reason instead of dropping APNG frames during resize', async () => {
    const bytes = await fs.readFile(new URL('./fixtures/oversized-two-frame.png', import.meta.url))
    expect(bytes.includes(Buffer.from('acTL'))).toBe(true)
    const reason = vi.fn()
    expect(await materializeNativeFilePart(partFor(bytes), reason, EDGE)).toBeNull()
    expect(reason).toHaveBeenCalledWith(expect.stringMatching(/animated PNG.*frames.*8192/))
    const cached = vi.fn()
    expect(await materializeNativeFilePart(partFor(bytes), cached, EDGE)).toBeNull()
    expect(cached).toHaveBeenCalledWith(expect.stringContaining('frames'))
  })

  it('delivers original APNG bytes to local agents even after provider rejection is cached', async () => {
    const bytes = await fs.readFile(new URL('./fixtures/oversized-two-frame.png', import.meta.url))
    const part = partFor(bytes)
    expect(await materializeNativeFilePart(part, undefined, EDGE)).toBeNull()
    expect(await materializeNativeFilePart(part, undefined, { enforceProviderImageEdges: false })).toEqual(part)
    const { localPartContent } = await import('../../runtime/localContent')
    expect(await localPartContent(part, true)).toEqual({
      type: 'image',
      mimeType: 'image/png',
      data: bytes.toString('base64')
    })
    const { acpContent } = await import('../../runtime/acp/acpContent')
    const input = { message: { id: 'apng-local', data: { parts: [part] } } } as Parameters<typeof acpContent>[0]
    expect(await acpContent(input, { image: true, audio: false, embeddedContext: false })).toEqual([
      { type: 'image', mimeType: 'image/png', data: bytes.toString('base64') }
    ])
    expect(await materializeNativeFilePart(part, undefined, EDGE)).toBeNull()
  })

  it('resizes an APNG whose only frame is its default image', async () => {
    const bytes = await fs.readFile(new URL('./fixtures/oversized-one-frame.png', import.meta.url))
    const output = await materializeNativeFilePart(partFor(bytes), undefined, EDGE)
    expect(output).not.toBeNull()
    expect(output!.url).not.toBe(partFor(bytes).url)
    const metadata = await sharp(Buffer.from(output!.url.split(',')[1], 'base64')).metadata()
    expect(metadata.width).toBe(8192)
  })

  it('retains original animated bytes for padding-only APNG input', async () => {
    const bytes = await fs.readFile(new URL('./fixtures/small-two-frame.png', import.meta.url))
    const part = partFor(bytes)
    expect(await materializeNativeFilePart(part, undefined, EDGE)).toEqual(part)
  })

  it('does not retain an individual replacement larger than the byte ceiling', async () => {
    const part = partFor(await noisyImage(40))
    const first = await materializeNativeFilePart(part, undefined, EDGE)
    expect(Buffer.byteLength(first!.url)).toBeGreaterThan(1024 * 1024)
    const count = sharpCalls.count
    const second = await materializeNativeFilePart(part, undefined, EDGE)
    expect(sharpCalls.count).toBeGreaterThan(count)
    expect(second).toEqual(first)
  })

  it('evicts older replacements when their combined bytes exceed the ceiling', async () => {
    const parts: FileUIPart[] = []
    let bytes = 0
    for (let i = 0; i < 40; i++) {
      const part = partFor(await noisyImage(15))
      parts.push(part)
      const output = await materializeNativeFilePart(part, undefined, EDGE)
      bytes += Buffer.byteLength(output!.url)
    }
    expect(bytes).toBeGreaterThan(16 * 1024 * 1024)
    const count = sharpCalls.count
    await materializeNativeFilePart(parts[0], undefined, EDGE)
    expect(sharpCalls.count).toBeGreaterThan(count)
  })
})

describe('measureMaxImageEdge', () => {
  const dataPart = async (width: number, height: number) => {
    const bytes = await sharp({
      create: { width, height, channels: 3, background: { r: 1, g: 2, b: 3 } }
    })
      .png()
      .toBuffer()
    return { type: 'file', mediaType: 'image/png', url: `data:image/png;base64,${bytes.toString('base64')}` }
  }

  it('returns the longest edge across the attached images', async () => {
    const parts = [await dataPart(100, 40), await dataPart(30, 220)]
    expect(await measureMaxImageEdge([{ parts }])).toBe(220)
  })

  it('returns null when there are no images or one cannot be read', async () => {
    expect(await measureMaxImageEdge([{ parts: [{ type: 'text' }] }])).toBeNull()
    expect(
      await measureMaxImageEdge([
        { parts: [{ type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' }] }
      ])
    ).toBeNull()
  })
})
