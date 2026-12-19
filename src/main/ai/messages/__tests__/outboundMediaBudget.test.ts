import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { inflateSync } from 'node:zlib'

import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import * as image from '@main/utils/image'
import type { CherryUIMessage } from '@shared/data/types/message'

import {
  clearOutboundMediaVariantCacheForTest,
  compactOutboundMedia,
  currentTurnMaxImageBytesFor,
  DEFAULT_UPSTREAM_BODY_LIMIT,
  HISTORICAL_IMAGE_COMPACT_THRESHOLD,
  inlineMediaWireBytes,
  outboundMediaBudgetFor,
  pruneOutboundMedia,
  RADEON_CLOUD_BODY_LIMIT,
  resolveProtectedMessageIndex,
  upstreamBodyLimit
} from '../outboundMediaBudget'

const KiB = 1024
const MiB = 1024 * KiB

function fakeDataUrl(mimeType: string, wireBytes: number, seed = 'A'): string {
  const prefix = `data:${mimeType};base64,`
  const payloadLen = Math.max(0, wireBytes - prefix.length)
  return prefix + seed.repeat(Math.ceil(payloadLen / Math.max(1, seed.length))).slice(0, payloadLen)
}

async function noisyPngDataUrl(width: number, height: number, withAlpha = false): Promise<string> {
  const channels = withAlpha ? 4 : 3
  const raw = Buffer.alloc(width * height * channels)
  let seed = 12345
  for (let pixel = 0; pixel < width * height; pixel++) {
    const x = pixel % width
    const y = Math.floor(pixel / width)
    const vals = [(x * 255) / width, (y * 255) / height, 128, 210]
    for (let channel = 0; channel < channels; channel++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      raw[pixel * channels + channel] = Math.max(0, Math.min(255, Math.round(vals[channel]) + ((seed >> 16) % 24) - 12))
    }
  }
  const png = await sharp(raw, { raw: { width, height, channels } }).png().toBuffer()
  return `data:image/png;base64,${png.toString('base64')}`
}

afterEach(() => {
  clearOutboundMediaVariantCacheForTest()
})

describe('outboundMediaBudget resolvers', () => {
  it('resolves upstream body limits and dual byte/image watermarks', () => {
    expect(upstreamBodyLimit({ id: 'radeon-cloud', presetProviderId: 'radeon-cloud' })).toBe(RADEON_CLOUD_BODY_LIMIT)
    expect(upstreamBodyLimit({ id: 'openai', presetProviderId: 'openai' })).toBe(DEFAULT_UPSTREAM_BODY_LIMIT)

    expect(outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT)).toEqual({
      highBytes: 12 * MiB,
      targetBytes: 6 * MiB,
      stepBytes: 3 * MiB,
      highImages: 20,
      targetImages: 10,
      stepImages: 5
    })
    expect(outboundMediaBudgetFor(RADEON_CLOUD_BODY_LIMIT)).toEqual({
      highBytes: 3 * MiB,
      targetBytes: 1.5 * MiB,
      stepBytes: 768 * KiB,
      highImages: 20,
      targetImages: 10,
      stepImages: 5
    })
    expect(
      outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT, { id: 'pixtral-large-latest', name: 'Pixtral' })
    ).toEqual({
      highBytes: 12 * MiB,
      targetBytes: 6 * MiB,
      stepBytes: 3 * MiB,
      highImages: 8,
      targetImages: 4,
      stepImages: 2
    })
    expect(currentTurnMaxImageBytesFor(DEFAULT_UPSTREAM_BODY_LIMIT)).toBe(1.5 * MiB)
    expect(currentTurnMaxImageBytesFor(RADEON_CLOUD_BODY_LIMIT)).toBe((5 * MiB) / 8)
  })
})

