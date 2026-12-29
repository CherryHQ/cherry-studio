import type { ModelMessage } from 'ai'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'

import type { CherryUIMessage } from '@shared/data/types/message'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { routeToolResultMedia } from '../messageCapabilities'
import {
  clearOutboundMediaVariantCacheForTest,
  compactOutboundMedia,
  currentTurnMaxImageBytesFor,
  declaredUpstreamBodyLimit,
  DEFAULT_UPSTREAM_BODY_LIMIT,
  fitModelMessagesToHardBodyLimit,
  fitOutboundImageSameDimensionsBase64,
  formatUnavailableMediaPlaceholder,
  hardOutboundPayloadCapFor,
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

async function densePngDataUrl(width: number, height: number, seedOffset = 0): Promise<string> {
  const raw = Buffer.alloc(width * height * 3)
  let seed = (0x12345678 + seedOffset * 2654435761) >>> 0
  for (let i = 0; i < raw.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    raw[i] = seed & 0xff
    if (i + 1 < raw.length) raw[i + 1] = (seed >>> 8) & 0xff
    if (i + 2 < raw.length) raw[i + 2] = (seed >>> 16) & 0xff
    if (i + 3 < raw.length) raw[i + 3] = (seed >>> 24) & 0xff
  }
  const png = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 1 })
    .toBuffer()
  return `data:image/png;base64,${png.toString('base64')}`
}

afterEach(() => {
  clearOutboundMediaVariantCacheForTest()
})

