import { describe, expect, it, vi } from 'vitest'

import { AiSdkToAnthropicSse } from '../stream/AiSdkToAnthropicSse'
import { AiSdkToGeminiSse } from '../stream/AiSdkToGeminiSse'
import { AiSdkToOpenAiResponsesSse } from '../stream/AiSdkToOpenAiResponsesSse'
import { AiSdkToOpenAiSse } from '../stream/AiSdkToOpenAiSse'

const NON_OBJECT_INPUTS = [
  { input: null, serialized: 'null' },
  { input: [1, 2], serialized: '[1,2]' },
  { input: [], serialized: '[]' },
  { input: false, serialized: 'false' },
  { input: true, serialized: 'true' },
  { input: 42, serialized: '42' },
  { input: 'Beijing', serialized: '"Beijing"' },
  { input: '', serialized: '""' },
  { input: '{}', serialized: '"{}"' }
] as const

describe.each([
  {
    Adapter: AiSdkToAnthropicSse,
    response: { content: [{ type: 'tool_use', id: 'call', name: 'read_file', input: { path: { nested: true } } }] }
  },
  {
    Adapter: AiSdkToOpenAiSse,
    response: {
      choices: [
        {
          message: {
            tool_calls: [{ id: 'call', function: { name: 'read_file', arguments: '{"path":{"nested":true}}' } }]
          }
        }
      ]
    }
  },
  {
    Adapter: AiSdkToOpenAiResponsesSse,
    response: {
      output: [{ type: 'function_call', call_id: 'call', name: 'read_file', arguments: '{"path":{"nested":true}}' }]
    }
  },
  {
    Adapter: AiSdkToGeminiSse,
    response: {
      candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { path: { nested: true } } } }] } }]
    }
  }
])('$Adapter.name client tool input', ({ Adapter, response }) => {
  it('preserves schema-invalid object arguments for the client runtime', () => {
    const adapter = new Adapter({ model: 'fixture' })
    adapter.transformChunk({
      type: 'tool-input-error',
      toolCallId: 'call',
      toolName: 'read_file',
      input: { path: { nested: true } },
      errorText: 'path must be a string'
    })
    adapter.transformChunk({ type: 'finish', finishReason: 'tool-calls' })
    expect(adapter.buildNonStreamingResponse()).toMatchObject(response)
  })
})

describe('non-object tool-input-available handling', () => {
  it.each(NON_OBJECT_INPUTS)(
    'forwards non-object tool-input-available %j on OpenAI Chat and Responses without fabricating {}',
    ({ input, serialized }) => {
      for (const mode of ['single-shot', 'streamed'] as const) {
        const chatAdapter = new AiSdkToOpenAiSse({ model: 'fixture' })
        const responsesAdapter = new AiSdkToOpenAiResponsesSse({ model: 'fixture' })
        const chunks =
          mode === 'streamed'
            ? [
                { type: 'tool-input-start' as const, toolCallId: 'call', toolName: 'weather' },
                { type: 'tool-input-delta' as const, toolCallId: 'call', inputTextDelta: serialized },
                { type: 'tool-input-available' as const, toolCallId: 'call', toolName: 'weather', input },
                { type: 'finish' as const, finishReason: 'tool-calls' as const }
              ]
            : [
                { type: 'tool-input-available' as const, toolCallId: 'call', toolName: 'weather', input },
                { type: 'finish' as const, finishReason: 'tool-calls' as const }
              ]

        const chatEvents = [...chunks.flatMap((c) => chatAdapter.transformChunk(c)), ...chatAdapter.finalizeEvents()]
        const chatArgs = chatEvents.flatMap(
          (e) => e.choices[0]?.delta.tool_calls?.map((tc) => tc.function?.arguments ?? '') ?? []
        )
        expect(chatArgs.join('')).toBe(serialized)
        expect(chatAdapter.buildNonStreamingResponse().choices[0].message.tool_calls).toMatchObject([
          { function: { name: 'weather', arguments: serialized } }
        ])

        const respEvents = [
          ...chunks.flatMap((c) => responsesAdapter.transformChunk(c)),
          ...responsesAdapter.finalizeEvents()
        ]
        expect(respEvents).toContainEqual(
          expect.objectContaining({ type: 'response.function_call_arguments.done', arguments: serialized })
        )
        expect(responsesAdapter.buildNonStreamingResponse().output[0]).toMatchObject({
          type: 'function_call',
          name: 'weather',
          arguments: serialized
        })
      }
    }
  )

  it('accepts whitespace-padded null streamed delta when tool-input-available has null input', () => {
    const adapter = new AiSdkToOpenAiSse({ model: 'fixture' })
    const events = [
      ...adapter.transformChunk({ type: 'tool-input-start', toolCallId: 'call', toolName: 'weather' }),
      ...adapter.transformChunk({ type: 'tool-input-delta', toolCallId: 'call', inputTextDelta: ' null ' }),
      ...adapter.transformChunk({ type: 'tool-input-available', toolCallId: 'call', toolName: 'weather', input: null }),
      ...adapter.transformChunk({ type: 'finish', finishReason: 'tool-calls' }),
      ...adapter.finalizeEvents()
    ]
    const args = events.flatMap((e) => e.choices[0]?.delta.tool_calls?.map((tc) => tc.function?.arguments ?? '') ?? [])
    expect(args.join('')).toBe(' null ')
    expect(adapter.buildNonStreamingResponse().choices[0].message.tool_calls).toMatchObject([
      { function: { name: 'weather', arguments: ' null ' } }
    ])
  })

  it.each(NON_OBJECT_INPUTS)(
    'streams non-object tool-input-available %j on Anthropic and rejects non-streaming response',
    ({ input, serialized }) => {
      const captureReplay = vi.fn()
      const adapter = new AiSdkToAnthropicSse({ model: 'fixture', captureReplay })
      const events = [
        ...adapter.transformChunk({ type: 'tool-input-start', toolCallId: 'call', toolName: 'read_file' }),
        ...adapter.transformChunk({ type: 'tool-input-delta', toolCallId: 'call', inputTextDelta: serialized }),
        ...adapter.transformChunk({ type: 'tool-input-available', toolCallId: 'call', toolName: 'read_file', input }),
        ...adapter.transformChunk({ type: 'finish', finishReason: 'tool-calls' }),
        ...adapter.finalizeEvents()
      ]
      const partials = events.flatMap((event) =>
        event.type === 'content_block_delta' && event.delta.type === 'input_json_delta'
          ? [event.delta.partial_json]
          : []
      )
      expect(partials.join('')).toBe(serialized)
      expect(events).toContainEqual(expect.objectContaining({ type: 'content_block_stop' }))
      expect(captureReplay).not.toHaveBeenCalled()
      expect(() => adapter.buildNonStreamingResponse()).toThrow(
        'Invalid tool arguments for read_file: expected an object'
      )
    }
  )

  it.each(NON_OBJECT_INPUTS.map((entry) => entry.input))(
    'rejects non-object tool-input-available on Gemini: %j',
    (input) => {
      const adapter = new AiSdkToGeminiSse({ model: 'fixture' })
      expect(() =>
        adapter.transformChunk({
          type: 'tool-input-available',
          toolCallId: 'call',
          toolName: 'read_file',
          input
        })
      ).toThrow('Invalid tool arguments for read_file: expected an object')
    }
  )
})
