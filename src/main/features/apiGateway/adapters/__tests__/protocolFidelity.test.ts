import { convertToModelMessages, type UIMessageChunk } from 'ai'
import { describe, expect, it } from 'vitest'

import { toModelMessages } from '@main/ai/messages/messageRules'

import { OpenAiMessageConverter } from '../converters/OpenAiMessageConverter'
import { type InputParamsMap, MessageConverterFactory } from '../factory/MessageConverterFactory'
import type { IStreamAdapter } from '../interfaces'
import { AiSdkToAnthropicSse } from '../stream/AiSdkToAnthropicSse'
import { AiSdkToOpenAiResponsesSse } from '../stream/AiSdkToOpenAiResponsesSse'
import { AiSdkToOpenAiSse } from '../stream/AiSdkToOpenAiSse'

function events<T>(adapter: IStreamAdapter<T>, chunks: UIMessageChunk[]): T[] {
  return [...chunks.flatMap((chunk) => adapter.transformChunk(chunk)), ...adapter.finalizeEvents()]
}

const call: UIMessageChunk = {
  type: 'tool-input-available',
  toolCallId: 'lookup_1',
  toolName: 'lookup',
  input: { query: 'example' }
}

describe('gateway protocol fidelity', () => {
  it.each(['openai', 'openai-responses', 'anthropic', 'gemini'] as const)(
    'keeps both completed calls when a later %s turn reuses an ID',
    async (format) => {
      const id = 'call_0'
      const name = 'get_stock'
      const model = 'test:model'
      const turns = [
        { sku: 'A', stock: 4 },
        { sku: 'B', stock: 9 }
      ]
      const requests: InputParamsMap = {
        openai: {
          model,
          messages: turns.flatMap(({ sku, stock }) => [
            {
              role: 'assistant',
              tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify({ sku }) } }]
            },
            { role: 'tool', tool_call_id: id, content: String(stock) }
          ])
        },
        'openai-responses': {
          model,
          input: turns.flatMap(({ sku, stock }) => [
            { type: 'function_call', call_id: id, name, arguments: JSON.stringify({ sku }) },
            { type: 'function_call_output', call_id: id, output: String(stock) }
          ])
        },
        anthropic: {
          model,
          max_tokens: 50,
          messages: turns.flatMap(({ sku, stock }) => [
            { role: 'assistant', content: [{ type: 'tool_use', id, name, input: { sku } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: String(stock) }] }
          ])
        },
        gemini: {
          contents: turns.flatMap(({ sku, stock }) => [
            { role: 'model', parts: [{ functionCall: { id, name, args: { sku } } }] },
            { role: 'user', parts: [{ functionResponse: { id, name, response: { stock } } }] }
          ])
        }
      }
      const history = MessageConverterFactory.create(format).toUIMessages(requests[format])
      const parts = (await toModelMessages(history)).flatMap((m) => (Array.isArray(m.content) ? [...m.content] : []))
      const calls = parts.filter((p) => p.type === 'tool-call')
      const results = parts.filter((p) => p.type === 'tool-result')
      expect(calls.map((p) => p.input)).toEqual([{ sku: 'A' }, { sku: 'B' }])
      expect(new Set(calls.map((p) => p.toolCallId)).size).toBe(2)
      expect(results.map((p) => p.toolCallId)).toEqual(calls.map((p) => p.toolCallId))
      expect(results.map((p) => p.output)).toMatchObject(
        format === 'gemini' ? [{ value: '{"stock":4}' }, { value: '{"stock":9}' }] : [{ value: '4' }, { value: '9' }]
      )
    }
  )

  it('preserves native Anthropic stop sequences in SSE and JSON without overriding truncation', () => {
    const metadata = { rawFinishReason: 'stop_sequence', providerMetadata: { anthropic: { stopSequence: 'END' } } }
    for (const [finishReason, stop_reason, stop_sequence] of [
      ['stop', 'stop_sequence', 'END'],
      ['length', 'max_tokens', null]
    ] as const) {
      const adapter = new AiSdkToAnthropicSse({ model: 'anthropic:claude' })
      const output = events(adapter, [
        { type: 'message-metadata', messageMetadata: metadata },
        { type: 'finish', finishReason }
      ])
      expect(output).toContainEqual(
        expect.objectContaining({
          type: 'message_delta',
          delta: expect.objectContaining({ stop_reason, stop_sequence })
        })
      )
      expect(adapter.buildNonStreamingResponse()).toMatchObject({ stop_reason, stop_sequence })
    }
  })

  it('preserves Responses item order, phases and citations across a tool call', () => {
    const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:codex' })
    const annotation = {
      type: 'url_citation',
      url: 'https://example.test',
      title: 'Source',
      start_index: 0,
      end_index: 4
    }
    const output = events(adapter, [
      { type: 'text-start', id: 'preamble', providerMetadata: { openai: { itemId: 'msg_pre', phase: 'commentary' } } },
      { type: 'text-delta', id: 'preamble', delta: 'Checking.' },
      { type: 'text-end', id: 'preamble' },
      { type: 'tool-input-available', toolCallId: 'call', toolName: 'lookup', input: {} },
      { type: 'text-start', id: 'answer', providerMetadata: { openai: { itemId: 'msg_final' } } },
      { type: 'text-delta', id: 'answer', delta: 'Done.' },
      {
        type: 'text-end',
        id: 'answer',
        providerMetadata: { openai: { phase: 'final_answer', annotations: [annotation] } }
      },
      { type: 'finish', finishReason: 'stop' }
    ])
    const items = [
      expect.objectContaining({
        id: 'msg_pre',
        phase: 'commentary',
        content: [expect.objectContaining({ text: 'Checking.' })]
      }),
      expect.objectContaining({ type: 'function_call', call_id: 'call' }),
      expect.objectContaining({
        id: 'msg_final',
        phase: 'final_answer',
        content: [expect.objectContaining({ text: 'Done.', annotations: [annotation] })]
      })
    ]
    expect(output).toContainEqual(
      expect.objectContaining({
        type: 'response.output_text.annotation.added',
        item_id: 'msg_final',
        annotation
      })
    )
    expect(output.at(-1)).toMatchObject({ type: 'response.completed', response: { output: items } })
    expect(adapter.buildNonStreamingResponse().output).toEqual(items)
  })

  it.each(['stop', 'tool-calls', 'other'] as const)('retains complete tools with a final %s', (reason) => {
    const chunks: UIMessageChunk[] = [call, { type: 'finish', finishReason: reason }]
    expect(events(new AiSdkToOpenAiSse({ model: 'test' }), chunks).at(-1)?.choices[0].finish_reason).toBe('tool_calls')
    expect(
      events(new AiSdkToAnthropicSse({ model: 'test' }), chunks).find((event) => event.type === 'message_delta')
    ).toMatchObject({ delta: { stop_reason: 'tool_use' } })
    const response = new AiSdkToOpenAiResponsesSse({ model: 'test' })
    expect(events(response, chunks).at(-1)).toMatchObject({ type: 'response.completed' })
    expect(response.buildNonStreamingResponse().output.some((part) => part.type === 'function_call')).toBe(true)
  })

  it.each(['stop', 'other'] as const)('keeps a tool-free final %s successful', (reason) => {
    const chunks: UIMessageChunk[] = [{ type: 'finish', finishReason: reason }]
    expect(events(new AiSdkToOpenAiSse({ model: 'test' }), chunks).at(-1)?.choices[0].finish_reason).toBe('stop')
    expect(
      events(new AiSdkToAnthropicSse({ model: 'test' }), chunks).find((event) => event.type === 'message_delta')
    ).toMatchObject({ delta: { stop_reason: 'end_turn' } })
    expect(events(new AiSdkToOpenAiResponsesSse({ model: 'test' }), chunks).at(-1)).toMatchObject({
      type: 'response.completed'
    })
  })

  it('rejects an explicit final error even when a tool call completed', () => {
    const chunks: UIMessageChunk[] = [call, { type: 'finish', finishReason: 'error' }]
    expect(() => events(new AiSdkToOpenAiSse({ model: 'test' }), chunks)).toThrow(/non-success/)
    expect(() => events(new AiSdkToAnthropicSse({ model: 'test' }), chunks)).toThrow(/non-success/)
    expect(() => events(new AiSdkToOpenAiResponsesSse({ model: 'test' }), chunks)).toThrow(/non-success/)
  })

  it('retains one authoritative encrypted reasoning snapshot through streaming and request replay', async () => {
    const details = [{ type: 'reasoning.encrypted', id: 'reasoning_1', format: 'anthropic-claude-v1', data: 'opaque' }]
    const metadata = { openrouter: { reasoning_details: details } }
    const adapter = new AiSdkToOpenAiSse({ model: 'openrouter:claude' })
    const output = events(adapter, [
      {
        type: 'reasoning-start',
        id: 'r1',
        providerMetadata: {
          openrouter: {
            reasoning_details: [
              { type: 'reasoning.encrypted', id: 'reasoning_1', format: 'anthropic-claude-v1', data: 'partial' }
            ]
          }
        }
      },
      { type: 'reasoning-end', id: 'r1', providerMetadata: metadata },
      { ...call, providerMetadata: metadata },
      { type: 'finish', finishReason: 'tool-calls' }
    ])
    expect(output.flatMap((event) => event.choices[0].delta.reasoning_details ?? [])).toEqual(details)
    expect(adapter.buildNonStreamingResponse().choices[0].message.reasoning_details).toEqual(details)
    const assistant = {
      role: 'assistant' as const,
      content: null,
      reasoning_details: details,
      tool_calls: [
        { id: 'lookup_1', type: 'function' as const, function: { name: 'lookup', arguments: '{"query":"example"}' } }
      ]
    }
    const messages = new OpenAiMessageConverter().toUIMessages({
      model: 'openrouter:claude',
      messages: [assistant, { role: 'tool', tool_call_id: 'lookup_1', content: 'found' }]
    })
    const modelMessages = await convertToModelMessages(messages)
    expect(modelMessages[0]).toMatchObject({
      role: 'assistant',
      content: expect.arrayContaining([{ type: 'reasoning', text: '', providerOptions: metadata }])
    })
  })

  it('keeps Chat ciphertext in one stream frame and in the assembled assistant message', () => {
    const ciphertext = 'opaque-state'
    const providerMetadata = { openaiCompatible: { reasoningEncryptedContent: ciphertext } }
    const adapter = new AiSdkToOpenAiSse({ model: 'test' })
    const output = events(adapter, [
      { type: 'reasoning-end', id: 'r1', providerMetadata },
      { ...call, providerMetadata },
      { type: 'finish', finishReason: 'tool-calls' }
    ])
    expect(output.map((event) => event.choices[0].delta).filter((delta) => delta.encrypted_content)).toEqual([
      { encrypted_content: ciphertext }
    ])
    expect(adapter.buildNonStreamingResponse().choices[0].message).toMatchObject({
      encrypted_content: ciphertext,
      tool_calls: [expect.objectContaining({ id: 'lookup_1' })]
    })
  })

  it('keeps cache writes distinct from cache reads and cache-inclusive input totals', () => {
    const chunks: UIMessageChunk[] = [
      {
        type: 'message-metadata',
        messageMetadata: {
          stats: {
            inputTokens: 100,
            outputTokens: 10,
            inputTokenDetails: { cacheReadTokens: 20, cacheWriteTokens: 30 }
          }
        }
      },
      { type: 'finish', finishReason: 'stop' }
    ]
    const chat = events(new AiSdkToOpenAiSse({ model: 'openrouter:claude', includeUsage: true }), chunks)
    expect(chat.at(-1)?.usage).toMatchObject({
      prompt_tokens: 100,
      completion_tokens: 10,
      total_tokens: 110,
      prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 30 }
    })
    const responses = events(new AiSdkToOpenAiResponsesSse({ model: 'test' }), chunks)
    expect(responses.at(-1)).toMatchObject({
      type: 'response.completed',
      response: {
        usage: {
          input_tokens: 100,
          output_tokens: 10,
          total_tokens: 110,
          input_tokens_details: { cached_tokens: 20, cache_write_tokens: 30 }
        }
      }
    })
  })

  it('retains reported Anthropic thinking usage without changing the output total', () => {
    const adapter = new AiSdkToAnthropicSse({ model: 'anthropic:claude' })
    const output = events(adapter, [
      {
        type: 'message-metadata',
        messageMetadata: {
          stats: {
            inputTokens: 100,
            outputTokens: 10,
            outputTokenDetails: { reasoningTokens: 7 }
          }
        }
      },
      { type: 'finish', finishReason: 'stop' }
    ])
    expect(output.find((event) => event.type === 'message_delta')).toMatchObject({
      usage: {
        output_tokens: 10,
        output_tokens_details: { thinking_tokens: 7 }
      }
    })
    expect(adapter.buildNonStreamingResponse()).toMatchObject({
      usage: {
        output_tokens: 10,
        output_tokens_details: { thinking_tokens: 7 }
      }
    })
  })

  it('preserves a reported zero cache write and keeps the Responses details complete', () => {
    const chunks: UIMessageChunk[] = [
      {
        type: 'message-metadata',
        messageMetadata: { stats: { inputTokens: 100, inputTokenDetails: { cacheWriteTokens: 0 } } }
      },
      { type: 'finish', finishReason: 'stop' }
    ]
    const chat = events(new AiSdkToOpenAiSse({ model: 'test', includeUsage: true }), chunks).at(-1)
    expect(chat?.usage?.prompt_tokens_details).toEqual({ cache_write_tokens: 0 })
    const response = new AiSdkToOpenAiResponsesSse({ model: 'test' })
    events(response, chunks)
    expect(response.buildNonStreamingResponse().usage?.input_tokens_details).toEqual({
      cached_tokens: 0,
      cache_write_tokens: 0
    })
  })

  it.each([
    { reason: 'length', chat: 'length', anthropic: 'max_tokens', responses: 'max_output_tokens' },
    { reason: 'content-filter', chat: 'content_filter', anthropic: 'refusal', responses: 'content_filter' }
  ] as const)('preserves $reason after a complete tool call', ({ reason, chat, anthropic, responses }) => {
    const chunks: UIMessageChunk[] = [call, { type: 'finish', finishReason: reason }]
    expect(events(new AiSdkToOpenAiSse({ model: 'test' }), chunks).at(-1)?.choices[0].finish_reason).toBe(chat)
    expect(
      events(new AiSdkToAnthropicSse({ model: 'test' }), chunks).find((event) => event.type === 'message_delta')
    ).toMatchObject({ delta: { stop_reason: anthropic } })
    expect(events(new AiSdkToOpenAiResponsesSse({ model: 'test' }), chunks).at(-1)).toMatchObject({
      type: 'response.incomplete',
      response: { status: 'incomplete', incomplete_details: { reason: responses } }
    })
  })
})
