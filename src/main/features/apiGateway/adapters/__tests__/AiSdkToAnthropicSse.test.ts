import type { RawMessageStreamEvent } from '@anthropic-ai/sdk/resources/messages'
import type { FinishReason, UIMessageChunk } from 'ai'
import { describe, expect, it } from 'vitest'

import { googleReasoningCache, openRouterReasoningCache } from '../../reasoningCache'
import { AnthropicMessageConverter } from '../converters/AnthropicMessageConverter'
import { AnthropicSseFormatter } from '../formatters/AnthropicSseFormatter'
import { AiSdkToAnthropicSse } from '../stream/AiSdkToAnthropicSse'

const createTextDelta = (text: string, id = 'text_0'): UIMessageChunk => ({
  type: 'text-delta',
  id,
  delta: text
})

const createTextStart = (id = 'text_0'): UIMessageChunk => ({
  type: 'text-start',
  id
})

const createTextEnd = (id = 'text_0'): UIMessageChunk => ({
  type: 'text-end',
  id
})

/** Per-step token usage as projected onto `message-metadata`/`finish` chunks. */
interface GatewayUsage {
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  cacheWriteInputTokens?: number
}

const createFinish = (finishReason: FinishReason | undefined = 'stop', usage?: GatewayUsage): UIMessageChunk => {
  const withCacheBreakdown = usage?.cachedInputTokens !== undefined || usage?.cacheWriteInputTokens !== undefined
  const messageMetadata =
    usage !== undefined
      ? {
          stats: {
            totalTokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
            inputTokens: usage.inputTokens ?? 0,
            outputTokens: usage.outputTokens ?? 0,
            // Mirror the runtime projection: top-level `inputTokens` is the
            // cache-inclusive total, the split lives in `inputTokenDetails`.
            ...(withCacheBreakdown
              ? {
                  inputTokenDetails: {
                    ...(usage.cachedInputTokens !== undefined ? { cacheReadTokens: usage.cachedInputTokens } : {}),
                    ...(usage.cacheWriteInputTokens !== undefined
                      ? { cacheWriteTokens: usage.cacheWriteInputTokens }
                      : {})
                  }
                }
              : {})
          }
        }
      : undefined
  return {
    type: 'finish',
    finishReason: finishReason || 'stop',
    ...(messageMetadata ? { messageMetadata } : {})
  }
}

// Helper to create stream
function createMockStream(events: readonly UIMessageChunk[]) {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(event)
      }
      controller.close()
    }
  })
}

// Helper to collect all events from output stream
async function collectEvents(stream: ReadableStream<RawMessageStreamEvent>): Promise<RawMessageStreamEvent[]> {
  const events: RawMessageStreamEvent[] = []
  const reader = stream.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      events.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return events
}