describe('resolveProtectedMessageIndex', () => {
  it('protects post-assistant messages including multi-step tool loops while preserving assistant-ended last-user fallback', () => {
    expect(resolveProtectedMessageIndex([])).toBe(0)
    expect(resolveProtectedMessageIndex([{ role: 'user' }])).toBe(0)
    expect(resolveProtectedMessageIndex([{ role: 'system' }, { role: 'user' }])).toBe(0)
    expect(resolveProtectedMessageIndex([{ role: 'user' }, { role: 'assistant' }, { role: 'user' }])).toBe(2)
    expect(
      resolveProtectedMessageIndex([{ role: 'user' }, { role: 'assistant' }, { role: 'user' }, { role: 'user' }])
    ).toBe(2)
    expect(
      resolveProtectedMessageIndex([
        { role: 'user' },
        { role: 'assistant' },
        { role: 'tool' },
        { role: 'assistant' },
        { role: 'tool' }
      ])
    ).toBe(4)
    expect(
      resolveProtectedMessageIndex([
        { role: 'user' },
        { role: 'assistant' },
        { role: 'toolResult' },
        { role: 'assistant' },
        { role: 'toolResult' },
        { role: 'toolResult' }
      ])
    ).toBe(4)
    expect(
      resolveProtectedMessageIndex([{ role: 'user' }, { role: 'assistant' }, { role: 'user' }, { role: 'assistant' }])
    ).toBe(2)
    expect(resolveProtectedMessageIndex([{ role: 'assistant' }])).toBe(0)
    expect(resolveProtectedMessageIndex([{ role: 'assistant' }, { role: 'toolResult' }, { role: 'assistant' }])).toBe(2)
  })
})

describe('compactOutboundMedia disk cache', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'cherry-media-cache-'))
    const getPath = vi.spyOn(application, 'getPath').mockReturnValue(dir)
    return async () => {
      getPath.mockRestore()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each(['hist-1568-384k', 'cur-q80'])('preserves both APNG frames despite a flattened %s JPEG', async (profile) => {
    // The CherryIN regression fixture has two uncompressed 300×200 RGB frames.
    const apng = inflateSync(
      Buffer.from(
        'eNrt1bFKQmEYgOHvlwhR3Jq8ggYvQsNQSSrCobEwHJpqcwtyamhq7B7aG8JG6RaqJegKagmJ0x/hNRj4HB7O93PgnOGDl3O1v9upVeqViKj1uu2DiNTI51m5lO+vDzu/o3w8HPTz/D3Hx/XNWR710d+zWLwQiytF/tjL/flGlKbfvXZrME4xL9YiCmCprABECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBBFaAYgQRAiIEEQIiBBECP/AV7EeSgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIEEVoBiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIhwxaXPabVpDUoERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgRECCIErABECCIERAgiBJZl723SjfeLZs6xPhoO+nmmrJHnLBZXikpE5+n2MUqPaXTSGuRnpXGKebEWOgY/UxAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQISBCECEgQhAhIEIQIWAFIEIQISBCECEgQhAhIEL4KtaVCIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIIgRECCIERAgiBEQIIgRECCIERAgiBEQIIgREuOrS57TatAYlAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEQIiBBECIgQRAiIEEYIIrQBECCIElqW3PemeHj5v5hijt73bvts6uvwBzU01ew==',
        'base64'
      )
    )

    const base64 = apng.toString('base64')
    const url = `data:image/png;base64,${base64}`
    const filename = `${createHash('sha256').update(base64).digest('hex')}_${profile}.json`
    const jpeg = await sharp(apng).jpeg().toBuffer()
    await writeFile(
      path.join(dir, filename),
      JSON.stringify({ mimeType: 'image/jpeg', base64: jpeg.toString('base64') })
    )
    clearOutboundMediaVariantCacheForTest()

    const messages: CherryUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'file', mediaType: 'image/png', url }] }
    ]
    if (profile === 'hist-1568-384k') {
      messages.push(
        { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'OK' }] },
        { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'Continue' }] }
      )
    }
    const result = await compactOutboundMedia(messages, { bodyLimit: 3 * MiB })
    const part = result.messages[0].parts[0]
    expect({
      reencodedCount: result.reencodedCount,
      savedBytes: result.savedBytes,
      mediaType: part.type === 'file' && part.mediaType
    }).toEqual({ reencodedCount: 0, savedBytes: 0, mediaType: 'image/png' })
    expect(part).toMatchObject({ url })
    expect(await readdir(dir)).toEqual([filename])
  })

  it('reuses a persisted static JPEG after clearing memory', async () => {
    const url = await noisyPngDataUrl(600, 600)
    const messages: CherryUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'file', mediaType: 'image/png', url }] }
    ]
    const options = { bodyLimit: 3 * MiB }
    const first = await compactOutboundMedia(messages, options)
    const part = first.messages[0].parts[0]
    if (part.type !== 'file') throw new Error('Expected an image attachment')
    expect(part.mediaType).toBe('image/jpeg')
    const hash = createHash('sha256').update(url.split(',')[1]).digest('hex')
    await vi.waitFor(async () => {
      const raw = await readFile(path.join(dir, `${hash}_cur-q80-v2.json`), 'utf8')
      expect(JSON.parse(raw)).toEqual({ mimeType: 'image/jpeg', base64: part.url.split(',')[1] })
    })

    clearOutboundMediaVariantCacheForTest()
    const encode = vi.spyOn(image, 'reencodeImageSameDimensions')
    try {
      expect(await compactOutboundMedia(messages, options)).toEqual(first)
      expect(encode).not.toHaveBeenCalled()
    } finally {
      encode.mockRestore()
    }
  })
})

