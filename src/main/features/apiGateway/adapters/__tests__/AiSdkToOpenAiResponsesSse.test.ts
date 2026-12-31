import type { FinishReason, UIMessageChunk } from 'ai'
import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import type OpenAI from '@cherrystudio/openai'

import { OpenAiResponsesSseFormatter } from '../formatters/OpenAiResponsesSseFormatter'
import { AiSdkToOpenAiResponsesSse } from '../stream/AiSdkToOpenAiResponsesSse'

type ResponseStreamEvent = OpenAI.Responses.ResponseStreamEvent

const createTextDelta = (text: string, id = 'text_0'): UIMessageChunk => ({ type: 'text-delta', id, delta: text })

interface GatewayUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  reasoningTokens?: number
}

const createFinish = (finishReason: FinishReason | undefined = 'stop', usage?: GatewayUsage): UIMessageChunk => {
  const messageMetadata =
    usage !== undefined
      ? {
          stats: {
            totalTokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
            inputTokens: usage.inputTokens ?? 0,
            outputTokens: usage.outputTokens ?? 0,
            ...(usage.cacheReadTokens !== undefined
              ? { inputTokenDetails: { cacheReadTokens: usage.cacheReadTokens } }
              : {}),
            ...(usage.reasoningTokens !== undefined
              ? { outputTokenDetails: { reasoningTokens: usage.reasoningTokens } }
              : {})
          }
        }
      : undefined
  return { type: 'finish', finishReason: finishReason || 'stop', ...(messageMetadata ? { messageMetadata } : {}) }
}

function createMockStream(events: readonly UIMessageChunk[]) {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const event of events) controller.enqueue(event)
      controller.close()
    }
  })
}

