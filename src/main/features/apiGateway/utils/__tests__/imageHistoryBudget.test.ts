import type { MessageParam } from '@anthropic-ai/sdk/resources/messages'
import type { FileUIPart } from 'ai'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import { toModelMessages } from '@main/ai/messages/messageRules'
import type { CherryUIMessage } from '@shared/data/types/message'

import { AnthropicMessageConverter } from '../../adapters/converters/AnthropicMessageConverter'
import {
  AGENT_IMAGE_HISTORY_BUDGET,
  compactInlineImages,
  imageHistoryBudgetFor,
  maxInlineImageBytesFor,
  OMITTED_HISTORY_IMAGE_TEXT,
  pruneHistoryImages,
  upstreamBodyLimit
} from '../imageHistoryBudget'

const MiB = 1024 * 1024

/** Base64 payload whose data URL is `bytes` long, so sizes match the wire exactly. */
function base64Of(bytes: number, seed: string): string {
  const prefix = 'data:image/png;base64,'.length
  return seed.repeat(Math.ceil((bytes - prefix) / seed.length)).slice(0, bytes - prefix)
}

/** An Agent history in which each turn reads one image through a tool, as pi `read` does. */
function agentHistory(imageSizes: number[]): MessageParam[] {
  const messages: MessageParam[] = [{ role: 'user', content: 'Inspect the screenshots' }]
  imageSizes.forEach((size, index) => {
    const id = `call_${index}`
    messages.push(
      { role: 'assistant', content: [{ type: 'tool_use', id, name: 'read', input: { path: `shot-${index}.png` } }] },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: id,
            content: [
              { type: 'text', text: `Read shot-${index}.png` },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: base64Of(size, String.fromCharCode(65 + (index % 26)))
                }
              }
            ]
          }
        ]
      }
    )
  })
  return messages
}

function toUIMessages(messages: MessageParam[]): CherryUIMessage[] {
  return new AnthropicMessageConverter().toUIMessages({ model: 'anthropic:claude', max_tokens: 1024, messages })
}

const inlineImages = (messages: CherryUIMessage[]) =>
  messages.flatMap((message) =>
    message.parts.filter((part): part is FileUIPart => part.type === 'file' && part.url.startsWith('data:image/'))
  )
const imageBytes = (messages: CherryUIMessage[]) => inlineImages(messages).reduce((sum, p) => sum + p.url.length, 0)
const omittedAnchors = (messages: CherryUIMessage[]) =>
  messages.flatMap((message) =>
    message.parts.flatMap((part, index) =>
      part.type === 'text' && part.text === OMITTED_HISTORY_IMAGE_TEXT
        ? [(message.parts[index - 1] as { text: string }).text]
        : []
    )
  )

describe('pruneHistoryImages', () => {
  it('returns the same messages while replayed images fit the budget', () => {
    const messages = toUIMessages(agentHistory([4 * MiB, 4 * MiB, 4 * MiB]))

    const result = pruneHistoryImages(messages)

    expect(result.messages).toBe(messages)
    expect(result.omittedCount).toBe(0)
  })

  it('omits the oldest tool images, keeps the newest tool result, and serializes as a valid prompt', async () => {
    // Seven pi `read` results at its 4.5 MiB cap: about 32 MiB of base64, the Cherry Cloud body limit.
    const messages = toUIMessages(agentHistory(Array.from({ length: 7 }, () => 4.5 * MiB)))
    const newest = inlineImages(messages).at(-1)!

    const result = pruneHistoryImages(messages)

    expect(imageBytes(messages)).toBeGreaterThan(AGENT_IMAGE_HISTORY_BUDGET.high)
    expect(imageBytes(result.messages)).toBeLessThanOrEqual(AGENT_IMAGE_HISTORY_BUDGET.target)
    expect(result.omittedCount).toBe(5)
    expect(omittedAnchors(result.messages)).toEqual(
      [0, 1, 2, 3, 4].map((index) => `[tool-result attachment call_id="call_${index}" image=1]`)
    )
    expect(inlineImages(result.messages).at(-1)).toBe(newest)
    expect(inlineImages(messages)).toHaveLength(7)

    const prompt = await toModelMessages(result.messages)
    const parts = prompt.flatMap(
      (m): Array<{ type: string; toolCallId?: string }> => (Array.isArray(m.content) ? m.content : [])
    )
    const calls = parts.filter((p) => p.type === 'tool-call')
    const results = parts.filter((p) => p.type === 'tool-result')
    expect(calls).toHaveLength(7)
    expect(results.map((p) => p.toolCallId)).toEqual(calls.map((p) => p.toolCallId))
  })

  it('keeps the cut point while new images stay within one step, so the cached prefix holds', () => {
    const history = (count: number) => toUIMessages(agentHistory(Array.from({ length: count }, () => 1 * MiB)))
    const before = pruneHistoryImages(history(21))
    const sameStep = pruneHistoryImages(history(22))
    const nextStep = pruneHistoryImages(history(25))

    expect(before.omittedCount).toBe(12)
    expect(omittedAnchors(sameStep.messages)).toEqual(omittedAnchors(before.messages))
    expect(nextStep.omittedCount).toBe(16)
    expect(omittedAnchors(nextStep.messages).slice(0, 12)).toEqual(omittedAnchors(before.messages))
  })

  it('never omits images the current turn just added, even when they alone exceed the budget', () => {
    const messages = toUIMessages([
      { role: 'user', content: 'Before' },
      { role: 'assistant', content: 'Ok' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Compare these' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64Of(11 * MiB, 'A') } },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64Of(11 * MiB, 'B') } }
        ]
      }
    ])

    const result = pruneHistoryImages(messages)

    expect(result.messages).toBe(messages)
    expect(result.omittedCount).toBe(0)
  })

  it('ignores remote image URLs and non-image files when measuring and omitting', () => {
    const remote: FileUIPart = { type: 'file', mediaType: 'image/png', url: 'https://example.com/big.png' }
    const pdf: FileUIPart = {
      type: 'file',
      mediaType: 'application/pdf',
      url: `data:application/pdf;base64,${'P'.repeat(30 * MiB)}`
    }
    const messages: CherryUIMessage[] = [
      { id: 'u1', role: 'user', parts: [remote, pdf] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Seen' }] },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'Next' }] }
    ]

    expect(pruneHistoryImages(messages).messages).toBe(messages)
  })
})