describe('compactOutboundMedia', () => {
  it('preserves current-turn dimensions (JPEG for opaque, WebP for alpha) while downscaling oversized historical images <= 1568px', async () => {
    const histUrl = await noisyPngDataUrl(2200, 1100, false)
    const currOpaqueUrl = await noisyPngDataUrl(1100, 1100, false)
    const currAlphaUrl = await noisyPngDataUrl(1100, 1100, true)
    expect(histUrl.length).toBeGreaterThan(HISTORICAL_IMAGE_COMPACT_THRESHOLD)
    expect(currOpaqueUrl.length).toBeGreaterThan(1.5 * MiB)
    expect(currAlphaUrl.length).toBeGreaterThan(1.5 * MiB)

    const messages: CherryUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'file', mediaType: 'image/png', url: histUrl, filename: 'old.png' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Noted' }] },
      {
        id: 'u2',
        role: 'user',
        parts: [
          { type: 'file', mediaType: 'image/png', url: currOpaqueUrl, filename: 'curr-opaque.png' },
          { type: 'file', mediaType: 'image/png', url: currAlphaUrl, filename: 'curr-alpha.png' }
        ]
      }
    ]

    const first = await compactOutboundMedia(messages, { bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT })
    expect(first.reencodedCount).toBe(3)
    expect(first.savedBytes).toBeGreaterThan(0)

    const histPart = first.messages[0].parts[0] as { mediaType: string; url: string }
    const currOpaquePart = first.messages[2].parts[0] as { mediaType: string; url: string }
    const currAlphaPart = first.messages[2].parts[1] as { mediaType: string; url: string }

    expect(histPart.mediaType).toBe('image/jpeg')
    const histMeta = await sharp(Buffer.from(histPart.url.split(',')[1], 'base64')).metadata()
    expect([histMeta.width, histMeta.height]).toEqual([1568, 784])

    expect(currOpaquePart.mediaType).toBe('image/jpeg')
    const currOpaqueMeta = await sharp(Buffer.from(currOpaquePart.url.split(',')[1], 'base64')).metadata()
    expect([currOpaqueMeta.width, currOpaqueMeta.height]).toEqual([1100, 1100])

    expect(currAlphaPart.mediaType).toBe('image/webp')
    const currAlphaMeta = await sharp(Buffer.from(currAlphaPart.url.split(',')[1], 'base64')).metadata()
    expect([currAlphaMeta.width, currAlphaMeta.height]).toEqual([1100, 1100])

    // Second pass hits the deterministic variant cache and produces byte-identical URLs.
    const second = await compactOutboundMedia(messages, { bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT })
    expect((second.messages[0].parts[0] as { url: string }).url).toBe(histPart.url)
  })
})

