import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import type { UIMessageChunk } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { pipeStreamLoop } from '../pipeStreamLoop'
import { withReasoningTimingMetadata } from '../withReasoningTimingMetadata'

function streamFrom(chunks: UIMessageChunk[]): ReadableStream<UIMessageChunk> {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(chunk))
      controller.close()
    }
  })
}

async function collect(stream: ReadableStream<UIMessageChunk>): Promise<UIMessageChunk[]> {
  const reader = stream.getReader()
  const chunks: UIMessageChunk[] = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return chunks
}

function cherryMeta(chunk: UIMessageChunk): Record<string, unknown> | undefined {
  const metadata =
    'providerMetadata' in chunk ? (chunk.providerMetadata as Record<string, unknown> | undefined) : undefined
  return metadata?.cherry as Record<string, unknown> | undefined
}

describe('withReasoningTimingMetadata', () => {
  beforeEach(() => {
    mockMainLoggerService.debug.mockClear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('adds thinkingMs to reasoning-end chunks', async () => {
    vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(432)

    const chunks = await collect(
      withReasoningTimingMetadata(
        streamFrom([
          { type: 'reasoning-start', id: 'r1' },
          { type: 'reasoning-delta', id: 'r1', delta: 'thinking' },
          { type: 'reasoning-end', id: 'r1' },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'answer' }
        ])
      )
    )

    expect(cherryMeta(chunks[2])?.thinkingMs).toBe(332)
  })

  it('preserves existing provider metadata and cherry fields', async () => {
    vi.spyOn(performance, 'now').mockReturnValueOnce(10).mockReturnValueOnce(35)

    const chunks = await collect(
      withReasoningTimingMetadata(
        streamFrom([
          { type: 'reasoning-start', id: 'r1' },
          {
            type: 'reasoning-end',
            id: 'r1',
            providerMetadata: {
              openai: { itemId: 'provider-item' },
              cherry: { existing: true }
            }
          }
        ])
      )
    )

    const reasoningEnd = chunks[1] as UIMessageChunk & {
      providerMetadata: { openai: Record<string, unknown>; cherry: Record<string, unknown> }
    }
    expect(reasoningEnd.providerMetadata.openai).toEqual({ itemId: 'provider-item' })
    expect(reasoningEnd.providerMetadata.cherry).toEqual({
      existing: true,
      thinkingMs: 25,
      startedAt: expect.any(Number)
    })
  })

  it('merges reasoning-start provider metadata into the reasoning-end chunk', async () => {
    vi.spyOn(performance, 'now').mockReturnValueOnce(10).mockReturnValueOnce(35)

    const chunks = await collect(
      withReasoningTimingMetadata(
        streamFrom([
          {
            type: 'reasoning-start',
            id: 'r1',
            providerMetadata: {
              'claude-code': { parentToolCallId: 'parent-tool' },
              cherry: { transport: 'claude-agent' }
            }
          },
          {
            type: 'reasoning-end',
            id: 'r1',
            providerMetadata: {
              openai: { itemId: 'provider-item' },
              cherry: { existing: true }
            }
          }
        ])
      )
    )

    const reasoningEnd = chunks[1] as UIMessageChunk & {
      providerMetadata: {
        'claude-code': Record<string, unknown>
        openai: Record<string, unknown>
        cherry: Record<string, unknown>
      }
    }
    expect(reasoningEnd.providerMetadata['claude-code']).toEqual({ parentToolCallId: 'parent-tool' })
    expect(reasoningEnd.providerMetadata.openai).toEqual({ itemId: 'provider-item' })
    expect(reasoningEnd.providerMetadata.cherry).toEqual({
      transport: 'claude-agent',
      existing: true,
      thinkingMs: 25,
      startedAt: expect.any(Number)
    })
  })

  it('merges reasoning-delta provider metadata (e.g. anthropic signature) into the reasoning-end chunk', async () => {
    vi.spyOn(performance, 'now').mockReturnValueOnce(10).mockReturnValueOnce(35)

    const chunks = await collect(
      withReasoningTimingMetadata(
        streamFrom([
          { type: 'reasoning-start', id: 'r1' },
          { type: 'reasoning-delta', id: 'r1', delta: 'thinking' },
          {
            type: 'reasoning-delta',
            id: 'r1',
            delta: '',
            providerMetadata: { anthropic: { signature: 'sig-abc' } }
          },
          { type: 'reasoning-end', id: 'r1' }
        ])
      )
    )

    const reasoningEnd = chunks[3] as UIMessageChunk & {
      providerMetadata: { anthropic: Record<string, unknown>; cherry: Record<string, unknown> }
    }
    expect(reasoningEnd.providerMetadata.anthropic).toEqual({ signature: 'sig-abc' })
    expect(reasoningEnd.providerMetadata.cherry).toEqual({ thinkingMs: 25, startedAt: expect.any(Number) })
  })

  it('preserves the anthropic signature in the accumulated final message', async () => {
    vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(450).mockReturnValueOnce(1000)

    const result = await pipeStreamLoop(
      withReasoningTimingMetadata(
        streamFrom([
          { type: 'start' },
          { type: 'reasoning-start', id: 'r1' },
          { type: 'reasoning-delta', id: 'r1', delta: 'steady thought' },
          {
            type: 'reasoning-delta',
            id: 'r1',
            delta: '',
            providerMetadata: { anthropic: { signature: 'sig-abc' } }
          },
          { type: 'reasoning-end', id: 'r1' },
          { type: 'finish' }
        ])
      ),
      new AbortController().signal,
      { onChunk: () => {} }
    )

    const finalReasoningPart = result.finalMessage?.parts.find((part) => part.type === 'reasoning') as
      | { text?: string; providerMetadata?: Record<string, unknown> }
      | undefined

    expect(finalReasoningPart?.text).toBe('steady thought')
    expect(finalReasoningPart?.providerMetadata?.anthropic).toEqual({ signature: 'sig-abc' })
    expect(finalReasoningPart?.providerMetadata?.cherry).toEqual({
      thinkingMs: 350,
      startedAt: expect.any(Number)
    })
  })

  it('tracks multiple reasoning ids independently', async () => {
    vi.spyOn(performance, 'now')
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(200)
      .mockReturnValueOnce(350)
      .mockReturnValueOnce(550)

    const chunks = await collect(
      withReasoningTimingMetadata(
        streamFrom([
          { type: 'reasoning-start', id: 'a' },
          { type: 'reasoning-start', id: 'b' },
          { type: 'reasoning-end', id: 'a' },
          { type: 'reasoning-end', id: 'b' }
        ])
      )
    )

    expect(cherryMeta(chunks[2])?.thinkingMs).toBe(250)
    expect(cherryMeta(chunks[3])?.thinkingMs).toBe(350)
  })

  it('feeds the same thinkingMs into broadcast chunks and the accumulated final message', async () => {
    vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(450).mockReturnValueOnce(1000)

    const broadcastChunks: UIMessageChunk[] = []
    const result = await pipeStreamLoop(
      withReasoningTimingMetadata(
        streamFrom([
          { type: 'start' },
          { type: 'reasoning-start', id: 'r1' },
          { type: 'reasoning-delta', id: 'r1', delta: 'steady thought' },
          { type: 'reasoning-end', id: 'r1' },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'answer' },
          { type: 'text-end', id: 't1' },
          { type: 'finish' }
        ])
      ),
      new AbortController().signal,
      {
        onChunk: (chunk) => broadcastChunks.push(chunk)
      }
    )

    const broadcastReasoningEnd = broadcastChunks.find((chunk) => chunk.type === 'reasoning-end')
    const finalReasoningPart = result.finalMessage?.parts.find((part) => part.type === 'reasoning') as
      | { providerMetadata?: { cherry?: { thinkingMs?: number } } }
      | undefined

    expect(cherryMeta(broadcastReasoningEnd!)?.thinkingMs).toBe(350)
    expect(finalReasoningPart?.providerMetadata?.cherry?.thinkingMs).toBe(350)
    expect(result.finalMessage?.parts.find((part) => part.type === 'text')).toMatchObject({ text: 'answer' })
  })

  it('preserves reasoning-start provider metadata in the accumulated final message', async () => {
    vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(450).mockReturnValueOnce(1000)

    const result = await pipeStreamLoop(
      withReasoningTimingMetadata(
        streamFrom([
          { type: 'start' },
          {
            type: 'reasoning-start',
            id: 'r1',
            providerMetadata: {
              'claude-code': { parentToolCallId: 'parent-tool' },
              cherry: { transport: 'claude-agent' }
            }
          },
          { type: 'reasoning-delta', id: 'r1', delta: 'steady thought' },
          { type: 'reasoning-end', id: 'r1' },
          { type: 'finish' }
        ])
      ),
      new AbortController().signal,
      { onChunk: () => {} }
    )

    const finalReasoningPart = result.finalMessage?.parts.find((part) => part.type === 'reasoning') as
      | { providerMetadata?: Record<string, unknown> }
      | undefined

    expect(finalReasoningPart?.providerMetadata?.['claude-code']).toEqual({ parentToolCallId: 'parent-tool' })
    expect(finalReasoningPart?.providerMetadata?.cherry).toEqual({
      transport: 'claude-agent',
      thinkingMs: 350,
      startedAt: expect.any(Number)
    })
  })

  it('passes through reasoning-end chunks untouched if no matching reasoning-start was seen', async () => {
    const chunks = await collect(
      withReasoningTimingMetadata(streamFrom([{ type: 'reasoning-end', id: 'unmatched-id' }]))
    )

    expect(chunks[0]).toEqual({ type: 'reasoning-end', id: 'unmatched-id' })
    expect(cherryMeta(chunks[0])).toBeUndefined()
  })

  it('measures reasoning from the latest start when a duplicate start arrives', async () => {
    // Three performance.now() calls in order: first start (100),
    // second start (200, overwrites the first), end (300).
    vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(200).mockReturnValueOnce(300)

    const chunks = await collect(
      withReasoningTimingMetadata(
        streamFrom([
          { type: 'reasoning-start', id: 'r1' },
          { type: 'reasoning-start', id: 'r1' },
          { type: 'reasoning-end', id: 'r1' }
        ])
      )
    )

    // The second start overwrote the first, so the end's thinkingMs is the
    // delta from the second start (200 -> 300 = 100), not the first.
    expect(cherryMeta(chunks[2])?.thinkingMs).toBe(100)
  })

  it('injects startedAt in start chunk and preserves it in reasoning-end chunk and final accumulated message', async () => {
    const baseTime = 1780913860106
    vi.spyOn(Date, 'now').mockReturnValue(baseTime)
    vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(450).mockReturnValueOnce(1000)

    const result = await pipeStreamLoop(
      withReasoningTimingMetadata(
        streamFrom([
          { type: 'start' },
          { type: 'reasoning-start', id: 'r1' },
          { type: 'reasoning-delta', id: 'r1', delta: 'steady thought' },
          { type: 'reasoning-end', id: 'r1' },
          { type: 'finish' }
        ])
      ),
      new AbortController().signal,
      { onChunk: () => {} }
    )

    const finalReasoningPart = result.finalMessage?.parts.find((part) => part.type === 'reasoning') as
      | { providerMetadata?: Record<string, unknown> }
      | undefined

    expect(finalReasoningPart?.providerMetadata?.cherry).toEqual({
      startedAt: baseTime,
      thinkingMs: 350
    })
  })

  it('merges same-namespace provider and cherry metadata across start, delta, and end without dropping prior fields', async () => {
    const baseTime = 1780913860200
    vi.spyOn(Date, 'now').mockReturnValue(baseTime)
    vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(320).mockReturnValueOnce(1000)

    const startOpenaiMeta = {
      itemId: 'rs_1',
      rawReasoningContent: false,
      reasoningEncryptedContent: 'enc-1'
    }
    const startCherryMeta = { transport: 'claude-agent' }
    const deltaOpenaiMeta = { itemId: 'rs_1', rawReasoningContent: false }
    const deltaCherryMeta = { replayRouteId: 'route-1', replayBinding: 'opaque-state' }

    const broadcastChunks: UIMessageChunk[] = []
    const result = await pipeStreamLoop(
      withReasoningTimingMetadata(
        streamFrom([
          { type: 'start' },
          {
            type: 'reasoning-start',
            id: 'rs_1:0',
            providerMetadata: {
              openai: startOpenaiMeta,
              cherry: startCherryMeta
            }
          },
          {
            type: 'reasoning-delta',
            id: 'rs_1:0',
            delta: 'summary step',
            providerMetadata: {
              openai: deltaOpenaiMeta,
              cherry: deltaCherryMeta
            }
          },
          {
            type: 'reasoning-end',
            id: 'rs_1:0',
            providerMetadata: {
              openai: { itemId: 'rs_1', rawReasoningContent: false }
            }
          },
          { type: 'finish' }
        ])
      ),
      new AbortController().signal,
      { onChunk: (chunk) => broadcastChunks.push(chunk) }
    )

    const broadcastEnd = broadcastChunks.find((chunk) => chunk.type === 'reasoning-end') as
      | (UIMessageChunk & { providerMetadata?: Record<string, unknown> })
      | undefined
    const finalReasoningPart = result.finalMessage?.parts.find((part) => part.type === 'reasoning') as
      | { providerMetadata?: Record<string, unknown> }
      | undefined

    const expectedOpenai = {
      itemId: 'rs_1',
      rawReasoningContent: false,
      reasoningEncryptedContent: 'enc-1'
    }
    const expectedCherry = {
      transport: 'claude-agent',
      replayRouteId: 'route-1',
      replayBinding: 'opaque-state',
      startedAt: baseTime,
      thinkingMs: 220
    }

    expect(broadcastEnd?.providerMetadata?.openai).toEqual(expectedOpenai)
    expect(broadcastEnd?.providerMetadata?.cherry).toEqual(expectedCherry)
    expect(finalReasoningPart?.providerMetadata?.openai).toEqual(expectedOpenai)
    expect(finalReasoningPart?.providerMetadata?.cherry).toEqual(expectedCherry)

    // Input chunk metadata objects must not be mutated during accumulation
    expect(startOpenaiMeta).toEqual({
      itemId: 'rs_1',
      rawReasoningContent: false,
      reasoningEncryptedContent: 'enc-1'
    })
    expect(startCherryMeta).toEqual({ transport: 'claude-agent' })
    expect(deltaOpenaiMeta).toEqual({ itemId: 'rs_1', rawReasoningContent: false })
    expect(deltaCherryMeta).toEqual({ replayRouteId: 'route-1', replayBinding: 'opaque-state' })
  })

  it('merges same-namespace fields across delta and end while letting defined later values override and ignoring undefined keys', async () => {
    vi.spyOn(performance, 'now').mockReturnValueOnce(10).mockReturnValueOnce(60)

    const chunks = await collect(
      withReasoningTimingMetadata(
        streamFrom([
          {
            type: 'reasoning-start',
            id: 'r1',
            providerMetadata: {
              openai: { itemId: 'rs_2', reasoningEncryptedContent: null },
              anthropic: { redactedData: 'r-1' }
            }
          },
          {
            type: 'reasoning-delta',
            id: 'r1',
            delta: '',
            providerMetadata: {
              anthropic: { signature: 'sig-abc' }
            }
          },
          {
            type: 'reasoning-end',
            id: 'r1',
            providerMetadata: {
              openai: { itemId: 'rs_2', reasoningEncryptedContent: 'enc-final' },
              anthropic: { signature: undefined, cacheScope: 'ephemeral' }
            }
          }
        ])
      )
    )

    const reasoningEnd = chunks[2] as UIMessageChunk & {
      providerMetadata: {
        openai: Record<string, unknown>
        anthropic: Record<string, unknown>
        cherry: Record<string, unknown>
      }
    }

    expect(reasoningEnd.providerMetadata.openai).toEqual({
      itemId: 'rs_2',
      reasoningEncryptedContent: 'enc-final'
    })
    expect(reasoningEnd.providerMetadata.anthropic).toEqual({
      redactedData: 'r-1',
      signature: 'sig-abc',
      cacheScope: 'ephemeral'
    })
    expect(reasoningEnd.providerMetadata.cherry).toEqual({
      startedAt: expect.any(Number),
      thinkingMs: 50
    })
  })
})