describe('AiSdkToAnthropicSse', () => {
  describe('Text Processing', () => {
    it('should emit message_start and process text-delta events', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      // Create a mock stream with text events
      const stream = createMockStream([createTextDelta('Hello'), createTextDelta(' world'), createFinish('stop')])

      const outputStream = adapter.transform(stream)
      const events = await collectEvents(outputStream)

      // Verify message_start
      expect(events[0]).toMatchObject({
        type: 'message_start',
        message: {
          role: 'assistant',
          model: 'test:model',
          stop_details: null
        }
      })

      // Verify content_block_start for text
      expect(events[1]).toMatchObject({
        type: 'content_block_start',
        content_block: { type: 'text' }
      })

      // Verify text deltas
      expect(events[2]).toMatchObject({
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'Hello' }
      })
      expect(events[3]).toMatchObject({
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: ' world' }
      })

      // Verify content_block_stop
      expect(events[4]).toMatchObject({
        type: 'content_block_stop'
      })

      // Verify message_delta with stop_reason
      expect(events[5]).toMatchObject({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_details: null }
      })

      // Verify message_stop
      expect(events[6]).toMatchObject({
        type: 'message_stop'
      })
    })

    it('should handle text-start and text-end events', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const stream = createMockStream([
        createTextStart(),
        createTextDelta('Test'),
        createTextEnd(),
        createFinish('stop')
      ])

      const outputStream = adapter.transform(stream)
      const events = await collectEvents(outputStream)

      // Should have content_block_start, delta, and content_block_stop
      const blockEvents = events.filter((e) => e.type.startsWith('content_block'))
      expect(blockEvents.length).toBeGreaterThanOrEqual(3)
    })

    it('should auto-start text block if not explicitly started', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const stream = createMockStream([createTextDelta('Auto-started'), createFinish('stop')])

      const outputStream = adapter.transform(stream)
      const events = await collectEvents(outputStream)

      // Should automatically emit content_block_start
      expect(events.some((e) => e.type === 'content_block_start')).toBe(true)
    })
  })

  describe('Tool Call Processing', () => {
    it('should emit tool_use block for tool-call events', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const stream = createMockStream([
        {
          type: 'tool-input-available',
          toolCallId: 'call_123',
          toolName: 'get_weather',
          input: { location: 'SF' }
        },
        createFinish('tool-calls')
      ])

      const outputStream = adapter.transform(stream)
      const events = await collectEvents(outputStream)

      // Find tool_use block events
      const blockStart = events.find((e) => {
        if (e.type === 'content_block_start') {
          return e.content_block.type === 'tool_use'
        }
        return false
      })
      expect(blockStart).toBeDefined()
      if (blockStart && blockStart.type === 'content_block_start') {
        expect(blockStart.content_block).toMatchObject({
          type: 'tool_use',
          id: 'call_123',
          name: 'get_weather'
        })
      }

      // Should emit input_json_delta
      const delta = events.find((e) => {
        if (e.type === 'content_block_delta') {
          return e.delta.type === 'input_json_delta'
        }
        return false
      })
      expect(delta).toBeDefined()

      // Should have stop_reason as tool_use
      const messageDelta = events.find((e) => e.type === 'message_delta')
      if (messageDelta && messageDelta.type === 'message_delta') {
        expect(messageDelta.delta.stop_reason).toBe('tool_use')
      }
    })

    it('should restore client tool names before emitting tool_use blocks', async () => {
      const adapter = new AiSdkToAnthropicSse({
        model: 'test:model',
        toClientToolName: (toolName) =>
          toolName === 'mcp__calendar__events_list_123456789abc' ? 'mcp__calendar__events.list' : toolName
      })
      const stream = createMockStream([
        {
          type: 'tool-input-available',
          toolCallId: 'call_123',
          toolName: 'mcp__calendar__events_list_123456789abc',
          input: {}
        },
        createFinish('tool-calls')
      ])

      const events = await collectEvents(adapter.transform(stream))
      const blockStart = events.find(
        (event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use'
      )

      expect(blockStart).toMatchObject({
        type: 'content_block_start',
        content_block: { type: 'tool_use', name: 'mcp__calendar__events.list' }
      })
    })

    it('should not create duplicate tool blocks', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const toolCallEvent: UIMessageChunk = {
        type: 'tool-input-available',
        toolCallId: 'call_123',
        toolName: 'test_tool',
        input: {}
      }
      const stream = createMockStream([toolCallEvent, toolCallEvent, createFinish()])

      const outputStream = adapter.transform(stream)
      const events = await collectEvents(outputStream)

      // Should only have one tool_use block
      const toolBlocks = events.filter((e) => {
        if (e.type === 'content_block_start') {
          return e.content_block.type === 'tool_use'
        }
        return false
      })
      expect(toolBlocks.length).toBe(1)
    })

    it('closes open tool_use blocks before message_delta when a stream truncates mid-arguments', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })
      const stream = createMockStream([
        {
          type: 'tool-input-available',
          toolCallId: 'call_done',
          toolName: 'read_file',
          input: { path: 'a.ts' }
        },
        {
          type: 'tool-input-start',
          toolCallId: 'call_cut',
          toolName: 'write_file'
        },
        {
          type: 'tool-input-delta',
          toolCallId: 'call_cut',
          inputTextDelta: '{"path":"a.ts","content":"cut'
        },
        createFinish('length')
      ])

      const events = await collectEvents(adapter.transform(stream))
      const cutStart = events.find(
        (e) =>
          e.type === 'content_block_start' && e.content_block.type === 'tool_use' && e.content_block.id === 'call_cut'
      )
      expect(cutStart).toBeDefined()
      const cutIndex = cutStart && cutStart.type === 'content_block_start' ? cutStart.index : -1

      const stopsForDone = events.filter((e) => e.type === 'content_block_stop' && e.index === 0)
      const stopsForCut = events.filter((e) => e.type === 'content_block_stop' && e.index === cutIndex)
      expect(stopsForDone).toHaveLength(1)
      expect(stopsForCut).toHaveLength(1)

      const cutStopPos = events.findIndex((e) => e.type === 'content_block_stop' && e.index === cutIndex)
      const messageDeltaPos = events.findIndex((e) => e.type === 'message_delta')
      const messageStopPos = events.findIndex((e) => e.type === 'message_stop')
      expect(cutStopPos).toBeGreaterThan(-1)
      expect(cutStopPos).toBeLessThan(messageDeltaPos)
      expect(messageDeltaPos).toBeLessThan(messageStopPos)
      expect(events[messageDeltaPos]).toMatchObject({
        type: 'message_delta',
        delta: { stop_reason: 'max_tokens' }
      })

      // Non-streaming builder must keep completed tools and safely skip truncated JSON
      const nonStreaming = adapter.buildNonStreamingResponse()
      expect(nonStreaming.stop_reason).toBe('max_tokens')
      expect(nonStreaming.content).toEqual([
        expect.objectContaining({ type: 'tool_use', id: 'call_done', name: 'read_file', input: { path: 'a.ts' } })
      ])
    })

    it('replays the reasoning available at each call while sharing finalized provider details', () => {
      const model = 'openrouter:test'
      const adapter = new AiSdkToAnthropicSse({ model })
      const encrypted = { type: 'reasoning.encrypted', data: 'opaque', extension: { version: 2 } }
      const tail = { type: 'reasoning.text', text: 'first', signature: 'sig' }
      const details = [encrypted, tail]
      function publish(toolCallId: string) {
        adapter.transformChunk({
          type: 'tool-input-available',
          toolName: 'Bash',
          toolCallId,
          input: {},
          providerMetadata: { openrouter: { reasoning_details: details } }
        })
      }
      publish('reason_1')
      tail.text += ' second'
      details.push({ ...encrypted, data: 'next' })
      publish('reason_2')

      const [message] = new AnthropicMessageConverter({ openRouterReasoningCache }).toUIMessages({
        model,
        max_tokens: 1024,
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'reason_1', name: 'Bash', input: {} },
              { type: 'tool_use', id: 'reason_2', name: 'Bash', input: {} }
            ]
          }
        ]
      })
      const replay = message.parts.map(
        (part) => part.type === 'dynamic-tool' && part.callProviderMetadata?.openrouter?.reasoning_details
      )
      expect(replay).toEqual([[encrypted, { ...tail, text: 'first' }], details])
      for (const captured of replay) {
        expect(Array.isArray(captured) && captured[0]).toBe(encrypted)
      }
    })

    // Anthropic's wire format has nowhere to carry Gemini's thought signature, and
    // Gemini 3 rejects a replayed functionCall without it — writer and reader must
    // agree on the cache key. Two calls of the same tool pin that the key is the call
    // id: keying by tool name hands both replays the second call's signature.
    it('round-trips each parallel call signature onto the tool call replayed next turn', async () => {
      const model = 'gemini:models/gemini-flash-latest'
      const adapter = new AiSdkToAnthropicSse({ model })

      await collectEvents(
        adapter.transform(
          createMockStream([
            {
              type: 'tool-input-available',
              toolCallId: 'call_sig_1',
              toolName: 'Bash',
              input: { command: 'ls' },
              providerMetadata: { google: { thoughtSignature: 'sig-abc' } }
            },
            {
              type: 'tool-input-available',
              toolCallId: 'call_sig_2',
              toolName: 'Bash',
              input: { command: 'pwd' },
              providerMetadata: { google: { thoughtSignature: 'sig-def' } }
            },
            createFinish('tool-calls')
          ])
        )
      )

      const messages = new AnthropicMessageConverter({ googleReasoningCache }).toUIMessages({
        model,
        max_tokens: 1024,
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'call_sig_1', name: 'Bash', input: { command: 'ls' } },
              { type: 'tool_use', id: 'call_sig_2', name: 'Bash', input: { command: 'pwd' } }
            ]
          }
        ]
      })

      const signatures = messages[0].parts.map(
        (part) => (part as { callProviderMetadata?: { google?: { thoughtSignature?: string } } }).callProviderMetadata
      )
      expect(signatures).toEqual([
        { google: { thoughtSignature: 'sig-abc' } },
        { google: { thoughtSignature: 'sig-def' } }
      ])
    })
  })

  describe('Reasoning/Thinking Processing', () => {
    it('preserves redacted ciphertext in streamed and non-streaming blocks for native replay', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })
      const redacted = { type: 'redacted_thinking' as const, data: 'opaque-native-ciphertext' }
      const events = await collectEvents(
        adapter.transform(
          createMockStream([
            {
              type: 'reasoning-start',
              id: 'redacted',
              providerMetadata: { anthropic: { redactedData: redacted.data } }
            },
            { type: 'reasoning-end', id: 'redacted' },
            createTextDelta('answer'),
            createFinish()
          ])
        )
      )

      expect(events.filter((event) => event.type.startsWith('content_block')).slice(0, 2)).toEqual([
        { type: 'content_block_start', index: 0, content_block: redacted },
        { type: 'content_block_stop', index: 0 }
      ])
      const response = adapter.buildNonStreamingResponse()
      expect(response.content[0]).toEqual(redacted)
      const replay = new AnthropicMessageConverter().toUIMessages({
        model: 'test:model',
        max_tokens: 1024,
        messages: [{ role: 'assistant', content: response.content }]
      })
      expect(replay[0].parts[0]).toEqual({
        type: 'reasoning',
        text: '',
        providerMetadata: { anthropic: { redactedData: redacted.data } }
      })
    })

    it('should emit thinking block for reasoning events', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const stream = createMockStream([
        { type: 'reasoning-start', id: 'reason_1' },
        { type: 'reasoning-delta', id: 'reason_1', delta: 'Thinking...' },
        { type: 'reasoning-end', id: 'reason_1' },
        createFinish()
      ])

      const outputStream = adapter.transform(stream)
      const events = await collectEvents(outputStream)

      // Find thinking block events
      const blockStart = events.find((e) => {
        if (e.type === 'content_block_start') {
          return e.content_block.type === 'thinking'
        }
        return false
      })
      expect(blockStart).toBeDefined()

      // Should emit thinking_delta
      const delta = events.find((e) => {
        if (e.type === 'content_block_delta') {
          return e.delta.type === 'thinking_delta'
        }
        return false
      })
      expect(delta).toBeDefined()
      if (delta && delta.type === 'content_block_delta' && delta.delta.type === 'thinking_delta') {
        expect(delta.delta.thinking).toBe('Thinking...')
      }
    })

    it('should handle multiple thinking blocks', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const stream = createMockStream([
        { type: 'reasoning-start', id: 'reason_1' },
        { type: 'reasoning-delta', id: 'reason_1', delta: 'First thought' },
        { type: 'reasoning-start', id: 'reason_2' },
        { type: 'reasoning-delta', id: 'reason_2', delta: 'Second thought' },
        { type: 'reasoning-end', id: 'reason_1' },
        { type: 'reasoning-end', id: 'reason_2' },
        createFinish()
      ])

      const outputStream = adapter.transform(stream)
      const events = await collectEvents(outputStream)

      // Should have two thinking blocks
      const thinkingBlocks = events.filter((e) => {
        if (e.type === 'content_block_start') {
          return e.content_block.type === 'thinking'
        }
        return false
      })
      expect(thinkingBlocks.length).toBe(2)
    })

    it('forwards the upstream signature as a signature_delta before the block closes', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const stream = createMockStream([
        { type: 'reasoning-start', id: 'reason_1' },
        { type: 'reasoning-delta', id: 'reason_1', delta: 'Thinking...' },
        // @ai-sdk/anthropic delivers the signature on an empty-delta chunk's metadata.
        { type: 'reasoning-delta', id: 'reason_1', delta: '', providerMetadata: { anthropic: { signature: 'sig_1' } } },
        { type: 'reasoning-end', id: 'reason_1' },
        createFinish()
      ])

      const events = await collectEvents(adapter.transform(stream))

      const signatureIndex = events.findIndex(
        (e) => e.type === 'content_block_delta' && e.delta.type === 'signature_delta' && e.delta.signature === 'sig_1'
      )
      const stopIndex = events.findIndex((e) => e.type === 'content_block_stop')
      expect(signatureIndex).toBeGreaterThan(-1)
      expect(signatureIndex).toBeLessThan(stopIndex)
    })

    it('captures a signature carried only on reasoning-end and uses it in the non-streaming response', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const stream = createMockStream([
        { type: 'reasoning-start', id: 'reason_1' },
        { type: 'reasoning-delta', id: 'reason_1', delta: 'hmm' },
        { type: 'reasoning-end', id: 'reason_1', providerMetadata: { anthropic: { signature: 'sig_end' } } },
        createFinish()
      ])

      const events = await collectEvents(adapter.transform(stream))
      expect(events.some((e) => e.type === 'content_block_delta' && e.delta.type === 'signature_delta')).toBe(true)

      const response = adapter.buildNonStreamingResponse()
      expect(response.content).toEqual([{ type: 'thinking', thinking: 'hmm', signature: 'sig_end' }])
    })

    it('does not emit signature_delta when the upstream provides no signature', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const stream = createMockStream([
        { type: 'reasoning-start', id: 'reason_1' },
        { type: 'reasoning-delta', id: 'reason_1', delta: 'hmm' },
        { type: 'reasoning-end', id: 'reason_1' },
        createFinish()
      ])

      const events = await collectEvents(adapter.transform(stream))
      expect(events.some((e) => e.type === 'content_block_delta' && e.delta.type === 'signature_delta')).toBe(false)
    })
  })

  describe('Finish Reasons', () => {
    it('should map finish reasons correctly', async () => {
      const testCases: Array<{
        aiSdkReason: FinishReason
        expectedReason: string
      }> = [
        { aiSdkReason: 'stop', expectedReason: 'end_turn' },
        { aiSdkReason: 'length', expectedReason: 'max_tokens' },
        { aiSdkReason: 'tool-calls', expectedReason: 'tool_use' },
        { aiSdkReason: 'content-filter', expectedReason: 'refusal' }
      ]

      for (const { aiSdkReason, expectedReason } of testCases) {
        const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

        const stream = createMockStream([createFinish(aiSdkReason)])

        const outputStream = adapter.transform(stream)
        const events = await collectEvents(outputStream)

        const messageDelta = events.find((e) => e.type === 'message_delta')
        expect(messageDelta?.type).toBe('message_delta')
        if (messageDelta?.type === 'message_delta') expect(messageDelta.delta.stop_reason).toBe(expectedReason)
      }
    })
  })

  describe('Usage Tracking', () => {
    it('should track token usage', async () => {
      const adapter = new AiSdkToAnthropicSse({
        model: 'test:model',
        inputTokens: 100
      })

      const stream = createMockStream([
        createTextDelta('Hello'),
        createFinish('stop', {
          inputTokens: 100,
          outputTokens: 50
        })
      ])

      const outputStream = adapter.transform(stream)
      const events = await collectEvents(outputStream)

      const messageDelta = events.find((e) => e.type === 'message_delta')
      if (messageDelta && messageDelta.type === 'message_delta') {
        // No cache breakdown is projected here, so the cache-inclusive total
        // stays on `input_tokens` and the cache buckets keep their defaults.
        expect(messageDelta.usage).toMatchObject({
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: null
        })
      }
    })

    it('should split the projected input total into uncached input and cache buckets', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      // The projection's `inputTokens` is the cache-inclusive total (12 + 200 + 100),
      // with the split carried on `inputTokenDetails`.
      const stream = createMockStream([
        createTextDelta('Hello'),
        createFinish('stop', {
          inputTokens: 312,
          outputTokens: 50,
          cachedInputTokens: 200,
          cacheWriteInputTokens: 100
        })
      ])

      const outputStream = adapter.transform(stream)
      const events = await collectEvents(outputStream)

      const messageDelta = events.find((e) => e.type === 'message_delta')
      expect(messageDelta && messageDelta.type === 'message_delta').toBe(true)
      if (messageDelta && messageDelta.type === 'message_delta') {
        expect(messageDelta.usage).toMatchObject({
          input_tokens: 12,
          output_tokens: 50,
          cache_read_input_tokens: 200,
          cache_creation_input_tokens: 100
        })
      }
    })

    it('should surface the cache split in the non-streaming usage', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const stream = createMockStream([
        createTextDelta('Hello'),
        createFinish('stop', {
          inputTokens: 312,
          outputTokens: 50,
          cachedInputTokens: 200
        })
      ])

      const outputStream = adapter.transform(stream)
      const reader = outputStream.getReader()
      while (true) {
        const { done } = await reader.read()
        if (done) break
      }
      reader.releaseLock()

      const response = adapter.buildNonStreamingResponse()

      expect(response.usage).toMatchObject({
        input_tokens: 112,
        output_tokens: 50,
        cache_read_input_tokens: 200,
        cache_creation_input_tokens: 0
      })
    })
  })

  describe('Non-Streaming Response', () => {
    it('should build complete message for non-streaming', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const stream = createMockStream([
        createTextDelta('Hello world'),
        {
          type: 'tool-input-available',
          toolCallId: 'call_1',
          toolName: 'test',
          input: { arg: 'value' }
        },
        createFinish('tool-calls', { inputTokens: 10, outputTokens: 20 })
      ])

      // Consume the stream to populate adapter state
      const outputStream = adapter.transform(stream)
      const reader = outputStream.getReader()
      while (true) {
        const { done } = await reader.read()
        if (done) break
      }
      reader.releaseLock()

      const response = adapter.buildNonStreamingResponse()

      expect(response).toMatchObject({
        type: 'message',
        role: 'assistant',
        model: 'test:model',
        stop_details: null,
        stop_reason: 'tool_use'
      })

      expect(response.content).toHaveLength(2)
      expect(response.content[0]).toMatchObject({
        type: 'text',
        text: 'Hello world'
      })
      expect(response.content[1]).toMatchObject({
        type: 'tool_use',
        id: 'call_1',
        name: 'test',
        input: { arg: 'value' }
      })

      expect(response.usage).toMatchObject({
        input_tokens: 10,
        output_tokens: 20
      })
    })
  })

  describe('Error Handling', () => {
    it('should throw on error events', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const stream = createMockStream([{ type: 'error', errorText: 'Test error' }])

      const outputStream = adapter.transform(stream)

      await expect(collectEvents(outputStream)).rejects.toThrow('Test error')
    })
  })

  describe('Edge Cases', () => {
    it('should handle empty stream', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const stream = new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.close()
        }
      })

      const outputStream = adapter.transform(stream)
      const events = await collectEvents(outputStream)

      // Should still emit message_start, message_delta, and message_stop
      expect(events.some((e) => e.type === 'message_start')).toBe(true)
      expect(events.some((e) => e.type === 'message_delta')).toBe(true)
      expect(events.some((e) => e.type === 'message_stop')).toBe(true)
    })

    it('should handle empty text deltas', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const stream = createMockStream([createTextDelta(''), createTextDelta(''), createFinish()])

      const outputStream = adapter.transform(stream)
      const events = await collectEvents(outputStream)

      // Should not emit deltas for empty text
      const deltas = events.filter((e) => e.type === 'content_block_delta')
      expect(deltas.length).toBe(0)
    })
  })

  describe('AnthropicSseFormatter', () => {
    it('should format SSE events correctly', () => {
      const formatter = new AnthropicSseFormatter()
      const event: RawMessageStreamEvent = {
        type: 'message_start',
        message: {
          id: 'msg_123',
          type: 'message',
          role: 'assistant',
          content: [],
          model: 'test',
          container: null,
          diagnostics: null,
          stop_details: null,
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            output_tokens_details: null,
            cache_creation: null,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            inference_geo: null,
            server_tool_use: null,
            service_tier: null
          }
        }
      }

      const formatted = formatter.formatEvent(event)

      expect(formatted).toContain('event: message_start')
      expect(formatted).toContain('data: ')
      expect(formatted).toContain('"type":"message_start"')
      expect(formatted.endsWith('\n\n')).toBe(true)
    })

    it('should emit no done marker (Anthropic streams end with message_stop)', () => {
      const formatter = new AnthropicSseFormatter()
      const done = formatter.formatDone()

      expect(done).toBe('')
    })
  })

  describe('Message ID', () => {
    it('should use provided message ID', () => {
      const adapter = new AiSdkToAnthropicSse({
        model: 'test:model',
        messageId: 'custom_msg_123'
      })

      expect(adapter.getMessageId()).toBe('custom_msg_123')
    })

    it('should generate message ID if not provided', () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      const messageId = adapter.getMessageId()
      expect(messageId).toMatch(/^msg_/)
    })
  })

  describe('Input Tokens', () => {
    it('should allow setting input tokens', async () => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })

      adapter.setInputTokens(500)

      const stream = createMockStream([createFinish()])

      const outputStream = adapter.transform(stream)
      const events = await collectEvents(outputStream)

      const messageStart = events.find((e) => e.type === 'message_start')
      if (messageStart && messageStart.type === 'message_start') {
        expect(messageStart.message.usage.input_tokens).toBe(500)
      }
    })
  })
})

