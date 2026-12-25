import { randomBytes } from 'node:crypto'

import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'

import type { CherryUIMessage } from '@shared/data/types/message'

import {
  clearOutboundMediaVariantCacheForTest,
  compactOutboundMedia,
  currentTurnMaxImageBytesFor,
  DEFAULT_UPSTREAM_BODY_LIMIT,
  formatUnavailableMediaPlaceholder,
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

  it('rescues a near-cap animated PNG as a first-frame still instead of dispatching it over the encoded ceiling', async () => {
    const apngUrl = await noisyApngDataUrl(1700)
    // Fixture guard: raw bytes fit the 10 MiB materialization cap, but the
    // base64 wire length exceeds the 10 MiB encoded ceiling.
    const rawBytes = Buffer.from(apngUrl.split(',')[1], 'base64').length
    expect(rawBytes).toBeLessThanOrEqual(10 * MiB)
    expect(apngUrl.length).toBeGreaterThan(10 * MiB)

    const messages: CherryUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'file', mediaType: 'image/png', url: apngUrl, filename: 'old.png' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Noted' }] },
      {
        id: 'u2',
        role: 'user',
        parts: [{ type: 'file', mediaType: 'image/png', url: apngUrl, filename: 'curr.png' }]
      }
    ]

    const result = await compactOutboundMedia(messages, { bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT })
    expect(result.reencodedCount).toBe(2)

    const histPart = result.messages[0].parts[0] as { mediaType: string; url: string }
    const currPart = result.messages[2].parts[0] as { mediaType: string; url: string }
    expect(histPart.mediaType).toBe('image/jpeg')
    expect(currPart.mediaType).toBe('image/jpeg')
    expect(histPart.url.length).toBeLessThan(apngUrl.length)
    expect(currPart.url.length).toBeLessThan(apngUrl.length)

    const histMeta = await sharp(Buffer.from(histPart.url.split(',')[1], 'base64')).metadata()
    expect(Math.max(histMeta.width ?? 0, histMeta.height ?? 0)).toBeLessThanOrEqual(1568)
    const currMeta = await sharp(Buffer.from(currPart.url.split(',')[1], 'base64')).metadata()
    expect([currMeta.width, currMeta.height]).toEqual([1700, 1700])
  })

  it('passes an animated PNG under the encoded ceiling through intact even above the compaction threshold', async () => {
    const apngUrl = await noisyApngDataUrl(1200)
    // Fixture guard: above the current-turn compaction threshold, below the
    // encoded ceiling — frames must survive untouched.
    expect(apngUrl.length).toBeGreaterThan(1.5 * MiB)
    expect(apngUrl.length).toBeLessThanOrEqual(10 * MiB)

    const messages: CherryUIMessage[] = [
      {
        id: 'u1',
        role: 'user',
        parts: [{ type: 'file', mediaType: 'image/png', url: apngUrl, filename: 'anim.png' }]
      }
    ]

    const result = await compactOutboundMedia(messages, { bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT })
    expect(result.reencodedCount).toBe(0)
    expect((result.messages[0].parts[0] as { url: string }).url).toBe(apngUrl)
  })
})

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

/** Incompressible APNG data URL so the wire length tracks the raw byte length. */
async function noisyApngDataUrl(edge: number): Promise<string> {
  const raw = randomBytes(edge * edge * 3)
  const png = await sharp(raw, { raw: { width: edge, height: edge, channels: 3 } })
    .png()
    .toBuffer()
  return `data:image/png;base64,${withAnimationHeader(png, 2).toString('base64')}`
}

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

  it('formats unavailable media placeholders with optional name, dimensions, and sourcePath', () => {
    expect(formatUnavailableMediaPlaceholder({ modality: 'image', mimeType: 'image/png' })).toBe(
      '[image attachment unavailable: the stored image file could not be read; "media" (image/png).]'
    )
    expect(
      formatUnavailableMediaPlaceholder({
        modality: 'image',
        name: 'chart.png',
        mimeType: 'image/png',
        width: 800,
        height: 600,
        sourcePath: '/tmp/chart.png'
      })
    ).toBe(
      '[image attachment unavailable: the stored image file could not be read; "chart.png" (image/png, 800x600px). Original path: "/tmp/chart.png".]'
    )
    expect(formatUnavailableMediaPlaceholder({ modality: 'audio', mimeType: 'audio/mpeg' })).toBe(
      '[audio attachment unavailable: the stored audio file could not be read; "media" (audio/mpeg).]'
    )
    expect(formatUnavailableMediaPlaceholder({ modality: 'video', mimeType: 'video/mp4' })).toBe(
      '[video attachment unavailable: the stored video file could not be read; "media" (video/mp4).]'
    )
  })
})
