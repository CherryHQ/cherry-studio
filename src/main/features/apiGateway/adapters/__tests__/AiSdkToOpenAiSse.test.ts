import type { FinishReason, UIMessageChunk } from 'ai'
import { describe, expect, it } from 'vitest'

import type { MessageStats } from '@shared/data/types/message'

import { OpenAiSseFormatter } from '../formatters/OpenAiSseFormatter'
import { AiSdkToOpenAiSse, type OpenAiCompatibleChunk } from '../stream/AiSdkToOpenAiSse'

const createTextDelta = (text: string, id = 'text_0'): UIMessageChunk => ({ type: 'text-delta', id, delta: text })
const createReasoningDelta = (text: string, id = 'reason_0'): UIMessageChunk => ({
  type: 'reasoning-delta',
  id,
  delta: text
})

interface GatewayUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  reasoningTokens?: number
}

const createFinish = (finishReason: FinishReason | undefined = 'stop', usage?: GatewayUsage): UIMessageChunk => {
  let stats: MessageStats | undefined
  if (usage !== undefined) {
    stats = {
      totalTokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0
    }
    if (usage.cacheReadTokens !== undefined) stats.inputTokenDetails = { cacheReadTokens: usage.cacheReadTokens }
    if (usage.reasoningTokens !== undefined) stats.outputTokenDetails = { reasoningTokens: usage.reasoningTokens }
  }
  const chunk: Extract<UIMessageChunk, { type: 'finish' }> = {
    type: 'finish',
    finishReason: finishReason || 'stop'
  }
  if (stats) chunk.messageMetadata = { stats }
  return chunk
}

function createMockStream(events: readonly UIMessageChunk[]) {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const event of events) controller.enqueue(event)
      controller.close()
    }
  })
}

async function collectEvents(stream: ReadableStream<OpenAiCompatibleChunk>): Promise<OpenAiCompatibleChunk[]> {
  const events: OpenAiCompatibleChunk[] = []
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      events.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return events
}