it.each([undefined, '', '   '])(
  'rejects empty or missing tool-input-error without fabricating arguments: %j',
  (input) => {
    const adapter = new AiSdkToAnthropicSse({ model: 'test-model' })
    expect(() =>
      adapter.transformChunk({
        type: 'tool-input-error',
        toolCallId: 'bad-input',
        toolName: 'read_file',
        input,
        errorText: 'Invalid tool arguments'
      })
    ).toThrow('Invalid tool arguments')
  }
)

describe('raw malformed tool-input-error forwarding', () => {
  it('forwards malformed JSON via input_json_delta during streaming and skips replay when unparseable', async () => {
    const raw = '{"path": "/tmp/az_ax2.png", "intent": "确认"'
    const captureReplay = vi.fn()
    const adapter = new AiSdkToAnthropicSse({ model: 'test-model', captureReplay })
    const events = await collectEvents(
      adapter.transform(
        createMockStream([
          { type: 'tool-input-start', toolCallId: 'call-1', toolName: 'read' },
          { type: 'tool-input-delta', toolCallId: 'call-1', inputTextDelta: '{"path": "/tmp/az_ax2.png",' },
          {
            type: 'tool-input-error',
            toolCallId: 'call-1',
            toolName: 'read',
            input: raw,
            errorText: 'JSON parsing failed'
          },
          { type: 'finish', finishReason: 'tool-calls' }
        ])
      )
    )
    const partials = events.flatMap((event) =>
      event.type === 'content_block_delta' && event.delta.type === 'input_json_delta' ? [event.delta.partial_json] : []
    )
    expect(partials.join('')).toBe(raw)
    expect(events).toContainEqual(expect.objectContaining({ type: 'content_block_stop' }))
    expect(captureReplay).not.toHaveBeenCalled()
    expect(() => adapter.buildNonStreamingResponse()).toThrow('Invalid tool arguments for read: expected an object')
  })

  it.each([null, [], true, 42, '{}', '{"path":"/tmp/az_ax2.png"'])(
    'rejects non-object tool_use input %j when building non-streaming response',
    (input) => {
      const adapter = new AiSdkToAnthropicSse({ model: 'test-model' })
      adapter.transformChunk({
        type: 'tool-input-error',
        toolCallId: 'bad-input',
        toolName: 'read_file',
        input,
        errorText: 'Invalid tool arguments'
      })
      adapter.transformChunk({ type: 'finish', finishReason: 'tool-calls' })
      expect(() => adapter.buildNonStreamingResponse()).toThrow(
        'Invalid tool arguments for read_file: expected an object'
      )
    }
  )
})