async function collectEvents(stream: ReadableStream<ResponseStreamEvent>): Promise<ResponseStreamEvent[]> {
  const events: ResponseStreamEvent[] = []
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

const typesOf = (events: ResponseStreamEvent[]) => events.map((e) => e.type)

describe('AiSdkToOpenAiResponsesSse', () => {
  describe('Text Processing', () => {
    it('emits the full lifecycle for a text-only response', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([createTextDelta('Hello'), createTextDelta(' world'), createFinish('stop')])
      const events = await collectEvents(adapter.transform(stream))
      const types = typesOf(events)

      expect(types).toEqual(
        expect.arrayContaining([
          'response.created',
          'response.in_progress',
          'response.output_item.added',
          'response.content_part.added',
          'response.output_text.delta',
          'response.output_text.done',
          'response.content_part.done',
          'response.output_item.done',
          'response.completed'
        ])
      )

      const deltas = events.filter((e) => e.type === 'response.output_text.delta')
      expect(deltas.map((e) => (e as { delta: string }).delta)).toEqual(['Hello', ' world'])

      // sequence_number is monotonically increasing across all events.
      const seqs = events.map((e) => (e as { sequence_number: number }).sequence_number)
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    })
  })

  describe('Tool Call Processing (regression: function_call must not be dropped)', () => {
    it('emits a function_call output item lifecycle and includes it in response.completed', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([
        { type: 'tool-input-available', toolCallId: 'call_1', toolName: 'get_weather', input: { city: 'SF' } },
        createFinish('tool-calls')
      ])
      const events = await collectEvents(adapter.transform(stream))

      // The function_call item's streaming lifecycle is present.
      expect(typesOf(events)).toEqual(
        expect.arrayContaining([
          'response.output_item.added',
          'response.function_call_arguments.delta',
          'response.function_call_arguments.done',
          'response.output_item.done'
        ])
      )

      const argsDelta = events.find((e) => e.type === 'response.function_call_arguments.delta') as
        | { delta: string; item_id: string; output_index: number }
        | undefined
      expect(argsDelta?.delta).toBe(JSON.stringify({ city: 'SF' }))
      // Output indices are allocated in emission order; this turn produced no text, so the
      // message item is only opened at finalize and lands after the call.
      expect(argsDelta?.output_index).toBe(0)

      const argsDone = events.find((e) => e.type === 'response.function_call_arguments.done') as
        | { arguments: string; name: string }
        | undefined
      expect(argsDone?.arguments).toBe(JSON.stringify({ city: 'SF' }))
      expect(argsDone?.name).toBe('get_weather')

      // response.completed must carry the function_call item — the bug was it emitting
      // status:'completed' with finish_reason 'tool_calls' but zero function_call items.
      const completed = events.find((e) => e.type === 'response.completed') as
        | { response: { output: Array<{ type: string; call_id?: string; name?: string; arguments?: string }> } }
        | undefined
      const functionCall = completed?.response.output.find((o) => o.type === 'function_call')
      expect(functionCall).toMatchObject({
        type: 'function_call',
        call_id: 'call_1',
        name: 'get_weather',
        arguments: JSON.stringify({ city: 'SF' })
      })
    })

    it('does not emit duplicate function_call items for the same toolCallId', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
      const toolCall: UIMessageChunk = {
        type: 'tool-input-available',
        toolCallId: 'call_1',
        toolName: 'f',
        input: {}
      }
      const events = await collectEvents(
        adapter.transform(createMockStream([toolCall, toolCall, createFinish('tool-calls')]))
      )
      expect(events.filter((e) => e.type === 'response.function_call_arguments.done').length).toBe(1)
    })
  })

  describe('Reasoning Processing', () => {
    const createReasoningDelta = (text: string): UIMessageChunk => ({ type: 'reasoning-delta', id: 'r_0', delta: text })

    // Catches duplicating one native reasoning item when the SDK streams multiple summary parts.
    it.each(['openai', 'azure', 'xai'])('keeps %s ciphertext across summary parts', async (namespace) => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-5' })
      const providerMetadata = { [namespace]: { itemId: 'rs_native' } }
      const events = await collectEvents(
        adapter.transform(
          createMockStream([
            { type: 'reasoning-start', id: 'rs_native:0', providerMetadata },
            { type: 'reasoning-delta', id: 'rs_native:0', delta: 'first ' },
            { type: 'reasoning-end', id: 'rs_native:0', providerMetadata },
            { type: 'reasoning-start', id: 'rs_native:1', providerMetadata },
            { type: 'reasoning-delta', id: 'rs_native:1', delta: 'second' },
            {
              type: 'reasoning-end',
              id: 'rs_native:1',
              providerMetadata: {
                [namespace]: { itemId: 'rs_native', reasoningEncryptedContent: 'final-ciphertext' }
              }
            },
            createTextDelta('answer'),
            createFinish()
          ])
        )
      )
      const completed = events.find((event) => event.type === 'response.completed')!
      expect(completed.response.output.filter((item) => item.type === 'reasoning')).toEqual([
        {
          type: 'reasoning',
          id: 'rs_native',
          status: 'completed',
          summary: [{ type: 'summary_text', text: 'first second' }],
          encrypted_content: 'final-ciphertext'
        }
      ])
      expect(
        events.filter((event) => event.type === 'response.output_item.added' && event.item.type === 'reasoning')
      ).toHaveLength(1)
    })

    it('emits a reasoning output item ahead of the message and carries it in response.completed', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:deepseek-v4-pro' })
      const stream = createMockStream([
        createReasoningDelta('let me '),
        createReasoningDelta('think'),
        { type: 'reasoning-end', id: 'r_0' },
        createTextDelta('Hello'),
        createFinish('stop')
      ])
      const events = await collectEvents(adapter.transform(stream))

      expect(typesOf(events)).toEqual(
        expect.arrayContaining([
          'response.reasoning_summary_part.added',
          'response.reasoning_summary_text.delta',
          'response.reasoning_summary_text.done',
          'response.reasoning_summary_part.done'
        ])
      )

      const deltas = events.filter((e) => e.type === 'response.reasoning_summary_text.delta')
      expect(deltas.map((e) => (e as { delta: string }).delta)).toEqual(['let me ', 'think'])

      const summaryDone = events.find((e) => e.type === 'response.reasoning_summary_text.done') as
        | { text: string; output_index: number }
        | undefined
      expect(summaryDone?.text).toBe('let me think')
      expect(summaryDone?.output_index).toBe(0)

      // The reasoning item must precede the message it belongs to — clients rebuild
      // history from `output[]` order and echo it back on the next turn.
      const completed = events.find((e) => e.type === 'response.completed') as
        | { response: { output: Array<{ type: string; summary?: Array<{ text: string }> }> } }
        | undefined
      expect(completed?.response.output.map((o) => o.type)).toEqual(['reasoning', 'message'])
      expect(completed?.response.output[0].summary?.[0].text).toBe('let me think')
    })

    it('emits no reasoning item when the turn produced none', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
      const events = await collectEvents(adapter.transform(createMockStream([createTextDelta('hi'), createFinish()])))

      expect(typesOf(events).some((t) => t.startsWith('response.reasoning'))).toBe(false)
      const completed = events.find((e) => e.type === 'response.completed') as
        | { response: { output: Array<{ type: string }> } }
        | undefined
      expect(completed?.response.output.map((o) => o.type)).toEqual(['message'])
    })

    it('closes a reasoning item left open when the stream ends without reasoning-end', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:deepseek-v4-pro' })
      const stream = createMockStream([createTextDelta('partial'), createReasoningDelta('second step'), createFinish()])
      const events = await collectEvents(adapter.transform(stream))

      const completed = events.find((e) => e.type === 'response.completed') as
        | { response: { output: Array<{ type: string; summary?: Array<{ text: string }> }> } }
        | undefined
      const reasoning = completed?.response.output.find((o) => o.type === 'reasoning')
      expect(reasoning?.summary?.[0].text).toBe('second step')
    })

    it('closes the reasoning item before a function_call so it keeps the earlier index', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:deepseek-v4-pro' })
      const stream = createMockStream([
        createReasoningDelta('need the weather'),
        { type: 'tool-input-available', toolCallId: 'call_1', toolName: 'get_weather', input: { city: 'SF' } },
        createFinish('tool-calls')
      ])
      const events = await collectEvents(adapter.transform(stream))

      const completed = events.find((e) => e.type === 'response.completed') as
        | { response: { output: Array<{ type: string }> } }
        | undefined
      expect(completed?.response.output.map((o) => o.type)).toEqual(['reasoning', 'function_call'])
    })

    it('drops empty encrypted_content metadata without emitting an empty ciphertext or orphan reasoning item', async () => {
      const withIdAdapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:qwen4-35b-a3b' })
      const withIdEvents = await collectEvents(
        withIdAdapter.transform(
          createMockStream([
            {
              type: 'reasoning-start',
              id: 'rs_31296_0002:0',
              providerMetadata: { openai: { itemId: 'rs_31296_0002', reasoningEncryptedContent: '' } }
            },
            {
              type: 'reasoning-end',
              id: 'rs_31296_0002:0',
              providerMetadata: { openai: { itemId: 'rs_31296_0002', reasoningEncryptedContent: '' } }
            },
            createTextDelta('answer'),
            createFinish('stop')
          ])
        )
      )
      const withIdCompleted = withIdEvents.find((event) => event.type === 'response.completed')!
      const withIdReasoning = withIdCompleted.response.output.find((item) => item.type === 'reasoning')
      expect(withIdReasoning).toBeDefined()
      expect(withIdReasoning).not.toHaveProperty('encrypted_content')

      const withoutIdAdapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:qwen4-35b-a3b' })
      const withoutIdEvents = await collectEvents(
        withoutIdAdapter.transform(
          createMockStream([
            {
              type: 'reasoning-start',
              id: 'rs_empty:0',
              providerMetadata: { openai: { reasoningEncryptedContent: '' } }
            },
            {
              type: 'reasoning-end',
              id: 'rs_empty:0',
              providerMetadata: { openai: { reasoningEncryptedContent: '' } }
            },
            createTextDelta('answer'),
            createFinish('stop')
          ])
        )
      )
      const withoutIdCompleted = withoutIdEvents.find((event) => event.type === 'response.completed')!
      expect(withoutIdCompleted.response.output.some((item) => item.type === 'reasoning')).toBe(false)
    })
  })

  describe('Usage Tracking', () => {
    it('projects cache and reasoning breakdowns onto the terminal usage without adding them to totals', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([
        createTextDelta('hi'),
        createFinish('stop', { inputTokens: 12, outputTokens: 7, cacheReadTokens: 9, reasoningTokens: 5 })
      ])
      const events = await collectEvents(adapter.transform(stream))

      const completed = events.find((e) => e.type === 'response.completed') as
        | { response: { usage: Record<string, unknown> } }
        | undefined
      expect(completed?.response.usage).toEqual({
        input_tokens: 12,
        output_tokens: 7,
        total_tokens: 19,
        input_tokens_details: { cached_tokens: 9 },
        output_tokens_details: { reasoning_tokens: 5 }
      })
    })

    it('reports zeroed details when the provider does not report breakdowns', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([
        createTextDelta('hi'),
        createFinish('stop', { inputTokens: 12, outputTokens: 7 })
      ])
      const events = await collectEvents(adapter.transform(stream))

      const usage = (
        events.find((e) => e.type === 'response.completed') as
          | { response: { usage: Record<string, unknown> } }
          | undefined
      )?.response.usage
      expect(usage).toEqual({
        input_tokens: 12,
        output_tokens: 7,
        total_tokens: 19,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 }
      })
    })

    it('keeps the terminal usage parseable by a consumer that requires both breakdowns', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([
        createTextDelta('hi'),
        createFinish('stop', { inputTokens: 12, outputTokens: 7 })
      ])
      const completed = (await collectEvents(adapter.transform(stream))).find(
        (e) => e.type === 'response.completed'
      ) as { response: { usage: unknown } } | undefined

      // Mirrors the required members of the Responses `usage` object. A typed client
      // fails the turn before rendering the answer when any of them is missing.
      const requiredUsage = z.object({
        input_tokens: z.number(),
        input_tokens_details: z.object({ cached_tokens: z.number() }),
        output_tokens: z.number(),
        output_tokens_details: z.object({ reasoning_tokens: z.number() }),
        total_tokens: z.number()
      })

      expect(requiredUsage.parse(JSON.parse(JSON.stringify(completed?.response.usage)))).toMatchObject({
        input_tokens: 12,
        output_tokens: 7,
        total_tokens: 19
      })
    })

    it('preserves explicit zeros for both breakdowns in the non-streaming response', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([
        createTextDelta('Hello world'),
        createFinish('stop', { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, reasoningTokens: 0 })
      ])
      const reader = adapter.transform(stream).getReader()
      while (!(await reader.read()).done) {
        /* drain to populate state */
      }
      reader.releaseLock()

      const response = adapter.buildNonStreamingResponse() as unknown as { usage: Record<string, unknown> }
      expect(response.usage).toEqual({
        input_tokens: 10,
        output_tokens: 20,
        total_tokens: 30,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 }
      })
    })
  })

  describe('Non-Streaming Response', () => {
    it('assembles text plus function_call items into output[]', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([
        createTextDelta('Hello'),
        { type: 'tool-input-available', toolCallId: 'call_1', toolName: 'test', input: { a: 1 } },
        createFinish('tool-calls', { inputTokens: 5, outputTokens: 9 })
      ])
      const reader = adapter.transform(stream).getReader()
      while (!(await reader.read()).done) {
        /* drain */
      }
      reader.releaseLock()

      const response = adapter.buildNonStreamingResponse() as unknown as {
        status: string
        output: Array<{ type: string; content?: unknown; call_id?: string; arguments?: string }>
        usage: { input_tokens: number; output_tokens: number; total_tokens: number }
      }

      expect(response.status).toBe('completed')
      const message = response.output.find((o) => o.type === 'message')
      const functionCall = response.output.find((o) => o.type === 'function_call')
      expect(message).toBeDefined()
      expect(functionCall).toMatchObject({ call_id: 'call_1', arguments: JSON.stringify({ a: 1 }) })
      expect(response.usage).toMatchObject({ input_tokens: 5, output_tokens: 9, total_tokens: 14 })
    })

    it('carries the reasoning item in output[] too', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:deepseek-v4-pro' })
      const stream = createMockStream([
        { type: 'reasoning-delta', id: 'r_0', delta: 'thinking' },
        { type: 'reasoning-end', id: 'r_0' },
        createTextDelta('Hi'),
        createFinish()
      ])
      const reader = adapter.transform(stream).getReader()
      while (!(await reader.read()).done) {
        /* drain */
      }
      reader.releaseLock()

      const response = adapter.buildNonStreamingResponse() as unknown as {
        output: Array<{ type: string; summary?: Array<{ text: string }>; content?: Array<{ text: string }> }>
      }
      expect(response.output.map((o) => o.type)).toEqual(['reasoning', 'message'])
      expect(response.output[0].summary?.[0].text).toBe('thinking')
      expect(response.output[0].content?.[0].text).toBe('thinking')
    })
  })

  describe('Truncated output', () => {
    const cases = [
      ['length', 'max_output_tokens'],
      ['content-filter', 'content_filter']
    ] as const

    it.each(cases)('finishReason %s ends the stream with response.incomplete (%s)', async (finishReason, reason) => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([createTextDelta('partial'), createFinish(finishReason)])
      const events = await collectEvents(adapter.transform(stream))
      const types = typesOf(events)

      expect(types[types.length - 1]).toBe('response.incomplete')
      expect(types).not.toContain('response.completed')

      const incomplete = events.find((e) => e.type === 'response.incomplete')
      expect(incomplete?.response.status).toBe('incomplete')
      expect(incomplete?.response.incomplete_details).toEqual({ reason })

      const itemDone = events.find((e) => e.type === 'response.output_item.done')
      expect(itemDone?.item).toMatchObject({ type: 'message', status: 'incomplete' })
    })

    it.each(cases)(
      'non-streaming response reports finishReason %s as incomplete (%s)',
      async (finishReason, reason) => {
        const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
        const stream = createMockStream([createTextDelta('partial'), createFinish(finishReason)])
        await collectEvents(adapter.transform(stream))

        const response = adapter.buildNonStreamingResponse()
        expect(response.status).toBe('incomplete')
        expect(response.incomplete_details).toEqual({ reason })
        expect(response.output[0]).toMatchObject({ type: 'message', status: 'incomplete' })
      }
    )

    it.each(cases)(
      'closes open function_call items as incomplete before response.incomplete on finishReason %s',
      async (finishReason, reason) => {
        const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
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
          createFinish(finishReason)
        ])

        const events = await collectEvents(adapter.transform(stream))

        const doneEventsForCompleted = events.filter(
          (e) =>
            e.type === 'response.output_item.done' && e.item.type === 'function_call' && e.item.call_id === 'call_done'
        )
        expect(doneEventsForCompleted).toHaveLength(1)

        const cutArgsDonePos = events.findIndex(
          (e) => e.type === 'response.function_call_arguments.done' && e.item_id === 'fc_call_cut'
        )
        const cutItemDonePos = events.findIndex(
          (e) =>
            e.type === 'response.output_item.done' && e.item.type === 'function_call' && e.item.call_id === 'call_cut'
        )
        const incompletePos = events.findIndex((e) => e.type === 'response.incomplete')

        expect(cutArgsDonePos).toBeGreaterThan(-1)
        expect(cutItemDonePos).toBeGreaterThan(cutArgsDonePos)
        expect(incompletePos).toBeGreaterThan(cutItemDonePos)

        expect(events[cutArgsDonePos]).toMatchObject({
          type: 'response.function_call_arguments.done',
          item_id: 'fc_call_cut',
          name: 'write_file',
          arguments: '{"path":"a.ts","content":"cut'
        })
        expect(events[cutItemDonePos]).toMatchObject({
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            id: 'fc_call_cut',
            call_id: 'call_cut',
            name: 'write_file',
            arguments: '{"path":"a.ts","content":"cut',
            status: 'incomplete'
          }
        })

        const expectedOutput = [
          expect.objectContaining({ type: 'function_call', call_id: 'call_done', status: 'completed' }),
          expect.objectContaining({
            type: 'function_call',
            call_id: 'call_cut',
            arguments: '{"path":"a.ts","content":"cut',
            status: 'incomplete'
          })
        ]

        const incompleteEvent = events[incompletePos]
        expect(incompleteEvent.type === 'response.incomplete' && incompleteEvent.response.incomplete_details).toEqual({
          reason
        })
        expect(incompleteEvent.type === 'response.incomplete' && incompleteEvent.response.output).toEqual(
          expectedOutput
        )
        expect(adapter.buildNonStreamingResponse().output).toEqual(expectedOutput)
      }
    )

    it('marks an uncompleted function_call as incomplete even when the stream finishes without length reason', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([
        { type: 'tool-input-start', toolCallId: 'call_abrupt', toolName: 'write_file' },
        { type: 'tool-input-delta', toolCallId: 'call_abrupt', inputTextDelta: '{"path":"a.ts"' },
        createFinish('stop')
      ])

      const events = await collectEvents(adapter.transform(stream))
      const itemDone = events.find(
        (e) =>
          e.type === 'response.output_item.done' && e.item.type === 'function_call' && e.item.call_id === 'call_abrupt'
      )
      expect(itemDone).toMatchObject({
        type: 'response.output_item.done',
        item: { type: 'function_call', call_id: 'call_abrupt', status: 'incomplete' }
      })
    })
  })

  describe('Error Handling', () => {
    it('throws on error chunks (pull path)', async () => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
      const stream = createMockStream([{ type: 'error', errorText: 'boom' }])
      await expect(collectEvents(adapter.transform(stream))).rejects.toThrow('boom')
    })
  })

  describe('OpenAiResponsesSseFormatter', () => {
    it('formats events as named `event:`/`data:` frames', () => {
      const formatter = new OpenAiResponsesSseFormatter()
      const frame = formatter.formatEvent({
        type: 'response.output_text.delta',
        item_id: 'msg_1',
        output_index: 0,
        content_index: 0,
        delta: 'x',
        logprobs: [],
        sequence_number: 0
      })
      expect(frame).toContain('event: response.output_text.delta')
      expect(frame).toContain('data: ')
      expect(frame.endsWith('\n\n')).toBe(true)
    })
  })
})

