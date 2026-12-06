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
    const part = {
      type: 'file' as const,
      filename: 'screenshot.bmp',
      mediaType: 'image/bmp',
      url: `data:image/bmp;base64,${twoByTwoBmp().toString('base64')}`
    }
    const out = await materializeNativeFilePart(part)
    expect(out?.mediaType).toBe('image/png')
    const bytes = Buffer.from(out!.url.slice(out!.url.indexOf(',') + 1), 'base64')
    const metadata = await sharp(bytes).metadata()
    expect(metadata.format).toBe('png')
    expect([metadata.width, metadata.height]).toEqual([2, 2])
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

/** Minimal 2×2 24-bit BMP: no encoder in sharp produces BMP, so build the header by hand. */
function twoByTwoBmp(): Buffer {
  const width = 2
  const height = 2
  const rowSize = Math.ceil((width * 3) / 4) * 4
  const pixelBytes = rowSize * height
  const buffer = Buffer.alloc(54 + pixelBytes)
  buffer.write('BM', 0, 'ascii')
  buffer.writeUInt32LE(buffer.length, 2)
  buffer.writeUInt32LE(54, 10)
  buffer.writeUInt32LE(40, 14)
  buffer.writeInt32LE(width, 18)
  buffer.writeInt32LE(height, 22)
  buffer.writeUInt16LE(1, 26)
  buffer.writeUInt16LE(24, 28)
  buffer.writeUInt32LE(pixelBytes, 34)
  for (let offset = 54; offset < buffer.length; offset += 3) {
    buffer[offset] = 0x1e
    buffer[offset + 1] = 0x52
    buffer[offset + 2] = 0x7f
  }
  return buffer
}