it('completes an other finish reason successfully', async () => {
  const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })
  const events = await collectEvents(adapter.transform(createMockStream([{ type: 'finish', finishReason: 'other' }])))
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'message_delta', delta: expect.objectContaining({ stop_reason: 'end_turn' }) })
  )
  expect(events.at(-1)?.type).toBe('message_stop')
  expect(events).not.toContainEqual(expect.objectContaining({ type: 'error' }))
})

it.each([
  { rawFinishReason: 'pause_turn', finishReason: 'other' as const },
  { rawFinishReason: 'compaction', finishReason: 'other' as const },
  { rawFinishReason: 'model_context_window_exceeded', finishReason: 'length' as const },
  { rawFinishReason: 'refusal', finishReason: 'other' as const }
])(
  'preserves native Anthropic rawFinishReason $rawFinishReason in SSE and JSON',
  async ({ rawFinishReason, finishReason }) => {
    const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })
    const events = await collectEvents(
      adapter.transform(
        createMockStream([
          createTextDelta('partial'),
          { type: 'message-metadata', messageMetadata: { rawFinishReason } },
          { type: 'finish', finishReason }
        ])
      )
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'message_delta',
        delta: expect.objectContaining({ stop_reason: rawFinishReason })
      })
    )
    expect(adapter.buildNonStreamingResponse().stop_reason).toBe(rawFinishReason)
  }
)

describe('terminal failure reasons', () => {
  it.each(['error'] as const)('rejects %s while reading after a tool call', async (reason) => {
    const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })
    const stream = new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: 'tool-input-available', toolCallId: 'call', toolName: 'read', input: {} })
        controller.enqueue({ type: 'finish', finishReason: reason })
        controller.close()
      }
    })
    const read = async () => {
      const events: unknown[] = []
      for await (const event of adapter.transform(stream)) events.push(event)
      return events
    }
    await expect(read()).rejects.toMatchObject({ statusCode: 502 })
  })

  it.each(['error'] as const)('rejects %s with 502, including after a tool call', (reason) => {
    for (const withTool of [false, true]) {
      const adapter = new AiSdkToAnthropicSse({ model: 'test:model' })
      if (withTool)
        adapter.transformChunk({ type: 'tool-input-available', toolCallId: 'call', toolName: 'read', input: {} })
      expect(() => adapter.transformChunk({ type: 'finish', finishReason: reason })).toThrow(
        expect.objectContaining({ statusCode: 502 })
      )
    }
  })
})