it.each([undefined, '', '   '])(
  'rejects empty or missing tool-input-error without fabricating arguments: %j',
  (input) => {
    const adapter = new AiSdkToOpenAiResponsesSse({ model: 'test-model' })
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
  it.each([
    { input: null, expected: 'null' },
    { input: [], expected: '[]' },
    { input: true, expected: 'true' },
    { input: 42, expected: '42' },
    { input: '{}', expected: '"{}"' }
  ])('preserves non-object tool-input-error %j as wire arguments without fabricating {}', ({ input, expected }) => {
    const adapter = new AiSdkToOpenAiResponsesSse({ model: 'test-model' })
    const events = [
      ...adapter.transformChunk({
        type: 'tool-input-error',
        toolCallId: 'call-1',
        toolName: 'read_file',
        input,
        errorText: 'Invalid tool arguments'
      }),
      ...adapter.transformChunk(createFinish('tool-calls')),
      ...adapter.finalizeEvents()
    ]
    const argsDone = events.find((e) => e.type === 'response.function_call_arguments.done')
    expect(argsDone).toMatchObject({ arguments: expected })
    expect(adapter.buildNonStreamingResponse().output[0]).toMatchObject({ arguments: expected })
  })

  it('forwards streamed raw malformed JSON string without double-encoding', async () => {
    const raw = '{"path": "/tmp/az_ax2.png", "intent": "确认"'
    const adapter = new AiSdkToOpenAiResponsesSse({ model: 'test-model' })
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
          createFinish('tool-calls')
        ])
      )
    )
    const argsDone = events.find((e) => e.type === 'response.function_call_arguments.done')
    expect(argsDone).toMatchObject({ arguments: raw })
    const itemDone = events.find((e) => e.type === 'response.output_item.done' && e.item.type === 'function_call')
    expect(itemDone && 'item' in itemDone ? itemDone.item : undefined).toMatchObject({ arguments: raw })
    expect(adapter.buildNonStreamingResponse().output[0]).toMatchObject({ arguments: raw })
  })

  it('forwards single-shot raw malformed JSON string verbatim', () => {
    const raw = '{"path":"/tmp/az_ax2.png"'
    const adapter = new AiSdkToOpenAiResponsesSse({ model: 'test-model' })
    const events = [
      ...adapter.transformChunk({
        type: 'tool-input-error',
        toolCallId: 'call-1',
        toolName: 'read',
        input: raw,
        errorText: 'JSON parsing failed'
      }),
      ...adapter.transformChunk(createFinish('tool-calls')),
      ...adapter.finalizeEvents()
    ]
    const argsDone = events.find((e) => e.type === 'response.function_call_arguments.done')
    expect(argsDone).toMatchObject({ arguments: raw })
    expect(adapter.buildNonStreamingResponse().output[0]).toMatchObject({ arguments: raw })
  })
})