describe('pruneOutboundMedia', () => {
  it('measures inline PDF, video, and audio payloads alongside images', () => {
    const pdfPart = {
      type: 'file' as const,
      mediaType: 'application/pdf',
      url: fakeDataUrl('application/pdf', 2 * MiB)
    }
    const audioPart = { type: 'file' as const, mediaType: 'audio/mp3', url: fakeDataUrl('audio/mp3', 1 * MiB) }
    const videoPart = { type: 'file' as const, mediaType: 'video/mp4', url: fakeDataUrl('video/mp4', 2 * MiB) }
    expect(inlineMediaWireBytes(pdfPart)).toBe(2 * MiB)
    expect(inlineMediaWireBytes(audioPart)).toBe(1 * MiB)
    expect(inlineMediaWireBytes(videoPart)).toBe(2 * MiB)

    const budget = outboundMediaBudgetFor(RADEON_CLOUD_BODY_LIMIT) // highBytes 3 MiB
    const messages: CherryUIMessage[] = [
      {
        id: 'u1',
        role: 'user',
        parts: [
          { ...pdfPart, filename: 'spec.pdf' },
          { ...audioPart, filename: 'clip.mp3' }
        ]
      },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Reviewed' }] },
      { id: 'u2', role: 'user', parts: [{ ...videoPart, filename: 'demo.mp4' }] }
    ]

    const result = pruneOutboundMedia(messages, budget, { recoveryHint: 'read_file' })
    expect(result.omittedCount).toBe(2)
    expect(result.messages[0].parts[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('"spec.pdf" (application/pdf')
    })
    expect((result.messages[0].parts[0] as { text: string }).text).toContain('Use the read_file tool')
    // Current turn video stays untouched
    expect(result.messages[2].parts[0]).toBe(messages[2].parts[0])
  })

  it('enforces image-count watermarks with quantum step stability even when total bytes fit', () => {
    const mistralBudget = outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT, { id: 'mistral-large', name: 'Mistral' })
    const makeHistory = (imageCount: number): CherryUIMessage[] => {
      const msgs: CherryUIMessage[] = []
      for (let i = 0; i < imageCount; i++) {
        msgs.push({
          id: `a${i}`,
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolCallId: `call_${i}`,
              toolName: 'read',
              state: 'output-available',
              input: { path: `/tmp/shot-${i}.png` },
              output: ''
            } as unknown as CherryUIMessage['parts'][number]
          ]
        })
        msgs.push({
          id: `u${i}`,
          role: 'user',
          parts: [
            { type: 'text', text: `[tool-result attachment call_id="call_${i}" image=1]` },
            { type: 'file', mediaType: 'image/png', url: fakeDataUrl('image/png', 8 * KiB, String(i % 9)) }
          ]
        })
      }
      return msgs
    }

    // Mistral: highImages=8, targetImages=4, stepImages=2 -> at 9 images omit ceil((9-4)/2)*2 = 6 images!
    const atNine = pruneOutboundMedia(makeHistory(9), mistralBudget)
    expect(atNine.omittedCount).toBe(6)
    expect((atNine.messages[1].parts[1] as { text: string }).text).toContain('"/tmp/shot-0.png"')
    // At 10 images, target is still 6 -> prefix cut point holds!
    const atTen = pruneOutboundMedia(makeHistory(10), mistralBudget)
    expect(atTen.omittedCount).toBe(6)
    expect(atTen.messages.slice(0, 12)).toEqual(atNine.messages.slice(0, 12))
  })

  it('emits read_file recovery hints only for allow-listed readable attachments using their deduplicated handle (Finding #10)', () => {
    const budget = outboundMediaBudgetFor(RADEON_CLOUD_BODY_LIMIT) // highBytes 3 MiB
    const messages: CherryUIMessage[] = [
      {
        id: 'u1',
        role: 'user',
        parts: [
          {
            type: 'file',
            mediaType: 'application/pdf',
            filename: 'spec.pdf',
            url: fakeDataUrl('application/pdf', 2 * MiB),
            providerMetadata: { cherry: { fileEntryId: 'entry-pdf' } }
          } as unknown as CherryUIMessage['parts'][number],
          {
            type: 'file',
            mediaType: 'audio/mp3',
            filename: 'voice.mp3',
            url: fakeDataUrl('audio/mp3', 1.5 * MiB),
            providerMetadata: { cherry: { fileEntryId: 'entry-audio' } }
          } as unknown as CherryUIMessage['parts'][number],
          {
            type: 'file',
            mediaType: 'application/pdf',
            filename: 'unmanaged.pdf',
            url: fakeDataUrl('application/pdf', 1.5 * MiB)
          }
        ]
      },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Noted' }] },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'Follow up' }] }
    ]

    const result = pruneOutboundMedia(messages, budget, {
      readFileHandles: new Map([
        ['entry-pdf', 'spec.pdf (2)'],
        ['entry-audio', 'voice.mp3']
      ])
    })

    expect(result.omittedCount).toBe(3)
    const pdfPlaceholder = (result.messages[0].parts[0] as { text: string }).text
    const audioPlaceholder = (result.messages[0].parts[1] as { text: string }).text
    const unmanagedPlaceholder = (result.messages[0].parts[2] as { text: string }).text

    expect(pdfPlaceholder).toContain('"spec.pdf (2)"')
    expect(pdfPlaceholder).toContain('Use the read_file tool')
    expect(audioPlaceholder).not.toContain('read_file')
    expect(unmanagedPlaceholder).not.toContain('read_file')
  })
})
