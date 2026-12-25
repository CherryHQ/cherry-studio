import { createAnthropic } from '@ai-sdk/anthropic'
import Anthropic from '@anthropic-ai/sdk'
import type { MessageCreateParams, MessageParam } from '@anthropic-ai/sdk/resources/messages'
import { generateText, streamText, type UIMessage } from 'ai'
import { describe, expect, it } from 'vitest'

import { toModelMessages } from '@main/ai/messages/messageRules'

import { AnthropicMessageConverter } from '../adapters/converters/AnthropicMessageConverter'
import { AnthropicSseFormatter } from '../adapters/formatters/AnthropicSseFormatter'
import { AiSdkToAnthropicSse } from '../adapters/stream/AiSdkToAnthropicSse'

function history(content: MessageParam['content']): UIMessage[] {
  return new AnthropicMessageConverter().toUIMessages({
    model: 'claude-sonnet-4-5',
    max_tokens: 1024,
    messages: [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content },
      { role: 'user', content: 'Continue' }
    ]
  })
}

async function replay(messages: UIMessage[], nativeMessages = false) {
  let body: MessageCreateParams | undefined
  const model = createAnthropic({
    apiKey: 'test',
    fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body)) as MessageCreateParams
      const invalid = body.messages.some(
        (message) =>
          Array.isArray(message.content) &&
          message.content.some(
            (block) => block.type === 'thinking' && !block.thinking.trim() && !(nativeMessages && block.signature)
          )
      )
      return new Response(
        JSON.stringify(
          invalid
            ? {
                type: 'error',
                error: {
                  type: 'invalid_request_error',
                  message: 'each thinking block must contain non-whitespace thinking'
                }
              }
            : {
                id: 'msg_next',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4-5',
                content: [{ type: 'text', text: 'Recovered' }],
                stop_reason: 'end_turn',
                usage: { input_tokens: 1, output_tokens: 1 }
              }
        ),
        { status: invalid ? 400 : 200, headers: { 'content-type': 'application/json' } }
      )
    }
  })('claude-sonnet-4-5')
  const result = await generateText({
    model,
    messages: await toModelMessages(messages, undefined, undefined, undefined, {
      preserveEmptyAnthropicThinking: nativeMessages
    }),
    maxRetries: 0
  })
  expect(result.text).toBe('Recovered')
  return body!.messages.flatMap((message) =>
    message.role === 'assistant' && Array.isArray(message.content) ? message.content : []
  )
}