it('completes an other finish reason successfully', async () => {
  const adapter = new AiSdkToOpenAiResponsesSse({ model: 'test:model' })
  const events = await collectEvents(adapter.transform(createMockStream([{ type: 'finish', finishReason: 'other' }])))
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'response.completed', response: expect.objectContaining({ status: 'completed' }) })
  )
  expect(events.some((event) => event.type === 'error')).toBe(false)
})

describe('terminal failure reasons', () => {
  it.each(['error'] as const)('rejects %s while reading after a tool call', async (reason) => {
    const adapter = new AiSdkToOpenAiResponsesSse({ model: 'test:model' })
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
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'test:model' })
      if (withTool)
        adapter.transformChunk({ type: 'tool-input-available', toolCallId: 'call', toolName: 'read', input: {} })
      expect(() => adapter.transformChunk({ type: 'finish', finishReason: reason })).toThrow(
        expect.objectContaining({ statusCode: 502 })
      )
    }
  })
})

it('restores name and namespace for flattened namespace tool calls in SSE and non-streaming output', async () => {
  const adapter = new AiSdkToOpenAiResponsesSse({
    model: 'cherryin:anthropic/claude-haiku-4.5',
    resolveClientToolCall: (toolName) =>
      toolName === 'mcp__automation__js' ? { name: 'js', namespace: 'mcp__automation' } : { name: toolName }
  })
  const stream = createMockStream([
    { type: 'tool-input-available', toolCallId: 'call_ns_1', toolName: 'mcp__automation__js', input: { code: '1+1' } },
    createFinish('tool-calls')
  ])
  const events = await collectEvents(adapter.transform(stream))

  const itemDone = events.find((e) => e.type === 'response.output_item.done' && e.item.type === 'function_call')
  expect(itemDone && 'item' in itemDone ? itemDone.item : undefined).toMatchObject({
    type: 'function_call',
    call_id: 'call_ns_1',
    name: 'js',
    namespace: 'mcp__automation',
    arguments: '{"code":"1+1"}'
  })
  const nonStreaming = adapter.buildNonStreamingResponse()
  expect(nonStreaming.output[0]).toMatchObject({
    type: 'function_call',
    call_id: 'call_ns_1',
    name: 'js',
    namespace: 'mcp__automation'
  })
})

it('converts source-url chunks into deduplicated url_citation annotations in Responses SSE output', async () => {
  const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-5.6' })
  const stream = createMockStream([
    { type: 'text-delta', id: 'txt_1', delta: 'Answer with citation' },
    { type: 'source-url', sourceId: 's1', url: 'https://docs.example.com', title: 'Docs' },
    { type: 'source-url', sourceId: 's2', url: 'https://docs.example.com', title: 'Duplicate' },
    createFinish('stop')
  ])
  const events = await collectEvents(adapter.transform(stream))

  const annotations = events.filter((e) => e.type === 'response.output_text.annotation.added')
  expect(annotations).toHaveLength(1)
  expect(annotations[0]).toMatchObject({
    type: 'response.output_text.annotation.added',
    annotation: {
      type: 'url_citation',
      url: 'https://docs.example.com',
      title: 'Docs'
    }
  })
})