/** A photo-like PNG (noisy gradient): large as PNG, small as JPEG, like a generated cover or screenshot. */
async function photoLikePngDataUrl(width: number, height: number): Promise<string> {
  const raw = Buffer.alloc(width * height * 3)
  let seed = 12345
  for (let pixel = 0; pixel < width * height; pixel++) {
    const base = [((pixel % width) * 255) / width, (Math.floor(pixel / width) * 255) / height, 128]
    for (let channel = 0; channel < 3; channel++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      raw[pixel * 3 + channel] = Math.max(0, Math.min(255, base[channel] + ((seed >> 16) % 24) - 12))
    }
  }
  const png = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer()
  return `data:image/png;base64,${png.toString('base64')}`
}

/** An Agent history whose tool results carry the given data URLs, newest last. */
function agentHistoryWithImages(dataUrls: string[]): CherryUIMessage[] {
  return toUIMessages(
    agentHistory(dataUrls.map((url) => url.length)).map((message) => {
      if (message.role !== 'user' || typeof message.content === 'string') return message
      return {
        ...message,
        content: message.content.map((block) => {
          if (block.type !== 'tool_result' || !Array.isArray(block.content)) return block
          const index = Number(block.tool_use_id.slice('call_'.length))
          const [, data] = dataUrls[index].split(',')
          return {
            ...block,
            content: block.content.map((item) =>
              item.type === 'image' ? { ...item, source: { ...item.source, data } } : item
            )
          }
        })
      }
    })
  )
}

describe('upstream body limit', () => {
  it('uses 5 MiB for Radeon Cloud, including providers derived from its preset, and 32 MiB otherwise', () => {
    expect(upstreamBodyLimit({ id: 'radeon-cloud', presetProviderId: 'radeon-cloud' })).toBe(5 * MiB)
    expect(upstreamBodyLimit({ id: 'my-radeon', presetProviderId: 'radeon-cloud' })).toBe(5 * MiB)
    expect(upstreamBodyLimit({ id: 'openai', presetProviderId: 'openai' })).toBe(32 * MiB)
    expect(AGENT_IMAGE_HISTORY_BUDGET).toEqual({ high: 20 * MiB, target: 12 * MiB, step: 4 * MiB })
  })
})

describe('compactInlineImages', () => {
  it('re-encodes an oversized current-turn PNG as a smaller JPEG with the same dimensions', async () => {
    const png = await photoLikePngDataUrl(1200, 1200)
    const messages = agentHistoryWithImages([png])
    expect(png.length).toBeGreaterThan(4 * MiB)

    const result = await compactInlineImages(messages, maxInlineImageBytesFor(5 * MiB))

    const [image] = inlineImages(result.messages)
    expect(result.reencodedCount).toBe(1)
    expect(image.mediaType).toBe('image/jpeg')
    expect(image.url.length).toBeLessThan(1 * MiB)
    const meta = await sharp(Buffer.from(image.url.split(',')[1], 'base64')).metadata()
    expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 1200, 1200])
    expect(inlineImages(messages)[0].url).toBe(png)
  })

  it('leaves images under the cap and undecodable images unchanged', async () => {
    const messages = toUIMessages(agentHistory([256 * 1024, 2 * MiB]))

    const result = await compactInlineImages(messages, maxInlineImageBytesFor(5 * MiB))

    expect(result.messages).toBe(messages)
    expect(result.reencodedCount).toBe(0)
  })

  it('keeps a Radeon Cloud session under its 5 MiB body after a large view_image', async () => {
    // Two earlier reads, then a ~5 MiB PNG: the shape that left a session stuck at 7.7 MB.
    const older = [1.6 * MiB, 1.6 * MiB].map((size, index) => `data:image/png;base64,${base64Of(size, 'AB'[index])}`)
    const messages = agentHistoryWithImages([...older, await photoLikePngDataUrl(1200, 1200)])
    const bodyLimit = upstreamBodyLimit({ id: 'radeon-cloud', presetProviderId: 'radeon-cloud' })
    expect(imageBytes(messages)).toBeGreaterThan(bodyLimit)

    const compacted = await compactInlineImages(messages, maxInlineImageBytesFor(bodyLimit))
    const result = pruneHistoryImages(compacted.messages, imageHistoryBudgetFor(bodyLimit))

    expect(omittedAnchors(result.messages)).toEqual(
      [0, 1].map((index) => `[tool-result attachment call_id="call_${index}" image=1]`)
    )
    expect(inlineImages(result.messages).map((part) => part.mediaType)).toEqual(['image/jpeg'])
    expect(imageBytes(result.messages)).toBeLessThanOrEqual(imageHistoryBudgetFor(bodyLimit).target)
  })
})