describe('empty Anthropic thinking history replay', () => {
  it('serializes a native omitted-thinking signature without keeping unsigned placeholders', async () => {
    const signed = { type: 'thinking', thinking: '', signature: 'native-signature' } as const
    const text = { type: 'text', text: 'Previous answer' } as const
    expect(await replay(history([signed, { ...signed, signature: '' }, text]), true)).toEqual([signed, text])
  })

  it.each([
    { thinking: '', signature: '' },
    { thinking: ' \n\t', signature: '' },
    { thinking: '', signature: 'signed-empty' },
    { thinking: ' \n\t', signature: 'signed-whitespace' }
  ])('recovers incoming history containing $thinking with signature $signature', async (block) => {
    const messages = history([
      { type: 'thinking', ...block },
      { type: 'text', text: 'Previous answer' }
    ])
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const original = structuredClone(messages)
    expect(await replay(messages)).toEqual([{ type: 'text', text: 'Previous answer' }])
    expect(messages).toEqual(original)
  })

  it('recovers an already saved reasoning-only assistant turn', async () => {
    const messages: UIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'reasoning', text: '', providerMetadata: { anthropic: { signature: '' } } }]
      },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'Continue' }] }
    ]
    expect(await replay(messages)).toEqual([])
    expect(messages[1].parts).toHaveLength(1)
  })

  it.each([
    { delta: '', streaming: false },
    { delta: ' \n\t', streaming: false },
    { delta: '', streaming: true },
    { delta: ' \n\t', streaming: true }
  ])('replays gateway reasoning $delta (streaming=$streaming)', async ({ delta, streaming }) => {
    const adapter = new AiSdkToAnthropicSse({ model: 'claude-sonnet-4-5' })
    const events = adapter.transformChunk({ type: 'reasoning-start', id: 'r1' })
    if (delta) events.push(...adapter.transformChunk({ type: 'reasoning-delta', id: 'r1', delta }))
    events.push(...adapter.transformChunk({ type: 'reasoning-end', id: 'r1' }))
    events.push(...adapter.transformChunk({ type: 'text-delta', id: 't1', delta: 'Previous answer' }))
    events.push(...adapter.finalizeEvents())
    const client = new Anthropic({
      apiKey: 'test',
      fetch: async () =>
        new Response(events.map((event) => new AnthropicSseFormatter().formatEvent(event)).join(''), {
          headers: { 'content-type': 'text/event-stream' }
        })
    })
    const response = streaming
      ? await client.messages.stream({ model: 'claude-sonnet-4-5', max_tokens: 1024, messages: [] }).finalMessage()
      : adapter.buildNonStreamingResponse()
    expect(response.content[0]).toEqual({ type: 'thinking', thinking: delta, signature: '' })
    expect(await replay(history(response.content))).toEqual([{ type: 'text', text: 'Previous answer' }])
  })

  it('preserves signed non-empty thinking, empty signatures and redacted thinking verbatim', async () => {
    const content: MessageParam['content'] = [
      { type: 'thinking', thinking: '  Keep this thought.\n', signature: 'valid-signature' },
      { type: 'thinking', thinking: 'Gateway thought', signature: '' },
      { type: 'redacted_thinking', data: 'opaque-ciphertext' },
      { type: 'text', text: 'Previous answer' }
    ]
    expect(await replay(history(content))).toEqual(content)
  })

  it('replays DeepSeek Anthropic thinking when upstream omits signature in streaming and non-streaming modes', async () => {
    const requests: MessageCreateParams[] = []
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"deepseek-flash","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Done"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":4}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    ].join('')
    const model = createAnthropic({
      apiKey: 'test',
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as MessageCreateParams
        requests.push(body)
        if (body.stream) {
          return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
        }
        return Response.json({
          id: 'msg_2',
          type: 'message',
          role: 'assistant',
          model: 'deepseek-flash',
          content: [
            { type: 'thinking', thinking: 'Non-stream step' },
            { type: 'redacted_thinking', data: 'opaque-data' },
            { type: 'text', text: 'Reply' }
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 5, output_tokens: 4 }
        })
      }
    })('deepseek-flash')

    // 1. Streaming without signature_delta must attach empty signature so turn 2 replays thinking.
    const streamed = streamText({ model, messages: [{ role: 'user', content: 'Hi' }], maxRetries: 0 })
    const streamResponse = await streamed.response
    await generateText({
      model,
      messages: [{ role: 'user', content: 'Hi' }, ...streamResponse.messages, { role: 'user', content: 'Next' }],
      maxRetries: 0
    })
    expect(requests[1].messages[1].content).toEqual([
      { type: 'thinking', thinking: 'Step 1', signature: '' },
      { type: 'text', text: 'Done' }
    ])

    // 2. Non-streaming with omitted signature must also replay thinking and keep redacted_thinking intact.
    const nonStream = await generateText({ model, messages: [{ role: 'user', content: 'Hi' }], maxRetries: 0 })
    await generateText({
      model,
      messages: [{ role: 'user', content: 'Hi' }, ...nonStream.response.messages, { role: 'user', content: 'Next' }],
      maxRetries: 0
    })
    expect(requests[3].messages[1].content).toEqual([
      { type: 'thinking', thinking: 'Non-stream step', signature: '' },
      { type: 'redacted_thinking', data: 'opaque-data' },
      { type: 'text', text: 'Reply' }
    ])
  })
})