describe('outboundMediaBudget resolvers', () => {
  const customProviderAt = (baseUrl: string) => ({
    id: '3f2b8c1e-6a4d-4e0b-9c57-0d1e2f3a4b5c',
    endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl } }
  })

  it.each([
    'https://developer.amd.com.cn/radeon/v1',
    'https://developer.amd.com.cn/radeon/api/v1',
    'https://developer.amd.com.cn/radeon/api/v1/chat/completions#',
    'https://DEVELOPER.AMD.COM.CN/radeon/api/v1/'
  ])('applies the Radeon 5 MiB limit to a custom provider whose endpoint is %s', (baseUrl) => {
    const provider = customProviderAt(baseUrl)
    expect(declaredUpstreamBodyLimit(provider)).toBe(RADEON_CLOUD_BODY_LIMIT)
    expect(upstreamBodyLimit(provider)).toBe(RADEON_CLOUD_BODY_LIMIT)
  })

  it('applies the Radeon 5 MiB limit when only a non-default endpoint targets the upstream', () => {
    const provider = {
      id: '3f2b8c1e-6a4d-4e0b-9c57-0d1e2f3a4b5c',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com/v1' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://developer.amd.com.cn/radeon/api' }
      }
    }
    expect(declaredUpstreamBodyLimit(provider)).toBe(RADEON_CLOUD_BODY_LIMIT)
  })

  it.each([
    'https://api.example.com/v1',
    'https://api.tokenlab.amd.com/v1',
    'https://developer.amd.com.cn/other/v1',
    'https://developer.amd.com.cn/radeonx/v1',
    'https://developer.amd.com.cn.example.com/radeon/v1',
    'https://example.com/developer.amd.com.cn/radeon/v1',
    'developer.amd.com.cn/radeon/v1',
    ''
  ])('keeps the default limit for a custom provider whose endpoint is %j', (baseUrl) => {
    const provider = customProviderAt(baseUrl)
    expect(declaredUpstreamBodyLimit(provider)).toBeUndefined()
    expect(upstreamBodyLimit(provider)).toBe(DEFAULT_UPSTREAM_BODY_LIMIT)
  })

  it('keeps the default limit for a custom provider without endpoint configs', () => {
    expect(declaredUpstreamBodyLimit({ id: '3f2b8c1e-6a4d-4e0b-9c57-0d1e2f3a4b5c' })).toBeUndefined()
  })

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

  it('fits two dense 3300x2400 current-turn images within the 5 MiB Radeon Cloud body limit while leaving under-cap turns unchanged (#28715)', async () => {
    const denseA = await densePngDataUrl(3300, 2400, 1)
    const denseB = await densePngDataUrl(3300, 2400, 2)
    const denseMessages: CherryUIMessage[] = [
      {
        id: 'u1',
        role: 'user',
        parts: [
          { type: 'text', text: 'Compare these dense renders' },
          { type: 'file', mediaType: 'image/png', url: denseA, filename: 'dense-a.png' },
          { type: 'file', mediaType: 'image/png', url: denseB, filename: 'dense-b.png' }
        ]
      }
    ]

    const compacted = await compactOutboundMedia(denseMessages, {
      bodyLimit: RADEON_CLOUD_BODY_LIMIT,
      hardBodyLimit: RADEON_CLOUD_BODY_LIMIT
    })
    const serializedBytes = Buffer.byteLength(JSON.stringify(compacted.messages), 'utf8')
    expect(serializedBytes).toBeLessThanOrEqual(RADEON_CLOUD_BODY_LIMIT)

    // Both images stay legible decodable images and repeat runs hit deterministic cache.
    for (const partIndex of [1, 2]) {
      const part = compacted.messages[0].parts[partIndex] as { type: string; mediaType: string; url: string }
      expect(part.type).toBe('file')
      const meta = await sharp(Buffer.from(part.url.split(',')[1], 'base64')).metadata()
      expect(meta.width ?? 0).toBeGreaterThanOrEqual(512)
      expect(meta.height ?? 0).toBeGreaterThanOrEqual(384)
    }
    const repeated = await compactOutboundMedia(denseMessages, {
      bodyLimit: RADEON_CLOUD_BODY_LIMIT,
      hardBodyLimit: RADEON_CLOUD_BODY_LIMIT
    })
    expect(repeated.messages).toEqual(compacted.messages)

    // Without an explicit `hardBodyLimit`, Pass 2 never downscales current-turn pixel dimensions.
    const withoutHardLimit = await compactOutboundMedia(denseMessages, { bodyLimit: RADEON_CLOUD_BODY_LIMIT })
    const unscaledMeta = await sharp(
      Buffer.from((withoutHardLimit.messages[0].parts[1] as { url: string }).url.split(',')[1], 'base64')
    ).metadata()
    expect([unscaledMeta.width, unscaledMeta.height]).toEqual([3300, 2400])

    // Under-cap typical screenshots on Radeon keep exact original pixel dimensions.
    const normalShot = await noisyPngDataUrl(1200, 900, false)
    const underCapMessages: CherryUIMessage[] = [
      {
        id: 'u-normal',
        role: 'user',
        parts: [{ type: 'file', mediaType: 'image/png', url: normalShot, filename: 'shot.png' }]
      }
    ]
    const underCap = await compactOutboundMedia(underCapMessages, {
      bodyLimit: RADEON_CLOUD_BODY_LIMIT,
      hardBodyLimit: RADEON_CLOUD_BODY_LIMIT
    })
    const normalPart = underCap.messages[0].parts[0] as { url: string }
    const normalMeta = await sharp(Buffer.from(normalPart.url.split(',')[1], 'base64')).metadata()
    expect([normalMeta.width, normalMeta.height]).toEqual([1200, 900])
  })

  it('preserves exact 2600x1600 pixel dimensions for relocated automation OBSERVATION screenshots in Pass 2 while fitting coexisting images', async () => {
    const obsShot = await densePngDataUrl(2600, 1600, 41)
    const refPhotoA = await densePngDataUrl(3000, 2200, 42)
    const refPhotoB = await densePngDataUrl(3000, 2200, 43)
    const messages: CherryUIMessage[] = [
      {
        id: 'a-obs',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolCallId: 'call_auto_4',
            toolName: 'automation_repl',
            state: 'output-available',
            input: {},
            output:
              '3 earlier observations were OMITTED; only the latest 32 are retained.\nOBSERVATION state-35\n{"width":2600,"height":1600}\n[tool-result attachment call_id="call_auto_4" image=1] (image/png): attached in the following user message'
          } as unknown as CherryUIMessage['parts'][number]
        ]
      },
      {
        id: 'u-obs',
        role: 'user',
        parts: [
          { type: 'text', text: '[tool-result attachment call_id="call_auto_4" image=1]' },
          { type: 'file', mediaType: 'image/png', url: obsShot },
          { type: 'file', mediaType: 'image/png', url: refPhotoA, filename: 'reference-a.png' },
          { type: 'file', mediaType: 'image/png', url: refPhotoB, filename: 'reference-b.png' }
        ]
      }
    ]

    const compacted = await compactOutboundMedia(messages, {
      bodyLimit: RADEON_CLOUD_BODY_LIMIT,
      hardBodyLimit: RADEON_CLOUD_BODY_LIMIT
    })
    expect(Buffer.byteLength(JSON.stringify(compacted.messages), 'utf8')).toBeLessThanOrEqual(RADEON_CLOUD_BODY_LIMIT)

    const obsPart = compacted.messages[1].parts[1] as { type: string; url: string }
    const refPartA = compacted.messages[1].parts[2] as { type: string; url: string }
    const refPartB = compacted.messages[1].parts[3] as { type: string; url: string }
    expect(obsPart.type).toBe('file')
    expect(refPartA.type).toBe('file')
    expect(refPartB.type).toBe('file')

    const obsMeta = await sharp(Buffer.from(obsPart.url.split(',')[1], 'base64')).metadata()
    expect([obsMeta.width, obsMeta.height]).toEqual([2600, 1600])

    // Passing already-compacted output through compactOutboundMedia again performs zero lossy re-encoding.
    const secondPass = await compactOutboundMedia(compacted.messages, {
      bodyLimit: RADEON_CLOUD_BODY_LIMIT,
      hardBodyLimit: RADEON_CLOUD_BODY_LIMIT
    })
    expect(secondPass.reencodedCount).toBe(0)
    expect(secondPass.messages).toBe(compacted.messages)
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

  it('converges on prunable step boundaries on Radeon 5 MiB even when current-turn media exceeds the 1.5 MiB target (#28714)', () => {
    const budget = outboundMediaBudgetFor(RADEON_CLOUD_BODY_LIMIT) // high 3 MiB, target 1.5 MiB, step 768 KiB
    const historicalImgBytes = 216 * KiB // ~432 KiB per 2-image historical turn
    const currentImgBytes = 1350 * KiB // ~2.64 MiB per 2-image current turn (> 1.5 MiB target)

    const buildTurn = (turnCount: number): CherryUIMessage[] => {
      const msgs: CherryUIMessage[] = []
      for (let t = 0; t < turnCount; t++) {
        const isCurrent = t === turnCount - 1
        const size = isCurrent ? currentImgBytes : historicalImgBytes
        msgs.push({
          id: `u${t}`,
          role: 'user',
          parts: [
            { type: 'text', text: `Turn ${t + 1}` },
            {
              type: 'file',
              mediaType: 'image/jpeg',
              url: fakeDataUrl('image/jpeg', size, `A${t}`),
              filename: `a-${t}.jpg`
            },
            {
              type: 'file',
              mediaType: 'image/jpeg',
              url: fakeDataUrl('image/jpeg', size, `B${t}`),
              filename: `b-${t}.jpg`
            }
          ]
        })
        if (!isCurrent) {
          msgs.push({ id: `a${t}`, role: 'assistant', parts: [{ type: 'text', text: `Ack ${t + 1}` }] })
        }
      }
      return msgs
    }

    const results = Array.from({ length: 10 }, (_, idx) => pruneOutboundMedia(buildTurn(idx + 1), budget))
    const omittedCounts = results.map((r) => r.omittedCount)

    // Must settle on 768 KiB prunable step plateaus instead of pruning 2 more images on every single turn (2..18).
    expect(omittedCounts[2]).toBe(4) // Turn 3: 864 KiB historical crosses 768 KiB step -> omit turns 1-2
    expect(omittedCounts[3]).toBe(4) // Turn 4: 1296 KiB historical still in same 768 KiB step -> cut point holds!
    expect(omittedCounts[4]).toBe(8) // Turn 5: 1728 KiB historical crosses 1536 KiB step -> advances cleanly
    expect(omittedCounts[5]).toBe(8) // Turn 6: holds again

    // Prefix on Turn 4 matches Turn 3's omitted turns byte-for-byte, and Turn 3's historical images stay inline.
    expect(results[3].messages.slice(0, 4)).toEqual(results[2].messages.slice(0, 4))
    expect(results[3].messages[4].parts.filter((p) => p.type === 'file')).toHaveLength(2)

    // Repeated call on the same payload is deterministic, and protected current-turn images are never pruned.
    const replay = pruneOutboundMedia(buildTurn(4), budget)
    expect(replay.messages).toEqual(results[3].messages)
    expect(results[9].messages.at(-1)!.parts.filter((p) => p.type === 'file')).toHaveLength(2)
  })

  it('replaces uncompressible oversized current-turn media with a visible omission note when bodyLimit is exceeded (#28715)', () => {
    const budget = outboundMediaBudgetFor(RADEON_CLOUD_BODY_LIMIT)
    const messages: CherryUIMessage[] = [
      {
        id: 'u1',
        role: 'user',
        parts: [
          { type: 'text', text: 'Summarize this PDF' },
          {
            type: 'file',
            mediaType: 'application/pdf',
            filename: 'giant.pdf',
            url: fakeDataUrl('application/pdf', 6 * MiB, 'P')
          }
        ]
      }
    ]

    const result = pruneOutboundMedia(messages, budget, { bodyLimit: RADEON_CLOUD_BODY_LIMIT })
    expect(result.omittedCount).toBe(1)
    expect(Buffer.byteLength(JSON.stringify(result.messages), 'utf8')).toBeLessThanOrEqual(RADEON_CLOUD_BODY_LIMIT)
    expect(result.messages[0].parts[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('"giant.pdf" (application/pdf')
    })
    expect((result.messages[0].parts[1] as { text: string }).text).toContain('exceeds provider payload limit')
  })

  it('keeps the image count within highImages when historical images can be removed', () => {
    const budget = outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT) // highImages=20, targetImages=10, stepImages=5
    const messages: CherryUIMessage[] = [
      ...Array.from({ length: 2 }, (_, index) => ({
        id: `h${index}`,
        role: 'user' as const,
        parts: [{ type: 'file' as const, mediaType: 'image/png', url: fakeDataUrl('image/png', 1024, 'H') }]
      })),
      { id: 'a0', role: 'assistant', parts: [{ type: 'text', text: 'Reviewed.' }] },
      {
        id: 'cur',
        role: 'user',
        parts: Array.from({ length: 19 }, (_, index) => ({
          type: 'file' as const,
          mediaType: 'image/png',
          filename: `cur-${index}.png`,
          url: fakeDataUrl('image/png', 1024, 'C')
        }))
      }
    ]

    const result = pruneOutboundMedia(messages, budget)
    expect(result.omittedCount).toBeGreaterThanOrEqual(1)
    const remainingImages = result.messages.reduce(
      (sum, message) => sum + message.parts.filter((part) => part.type === 'file').length,
      0
    )
    expect(remainingImages).toBeLessThanOrEqual(budget.highImages)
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

describe('fitModelMessagesToHardBodyLimit', () => {
  it('preserves geometry for automation OBSERVATION screenshots and rejects excess oldest shots', async () => {
    const paddedShot = (seed: string) =>
      seed.repeat(Math.ceil((2.6 * MiB) / seed.length)).slice(0, Math.floor(2.6 * MiB))
    const shotA = paddedShot('A')
    const shotB = paddedShot('B')
    const messages: ModelMessage[] = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'automation_repl',
            output: {
              type: 'content',
              value: [
                { type: 'text', text: 'OBSERVATION 1000x1000' },
                { type: 'image-data', data: shotA, mediaType: 'image/png' },
                { type: 'image-data', data: shotB, mediaType: 'image/png' }
              ]
            }
          }
        ]
      }
    ]

    const result = await fitModelMessagesToHardBodyLimit(messages, RADEON_CLOUD_BODY_LIMIT)
    const toolPart = (
      result[0].content as Array<{ output: { value: Array<{ type: string; data?: string; text?: string }> } }>
    )[0]
    const items = toolPart.output.value
    expect(items[1]).toMatchObject({ type: 'text', text: expect.stringContaining('exceeds provider payload limit') })
    expect(items[2]).toEqual({ type: 'image-data', data: shotB, mediaType: 'image/png' })
  })

  it('fits resizable tool-result image-data under the declared Radeon hard cap', async () => {
    const oversizedUrl = await densePngDataUrl(1400, 1400, 7)
    const oversizedBase64 = oversizedUrl.slice(oversizedUrl.indexOf(',') + 1)
    expect(oversizedBase64.length).toBeGreaterThan(hardOutboundPayloadCapFor(RADEON_CLOUD_BODY_LIMIT))

    const messages: ModelMessage[] = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-2',
            toolName: 'read_image',
            output: {
              type: 'content',
              value: [{ type: 'image-data', data: oversizedBase64, mediaType: 'image/png' }]
            }
          }
        ]
      }
    ]

    const result = await fitModelMessagesToHardBodyLimit(messages, RADEON_CLOUD_BODY_LIMIT)
    const toolPart = (
      result[0].content as Array<{ output: { value: Array<{ type: string; data?: string; text?: string }> } }>
    )[0]
    const item = toolPart.output.value[0]
    expect(item.type).toBe('image-data')
    expect(item.data!.length).toBeLessThan(oversizedBase64.length)
    expect(item.data!.length).toBeLessThanOrEqual(hardOutboundPayloadCapFor(RADEON_CLOUD_BODY_LIMIT))
  })

  it('omits historical tool-step images before touching the latest step image', async () => {
    const historicalData = 'H'.repeat(Math.floor(3 * MiB))
    const currentData = 'C'.repeat(Math.floor(2 * MiB))
    const messages: ModelMessage[] = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-old',
            toolName: 'screenshot',
            output: {
              type: 'content',
              value: [{ type: 'image-data', data: historicalData, mediaType: 'image/png' }]
            }
          }
        ]
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-new',
            toolName: 'screenshot',
            output: {
              type: 'content',
              value: [{ type: 'image-data', data: currentData, mediaType: 'image/png' }]
            }
          }
        ]
      }
    ]

    const result = await fitModelMessagesToHardBodyLimit(messages, RADEON_CLOUD_BODY_LIMIT)
    const oldPart = (result[0].content as Array<{ output: { value: Array<{ type: string; text?: string }> } }>)[0]
    const newPart = (result[1].content as Array<{ output: { value: Array<{ type: string; data?: string }> } }>)[0]
    expect(oldPart.output.value[0]).toMatchObject({ type: 'text', text: expect.stringContaining('omitted') })
    expect(newPart.output.value[0]).toEqual({ type: 'image-data', data: currentData, mediaType: 'image/png' })
  })

  it('reencodes oversized automation observation screenshots at identical dimensions to fit the hard body limit', async () => {
    const pngUrl = await noisyPngDataUrl(1200, 800)
    const pngBase64 = pngUrl.slice(pngUrl.indexOf(',') + 1)
    const hardBodyLimit = Math.floor(pngBase64.length * 0.6)
    const hardCap = hardOutboundPayloadCapFor(hardBodyLimit)
    expect(pngBase64.length).toBeGreaterThan(hardCap)

    const messages: ModelMessage[] = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-obs',
            toolName: 'automation_repl',
            output: {
              type: 'content',
              value: [
                { type: 'text', text: 'OBSERVATION 1200x800' },
                { type: 'image-data', data: pngBase64, mediaType: 'image/png' }
              ]
            }
          }
        ]
      }
    ]

    const result = await fitModelMessagesToHardBodyLimit(messages, hardBodyLimit)
    const toolPart = (
      result[0].content as Array<{
        output: { value: Array<{ type: string; data?: string; mediaType?: string }> }
      }>
    )[0]
    const item = toolPart.output.value[1]
    expect(item.type).toBe('image-data')
    expect(item.data!.length).toBeLessThan(pngBase64.length)
    expect(item.data!.length).toBeLessThanOrEqual(hardCap)
    const meta = await sharp(Buffer.from(item.data!, 'base64')).metadata()
    expect(meta.width).toBe(1200)
    expect(meta.height).toBe(800)
  })

  it('preserves geometry for routed OpenAI-compatible automation screenshots wider than 2048px and rejects when fitting fails', async () => {
    const pngUrl = await noisyPngDataUrl(2600, 1600)
    const pngBase64 = pngUrl.slice(pngUrl.indexOf(',') + 1)
    const hardCap = hardOutboundPayloadCapFor(RADEON_CLOUD_BODY_LIMIT)
    expect(pngBase64.length).toBeGreaterThan(hardCap)
    expect(pngBase64.length).toBeLessThanOrEqual(16_000_000)

    // Production Radeon shape: OpenAI wire moves tool-result images into a synthetic user message.
    const routed = routeToolResultMedia(
      [
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-wide',
              toolName: 'automation_repl',
              output: {
                type: 'content',
                value: [
                  { type: 'text', text: 'OBSERVATION obs-wide\n{"id":"obs-wide"}' },
                  { type: 'image-data', data: pngBase64, mediaType: 'image/png' }
                ]
              }
            }
          ]
        }
      ],
      { image: true, video: false, audio: false },
      { image: false, video: false, audio: false }
    )
    expect(routed.map((message) => message.role)).toEqual(['tool', 'user'])

    const result = await fitModelMessagesToHardBodyLimit(routed, RADEON_CLOUD_BODY_LIMIT)
    const userParts = result[1].content as Array<{ type: string; image?: string; text?: string }>
    const imagePart = userParts.find((part) => part.type === 'image')
    const fittedData = typeof imagePart?.image === 'string' ? imagePart.image : ''
    expect(fittedData.length).toBeLessThan(pngBase64.length)
    expect(fittedData.length).toBeLessThanOrEqual(hardCap)
    const meta = await sharp(Buffer.from(fittedData, 'base64')).metadata()
    expect(meta.width).toBe(2600)
    expect(meta.height).toBe(1600)

    const rejected = await fitModelMessagesToHardBodyLimit(routed, 24 * KiB)
    const rejectedParts = rejected[1].content as Array<{ type: string; text?: string; image?: string }>
    expect(rejectedParts.some((part) => part.type === 'image')).toBe(false)
    expect(
      rejectedParts.some((part) => part.type === 'text' && part.text?.includes('exceeds provider payload limit'))
    ).toBe(true)
  })

  it('keeps both a user reference image and a later raw tool PNG screenshot via compression instead of deleting the user image upfront', async () => {
    const userRefUrl = await noisyPngDataUrl(1200, 900)
    const userRefB64 = userRefUrl.slice(userRefUrl.indexOf(',') + 1)
    const toolObsUrl = await noisyPngDataUrl(2600, 1600)
    const toolObsB64 = toolObsUrl.slice(toolObsUrl.indexOf(',') + 1)
    const hardCap = hardOutboundPayloadCapFor(RADEON_CLOUD_BODY_LIMIT)
    expect(userRefB64.length + toolObsB64.length).toBeGreaterThan(hardCap)

    const routed = routeToolResultMedia(
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Compare my reference mockup with the live window' },
            { type: 'image', image: userRefB64, mediaType: 'image/png' }
          ]
        },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'call-live', toolName: 'automation_repl', input: {} }]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-live',
              toolName: 'automation_repl',
              output: {
                type: 'content',
                value: [
                  {
                    type: 'text',
                    text: '2 earlier observations were OMITTED; only the latest 32 are retained.\nOBSERVATION live-3\n{"width":2600,"height":1600}'
                  },
                  { type: 'image-data', data: toolObsB64, mediaType: 'image/png' }
                ]
              }
            }
          ]
        }
      ],
      { image: true, video: false, audio: false },
      { image: false, video: false, audio: false }
    )

    const fitted = await fitModelMessagesToHardBodyLimit(routed, RADEON_CLOUD_BODY_LIMIT)
    expect(Buffer.byteLength(JSON.stringify(fitted), 'utf8')).toBeLessThanOrEqual(RADEON_CLOUD_BODY_LIMIT)

    // Both the user's initial reference image (messages[0]) and the routed 2600x1600 observation screenshot (messages[3]) survive!
    const userMsgParts = fitted[0].content as Array<{ type: string; image?: string }>
    expect(userMsgParts[1].type).toBe('image')
    expect(typeof userMsgParts[1].image).toBe('string')

    const routedObsParts = fitted[3].content as Array<{ type: string; image?: string }>
    const routedObsImage = routedObsParts.find((part) => part.type === 'image')
    expect(routedObsImage).toBeDefined()
    const obsMeta = await sharp(Buffer.from(routedObsImage!.image!, 'base64')).metadata()
    expect([obsMeta.width, obsMeta.height]).toEqual([2600, 1600])
  })

  it('does not treat human user messages starting with "OBSERVATION " as geometry-locked and preserves remote https:// URLs and file-* IDs', async () => {
    const denseUrl = await densePngDataUrl(3000, 2200, 15)
    const denseB64 = denseUrl.slice(denseUrl.indexOf(',') + 1)
    expect(denseB64.length).toBeGreaterThan(hardOutboundPayloadCapFor(RADEON_CLOUD_BODY_LIMIT))

    const messages: ModelMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'OBSERVATION from my field notes: inspect these photos' },
          { type: 'image', image: 'https://example.com/remote-diagram.png', mediaType: 'image/png' },
          { type: 'file', data: 'file-openai-12345', mediaType: 'image/png', filename: 'hosted.png' },
          { type: 'image', image: denseB64, mediaType: 'image/png' }
        ]
      }
    ]

    const fitted = await fitModelMessagesToHardBodyLimit(messages, RADEON_CLOUD_BODY_LIMIT)
    expect(Buffer.byteLength(JSON.stringify(fitted), 'utf8')).toBeLessThanOrEqual(RADEON_CLOUD_BODY_LIMIT)
    const parts = fitted[0].content as Array<{ type: string; image?: string; data?: string }>
    expect(parts[1]).toEqual({ type: 'image', image: 'https://example.com/remote-diagram.png', mediaType: 'image/png' })
    expect(parts[2]).toEqual({
      type: 'file',
      data: 'file-openai-12345',
      mediaType: 'image/png',
      filename: 'hosted.png'
    })
    expect(parts[3].type).toBe('image')
    const meta = await sharp(Buffer.from(parts[3].image!, 'base64')).metadata()
    expect(meta.width ?? 0).toBeLessThanOrEqual(2048)
  })

  it('omits oversized inline audio and PDF payloads under hardCap without starving surviving images, and caches same-dimension variants', async () => {
    const validPngUrl = await noisyPngDataUrl(800, 600)
    const validPngB64 = validPngUrl.slice(validPngUrl.indexOf(',') + 1)
    const hugeAudio = 'A'.repeat(5 * MiB)
    const oldPdf = 'P'.repeat(3 * MiB)

    const messages: ModelMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Earlier document' },
          { type: 'file', data: oldPdf, mediaType: 'application/pdf', filename: 'old.pdf' }
        ]
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Current clip and screenshot' },
          { type: 'file', data: hugeAudio, mediaType: 'audio/wav', filename: 'huge.wav' },
          { type: 'image', image: validPngB64, mediaType: 'image/png' }
        ]
      }
    ]

    const fitted = await fitModelMessagesToHardBodyLimit(messages, RADEON_CLOUD_BODY_LIMIT)
    expect(Buffer.byteLength(JSON.stringify(fitted), 'utf8')).toBeLessThanOrEqual(RADEON_CLOUD_BODY_LIMIT)
    const currentParts = fitted[1].content as Array<{ type: string; text?: string; image?: string }>
    expect(currentParts[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('"huge.wav" (audio/wav')
    })
    // Valid image in the current message was NOT wiped out by `hugeAudio` inflating fixed `nonMediaBytes`!
    expect(currentParts[2].type).toBe('image')

    // Verify variant caching on `fitOutboundImageSameDimensionsBase64` avoids re-running sharp.
    const firstVariant = await fitOutboundImageSameDimensionsBase64(validPngB64, 'image/png', 128 * KiB)
    expect(firstVariant).not.toBeNull()
    let jpegCalls = 0
    const origJpeg = sharp.prototype.jpeg
    sharp.prototype.jpeg = function (...args: Parameters<typeof origJpeg>) {
      jpegCalls++
      return origJpeg.apply(this, args)
    }
    try {
      const cachedVariant = await fitOutboundImageSameDimensionsBase64(validPngB64, 'image/png', 128 * KiB)
      expect(cachedVariant).toEqual(firstVariant)
      expect(jpegCalls).toBe(0)
    } finally {
      sharp.prototype.jpeg = origJpeg
    }
  })
})