describe('AiSdkToOpenAiSse', () => {
  describe('Text Processing', () => {
    it('emits an initial role chunk, content deltas, and a terminal finish chunk', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([createTextDelta('Hello'), createTextDelta(' world'), createFinish('stop')])
      const events = await collectEvents(adapter.transform(stream))

      // First chunk carries the assistant role.
      expect(events[0].choices[0].delta).toMatchObject({ role: 'assistant' })
      expect(events[0]).toMatchObject({ object: 'chat.completion.chunk', model: 'openai:gpt-4' })

      // Content deltas.
      const contentDeltas = events.filter((e) => typeof e.choices[0].delta.content === 'string')
      expect(contentDeltas.map((e) => e.choices[0].delta.content)).toEqual(['Hello', ' world'])

      // Usage is opt-in for streaming.
      const final = events.at(-1)!
      expect(final.choices[0].finish_reason).toBe('stop')
      expect(final).not.toHaveProperty('usage')
    })

    it('does not emit a chunk for empty text deltas', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([createTextDelta(''), createFinish('stop')])
      const events = await collectEvents(adapter.transform(stream))

      expect(events.some((e) => e.choices[0].delta.content !== undefined)).toBe(false)
    })
  })

  describe('Reasoning Processing', () => {
    it('emits reasoning_content deltas (DeepSeek-style)', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:deepseek' })
      const stream = createMockStream([createReasoningDelta('thinking...'), createTextDelta('answer'), createFinish()])
      const events = await collectEvents(adapter.transform(stream))

      const reasoning = events.find((e) => typeof e.choices[0].delta.reasoning_content === 'string')
      expect(reasoning?.choices[0].delta.reasoning_content).toBe('thinking...')
    })
  })

  describe('Tool Call Processing', () => {
    it('emits a tool_calls delta and sets finish_reason to tool_calls', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([
        { type: 'tool-input-available', toolCallId: 'call_1', toolName: 'get_weather', input: { city: 'SF' } },
        createFinish('tool-calls')
      ])
      const events = await collectEvents(adapter.transform(stream))

      const toolChunk = events.find((e) => e.choices[0].delta.tool_calls)
      expect(toolChunk?.choices[0].delta.tool_calls?.[0]).toMatchObject({
        index: 0,
        id: 'call_1',
        type: 'function',
        function: { name: 'get_weather', arguments: JSON.stringify({ city: 'SF' }) }
      })
      expect(events.at(-1)!.choices[0].finish_reason).toBe('tool_calls')
    })

    it('does not emit duplicate tool_calls for the same toolCallId', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4' })
      const toolCall: UIMessageChunk = {
        type: 'tool-input-available',
        toolCallId: 'call_1',
        toolName: 'f',
        input: {}
      }
      const stream = createMockStream([toolCall, toolCall, createFinish('tool-calls')])
      const events = await collectEvents(adapter.transform(stream))

      expect(events.filter((e) => e.choices[0].delta.tool_calls).length).toBe(1)
    })

    it('emits an empty arguments object for an arg-less tool call', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4' })
      // A tool whose schema declares no parameters resolves with `input: undefined`;
      // `JSON.stringify(undefined)` is `undefined`, which JSON serialization drops, so
      // the emitted tool_call would lack the required `arguments` field.
      const stream = createMockStream([
        { type: 'tool-input-available', toolCallId: 'call_1', toolName: 'list_files', input: undefined },
        createFinish('tool-calls')
      ])
      const events = await collectEvents(adapter.transform(stream))

      const toolChunk = events.find((e) => e.choices[0].delta.tool_calls)
      const emitted = toolChunk?.choices[0].delta.tool_calls?.[0]

      // `arguments` must survive SSE serialization, which is what an OpenAI client parses.
      expect(emitted?.function?.arguments).toBe('{}')
      expect(JSON.parse(JSON.stringify(emitted ?? {}))).toMatchObject({ function: { arguments: '{}' } })
    })
  })

  describe('Finish Reasons', () => {
    it('maps AI SDK finish reasons to OpenAI finish_reason', async () => {
      const cases: Array<{ aiSdkReason: FinishReason; expected: string }> = [
        { aiSdkReason: 'stop', expected: 'stop' },
        { aiSdkReason: 'length', expected: 'length' },
        { aiSdkReason: 'tool-calls', expected: 'tool_calls' },
        { aiSdkReason: 'content-filter', expected: 'content_filter' }
      ]
      for (const { aiSdkReason, expected } of cases) {
        const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4' })
        const events = await collectEvents(adapter.transform(createMockStream([createFinish(aiSdkReason)])))
        expect(events.at(-1)!.choices[0].finish_reason).toBe(expected)
      }
    })
  })

  describe('Usage Tracking', () => {
    it('projects cached prompt tokens onto the terminal usage without adding them to totals', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4', includeUsage: true })
      const stream = createMockStream([
        createTextDelta('hi'),
        createFinish('stop', { inputTokens: 12, outputTokens: 7, cacheReadTokens: 9 })
      ])
      const events = await collectEvents(adapter.transform(stream))
      expect(events.at(-2)).toMatchObject({ choices: [{ finish_reason: 'stop' }], usage: null })
      expect(events.at(-1)?.choices).toEqual([])
      expect(events.slice(0, -1).every((chunk) => chunk.usage === null)).toBe(true)
      expect(events.at(-1)!.usage).toEqual({
        prompt_tokens: 12,
        completion_tokens: 7,
        total_tokens: 19,
        prompt_tokens_details: { cached_tokens: 9 }
      })
    })

    it('omits prompt token details when the provider does not report cache usage', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4', includeUsage: true })
      const events = await collectEvents(
        adapter.transform(createMockStream([createFinish('stop', { inputTokens: 12, outputTokens: 7 })]))
      )

      expect(events.at(-1)!.usage).toEqual({ prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 })
    })

    it('projects reasoning tokens onto the terminal usage alongside the reasoning-inclusive total', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4', includeUsage: true })
      const stream = createMockStream([
        createTextDelta('hi'),
        createFinish('stop', { inputTokens: 10, outputTokens: 20, reasoningTokens: 5 })
      ])
      const events = await collectEvents(adapter.transform(stream))

      expect(events.at(-1)!.usage).toEqual({
        prompt_tokens: 10,
        completion_tokens: 20,
        total_tokens: 30,
        completion_tokens_details: { reasoning_tokens: 5 }
      })
    })

    it('omits completion token details when the provider does not report reasoning tokens', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4', includeUsage: true })
      const events = await collectEvents(
        adapter.transform(createMockStream([createFinish('stop', { inputTokens: 10, outputTokens: 20 })]))
      )

      expect(events.at(-1)!.usage).toEqual({ prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 })
    })
  })

  describe('Non-Streaming Response', () => {
    it('assembles content, reasoning_content, and tool_calls into a single completion', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([
        createReasoningDelta('because'),
        createTextDelta('Hello world'),
        { type: 'tool-input-available', toolCallId: 'call_1', toolName: 'test', input: { arg: 'value' } },
        createFinish('tool-calls', { inputTokens: 10, outputTokens: 20 })
      ])
      const reader = adapter.transform(stream).getReader()
      while (!(await reader.read()).done) {
        /* drain to populate state */
      }
      reader.releaseLock()

      const response = adapter.buildNonStreamingResponse()
      expect(response).toMatchObject({
        object: 'chat.completion',
        model: 'openai:gpt-4',
        choices: [{ index: 0, finish_reason: 'tool_calls' }]
      })
      expect(response.choices[0].message.content).toBe('Hello world')
      expect(response.choices[0].message.reasoning_content).toBe('because')
      expect(response.choices[0].message.tool_calls?.[0]).toMatchObject({
        id: 'call_1',
        type: 'function',
        function: { name: 'test', arguments: JSON.stringify({ arg: 'value' }) }
      })
      expect(response.usage).toMatchObject({ prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 })
    })

    it('preserves an explicit zero cached-token count', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([
        createTextDelta('Hello world'),
        createFinish('stop', { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0 })
      ])
      const reader = adapter.transform(stream).getReader()
      while (!(await reader.read()).done) {
        /* drain to populate state */
      }
      reader.releaseLock()

      expect(adapter.buildNonStreamingResponse().usage).toEqual({
        prompt_tokens: 10,
        completion_tokens: 20,
        total_tokens: 30,
        prompt_tokens_details: { cached_tokens: 0 }
      })
    })

    it('preserves an explicit zero reasoning-token count in the non-streaming response', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([
        createTextDelta('Hello world'),
        createFinish('stop', { inputTokens: 10, outputTokens: 20, reasoningTokens: 0 })
      ])
      const reader = adapter.transform(stream).getReader()
      while (!(await reader.read()).done) {
        /* drain to populate state */
      }
      reader.releaseLock()

      expect(adapter.buildNonStreamingResponse().usage).toEqual({
        prompt_tokens: 10,
        completion_tokens: 20,
        total_tokens: 30,
        completion_tokens_details: { reasoning_tokens: 0 }
      })
    })
  })

  describe('Error Handling', () => {
    it('throws on error chunks (pull path)', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([{ type: 'error', errorText: 'boom' }])
      await expect(collectEvents(adapter.transform(stream))).rejects.toThrow('boom')
    })
  })

  describe('Edge Cases', () => {
    it('handles an empty stream (still emits role + finish)', async () => {
      const adapter = new AiSdkToOpenAiSse({ model: 'openai:gpt-4' })
      const empty = new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.close()
        }
      })
      const events = await collectEvents(adapter.transform(empty))
      expect(events[0].choices[0].delta).toMatchObject({ role: 'assistant' })
      expect(events.at(-1)!.choices[0].finish_reason).toBe('stop')
    })
  })

  describe('OpenAiSseFormatter', () => {
    it('formats events as `data: <json>` frames', () => {
      const formatter = new OpenAiSseFormatter()
      const frame = formatter.formatEvent({
        id: 'chatcmpl-1',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'm',
        choices: [{ index: 0, delta: { content: 'x' }, finish_reason: null }]
      })
      expect(frame.startsWith('data: ')).toBe(true)
      expect(frame.endsWith('\n\n')).toBe(true)
      expect(frame).toContain('"content":"x"')
    })

    it('emits `data: [DONE]` as the done marker', () => {
      expect(new OpenAiSseFormatter().formatDone()).toBe('data: [DONE]\n\n')
    })
  })
})

it.each([null, undefined, [], true, 42, 'invalid json'])(
  'rejects non-object tool input without fabricating arguments: %j',
  (input) => {
    const adapter = new AiSdkToOpenAiSse({ model: 'test-model' })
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

it('completes an other finish reason successfully', async () => {
  const adapter = new AiSdkToOpenAiSse({ model: 'test:model' })
  const events = await collectEvents(adapter.transform(createMockStream([{ type: 'finish', finishReason: 'other' }])))
  expect(events.at(-1)?.choices[0].finish_reason).toBe('stop')
  for (const event of events) expect(event).not.toHaveProperty('error')
})

describe('terminal failure reasons', () => {
  it.each(['error'] as const)('rejects %s while reading after a tool call', async (reason) => {
    const adapter = new AiSdkToOpenAiSse({ model: 'test:model' })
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
      const adapter = new AiSdkToOpenAiSse({ model: 'test:model' })
      if (withTool)
        adapter.transformChunk({ type: 'tool-input-available', toolCallId: 'call', toolName: 'read', input: {} })
      expect(() => adapter.transformChunk({ type: 'finish', finishReason: reason })).toThrow(
        expect.objectContaining({ statusCode: 502 })
      )
    }
  })
})
