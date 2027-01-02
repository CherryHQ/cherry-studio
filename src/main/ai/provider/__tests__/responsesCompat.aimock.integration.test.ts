import { setupAiPipeline } from '@test-helpers/ai'
import { tool } from 'ai'
import { describe, expect, it } from 'vitest'
import * as z from 'zod'

describe('Responses API protocol compatibility end-to-end (@copilotkit/aimock)', () => {
  const ai = setupAiPipeline({ wireTap: true })

  describe('P0: #20940 stream validation & error envelope compatibility through Cherry pipeline', () => {
    it('streams output_text.delta without item_id, filters SSE-Keep-Alive, and reads top-level completed usage', async () => {
      ai.onResponses('compat-missing-itemid', [
        { type: 'response.created', response: { id: 'resp_1' } },
        {
          type: 'response.output_text.delta',
          item_id: 'SSE-Keep-Alive',
          delta: '\u200b',
          'SSE-Keep-Alive': true
        },
        { type: 'response.output_text.delta', delta: 'Hello ', sequence_number: 0, output_index: 0 },
        { type: 'response.output_text.delta', delta: 'world', sequence_number: 1, output_index: 0 },
        {
          type: 'response.completed',
          usage: {
            input_tokens: 1219,
            output_tokens: 5460,
            total_tokens: 6679
          }
        }
      ])

      const run = await ai.stream({ modelId: 'compat-missing-itemid' })

      expect(run.threw).toBeUndefined()
      expect(run.error).toBeUndefined()
      expect(run.streamErrorText).toBeUndefined()
      expect(run.text).toBe('Hello world')
      expect(run.stats).toMatchObject({ inputTokens: 1219, outputTokens: 5460 })
    })

    it('handles function_call output_item.added/done without output_index, id, or completed status (#006/#121/#132/#157)', async () => {
      ai.onResponses('compat-fn-incomplete', [
        { type: 'response.created', response: { id: 'resp_fn' } },
        {
          type: 'response.output_item.added',
          item: {
            type: 'function_call',
            call_id: 'call_02_abc',
            name: 'browser_open',
            status: 'in_progress'
          }
        },
        {
          type: 'response.function_call_arguments.delta',
          delta: '{"url":"https://example.com"}'
        },
        {
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            id: '',
            status: 'incomplete',
            arguments: '{"url":"https://example.com"}',
            call_id: 'call_02_abc',
            name: 'browser_open'
          }
        },
        { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 20 } } }
      ])

      const run = await ai.stream({
        modelId: 'compat-fn-incomplete',
        contextOwner: 'caller',
        tools: {
          browser_open: tool({
            description: 'Open URL',
            inputSchema: z.object({ url: z.string() })
          })
        }
      })

      expect(run.threw).toBeUndefined()
      expect(run.error).toBeUndefined()
      expect(run.streamErrorText).toBeUndefined()
      expect(run.toolCalls).toContainEqual({
        toolCallId: 'call_02_abc',
        toolName: 'browser_open',
        input: { url: 'https://example.com' }
      })
    })

    it('handles reasoning_summary_part.added/done without summary_index or prior output_item.added without NPE (#078/#090)', async () => {
      ai.onResponses('compat-reasoning-part', [
        { type: 'response.created', response: { id: 'resp_rs' } },
        {
          type: 'response.reasoning_summary_part.added',
          item_id: 'rs_orphan',
          output_index: 0,
          part: { type: 'summary_text', text: '' }
        },
        {
          type: 'response.reasoning_summary_text.delta',
          item_id: 'rs_orphan',
          output_index: 0,
          delta: 'Step 1'
        },
        {
          type: 'response.reasoning_summary_part.done',
          item_id: 'rs_orphan',
          output_index: 0,
          part: { type: 'summary_text', text: 'Step 1' }
        },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_orphan' } },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Done' },
        { type: 'response.completed', response: { usage: { input_tokens: 5, output_tokens: 8 } } }
      ])

      const run = await ai.stream({ modelId: 'compat-reasoning-part' })

      expect(run.threw).toBeUndefined()
      expect(run.error).toBeUndefined()
      expect(run.streamErrorText).toBeUndefined()
      expect(run.reasoning).toBe('Step 1')
      expect(run.text).toBe('Done')
    })

    it('ignores unknown annotation types and allows url_citation without title (#130)', async () => {
      ai.onResponses('compat-annotations', [
        { type: 'response.created', response: { id: 'resp_ann' } },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Cited answer' },
        {
          type: 'response.output_text.annotation.added',
          annotation: { type: 'vendor_custom_citation', id: 'v_1' }
        },
        {
          type: 'response.output_text.annotation.added',
          annotation: { type: 'url_citation', url: 'https://cherry-ai.com', title: null }
        },
        { type: 'response.completed', response: { usage: { input_tokens: 3, output_tokens: 4 } } }
      ])

      const run = await ai.stream({ modelId: 'compat-annotations' })

      expect(run.threw).toBeUndefined()
      expect(run.error).toBeUndefined()
      expect(run.text).toBe('Cited answer')
      expect(run.sources).toContainEqual(
        expect.objectContaining({
          url: 'https://cherry-ai.com',
          title: ''
        })
      )
    })

    it('surfaces type:error without sequence_number and response.failed with top-level error as provider errors (#091/#106/#129)', async () => {
      ai.onResponses('compat-err-no-seq', [
        {
          type: 'error',
          error: {
            code: 'no_capacity',
            type: 'too_many_requests',
            message: 'System experiencing high demand'
          }
        }
      ])

      const run1 = await ai.stream({ modelId: 'compat-err-no-seq' })
      expect(run1.error).toMatchObject({
        name: 'AI_APICallError',
        statusCode: 429,
        message: 'System experiencing high demand'
      })

      ai.onResponses('compat-failed-top-error', [
        {
          type: 'response.failed',
          sequence_number: 3,
          error: { code: 'invalid_request', type: 'invalid_request', message: 'invalid request' }
        }
      ])

      const run2 = await ai.stream({ modelId: 'compat-failed-top-error' })
      expect(run2.error).toMatchObject({
        name: 'AI_APICallError',
        statusCode: 400,
        message: 'invalid request'
      })
    })

    it('surfaces raw {error} and flat {code,message} SSE frames without type through Cherry pipeline (#010/#098)', async () => {
      ai.onRawSse(
        'compat-flat-error',
        `data: {"code":"InvalidParameter","message":"Invalid 'id': message id must start with msg_","request_id":"req-1"}\n\n`
      )
      ai.onRawSse(
        'compat-raw-error',
        `data: {"error":{"message":"We were unable to start processing within 900s"}}\n\n`
      )

      const flatRun = await ai.stream({ modelId: 'compat-flat-error', raw: true })
      expect(flatRun.error).toMatchObject({
        name: 'AI_APICallError',
        statusCode: 400,
        message: "Invalid 'id': message id must start with msg_"
      })

      const rawRun = await ai.stream({ modelId: 'compat-raw-error', raw: true })
      expect(rawRun.error).toMatchObject({
        name: 'AI_APICallError',
        message: 'We were unable to start processing within 900s'
      })
    })

    it('completes tool call and keeps preceding text when function_call_arguments.done omits arguments (#31818)', async () => {
      const fcId = 'fc_0123456789012345678901234567890123'
      ai.onResponses('compat-fn-done-no-args', [
        { type: 'response.created', response: { id: 'resp_31818_no_args' } },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Opening URL...' },
        {
          type: 'response.output_item.added',
          output_index: 1,
          item: {
            type: 'function_call',
            id: fcId,
            call_id: 'call_31818_1',
            name: 'browser_open',
            arguments: '',
            status: 'in_progress'
          }
        },
        {
          type: 'response.function_call_arguments.delta',
          item_id: fcId,
          output_index: 1,
          delta: '{"url":"https://example.com"}'
        },
        {
          type: 'response.function_call_arguments.done',
          output_index: 1,
          item_id: fcId
        },
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: {
            type: 'function_call',
            id: fcId,
            call_id: 'call_31818_1',
            name: 'browser_open',
            arguments: '{"url":"https://example.com"}',
            status: 'completed'
          }
        },
        { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 20 } } }
      ])

      const run = await ai.stream({
        modelId: 'compat-fn-done-no-args',
        contextOwner: 'caller',
        tools: {
          browser_open: tool({
            description: 'Open URL',
            inputSchema: z.object({ url: z.string() })
          })
        }
      })

      expect(run.threw).toBeUndefined()
      expect(run.error).toBeUndefined()
      expect(run.streamErrorText).toBeUndefined()
      expect(run.text).toBe('Opening URL...')
      expect(run.toolCalls).toContainEqual({
        toolCallId: 'call_31818_1',
        toolName: 'browser_open',
        input: { url: 'https://example.com' }
      })
    })

    it('keeps working when function_call_arguments.done includes arguments (#31818)', async () => {
      const fcId = 'fc_0123456789012345678901234567890123'
      ai.onResponses('compat-fn-done-with-args', [
        { type: 'response.created', response: { id: 'resp_31818_with_args' } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: {
            type: 'function_call',
            id: fcId,
            call_id: 'call_31818_2',
            name: 'browser_open',
            arguments: '',
            status: 'in_progress'
          }
        },
        {
          type: 'response.function_call_arguments.delta',
          item_id: fcId,
          output_index: 0,
          delta: '{"url":"https://example.com"}'
        },
        {
          type: 'response.function_call_arguments.done',
          output_index: 0,
          item_id: fcId,
          arguments: '{"url":"https://example.com"}'
        },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            type: 'function_call',
            id: fcId,
            call_id: 'call_31818_2',
            name: 'browser_open',
            arguments: '{"url":"https://example.com"}',
            status: 'completed'
          }
        },
        { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 20 } } }
      ])

      const run = await ai.stream({
        modelId: 'compat-fn-done-with-args',
        contextOwner: 'caller',
        tools: {
          browser_open: tool({
            description: 'Open URL',
            inputSchema: z.object({ url: z.string() })
          })
        }
      })

      expect(run.threw).toBeUndefined()
      expect(run.error).toBeUndefined()
      expect(run.streamErrorText).toBeUndefined()
      expect(run.toolCalls).toContainEqual({
        toolCallId: 'call_31818_2',
        toolName: 'browser_open',
        input: { url: 'https://example.com' }
      })
    })

    it('surfaces failure when function_call_arguments.done has malformed null arguments (#31818)', async () => {
      const fcId = 'fc_0123456789012345678901234567890123'
      ai.onResponses('compat-fn-done-null-args', [
        { type: 'response.created', response: { id: 'resp_31818_null_args' } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: {
            type: 'function_call',
            id: fcId,
            call_id: 'call_31818_3',
            name: 'browser_open',
            arguments: '',
            status: 'in_progress'
          }
        },
        {
          type: 'response.function_call_arguments.done',
          output_index: 0,
          item_id: fcId,
          arguments: null
        }
      ])

      const run = await ai.stream({
        modelId: 'compat-fn-done-null-args',
        contextOwner: 'caller',
        tools: {
          browser_open: tool({
            description: 'Open URL',
            inputSchema: z.object({ url: z.string() })
          })
        }
      })

      expect(run.error).toMatchObject({ name: 'AI_TypeValidationError' })
    })
  })

  describe('P1: SSE normalizer, non-streaming Agent.generate, Azure & open-responses through Cherry pipeline', () => {
    it('backfills missing JSON type from SSE event: header and drops empty data frames (#141)', async () => {
      ai.onRawSse(
        'compat-event-backfill',
        [
          'data: \n\n',
          'event: response.created\ndata: {"response":{"id":"resp_backfill","model":"compat-event-backfill"}}\n\n',
          'event: response.output_text.delta\ndata: {"item_id":"msg_1","delta":"Backfilled OK"}\n\n',
          'event: response.completed\ndata: {"response":{"usage":{"input_tokens":4,"output_tokens":2}}}\n\n'
        ].join('')
      )

      const run = await ai.stream({ modelId: 'compat-event-backfill', raw: true })

      expect(run.threw).toBeUndefined()
      expect(run.error).toBeUndefined()
      expect(run.text).toBe('Backfilled OK')
    })

    it('handles response.output_text.done fallback, response.done, and Azure encrypted_content backfill', async () => {
      ai.onResponses('compat-azure-done', [
        { type: 'response.created', response: { id: 'resp_az' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_az_1' } },
        { type: 'response.reasoning_summary_text.delta', item_id: 'rs_az_1', delta: 'Thinking...' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_az_1' } },
        { type: 'response.output_text.done', item_id: 'msg_az_1', text: 'Done-only reply' },
        {
          type: 'response.done',
          response: {
            usage: { input_tokens: 15, output_tokens: null },
            output: [
              {
                type: 'reasoning',
                id: 'rs_az_1',
                encrypted_content: 'enc_azure_payload_xyz'
              }
            ]
          }
        }
      ])

      const run = await ai.stream({ modelId: 'compat-azure-done' })

      expect(run.threw).toBeUndefined()
      expect(run.error).toBeUndefined()
      expect(run.reasoning).toBe('Thinking...')
      expect(run.text).toBe('Done-only reply')
      expect(run.chunks).toContainEqual(
        expect.objectContaining({
          type: 'reasoning-end',
          providerMetadata: {
            openai: expect.objectContaining({
              itemId: 'rs_az_1',
              reasoningEncryptedContent: 'enc_azure_payload_xyz'
            })
          }
        })
      )
      expect(run.stats?.inputTokens).toBe(15)
      expect(Number.isNaN(Number(run.stats?.outputTokens ?? 0))).toBe(false)
    })

    it('handles non-streaming Agent.generate with unknown output items, summary-less reasoning, and missing created_at', async () => {
      ai.onResponsesJson('compat-nonstream', {
        id: 'resp_ns_1',
        object: 'response',
        status: 'completed',
        model: 'compat-nonstream',
        output: [
          { type: 'vendor_future_item', payload: 123 },
          {
            type: 'reasoning',
            id: 'rs_ns_1',
            content: [{ type: 'reasoning_text', text: 'Raw CoT' }]
          },
          {
            type: 'message',
            role: 'assistant',
            id: 'msg_ns_1',
            phase: 'custom_phase',
            content: [
              {
                type: 'output_text',
                text: 'Final non-streaming text',
                annotations: [
                  { type: 'vendor_annotation', x: 1 },
                  { type: 'url_citation', url: 'https://example.org', title: null }
                ]
              }
            ]
          }
        ],
        usage: { input_tokens: 7 }
      })

      const run = await ai.generate({ modelId: 'compat-nonstream', prompt: 'hello' })

      expect(run.text).toBe('Final non-streaming text')
      expect(run.usage.inputTokens).toBe(7)
      expect(run.usage.outputTokens).toBeUndefined()
      const step = run.steps[0]
      expect(step?.reasoningText).toBe('Raw CoT')
      expect(step?.sources).toContainEqual(
        expect.objectContaining({ sourceType: 'url', url: 'https://example.org', title: '' })
      )
    })

    it('supports open-responses adapter family streaming, citations, and lenient HTTP 429 error schema', async () => {
      ai.onResponses('open-resp-stream', [
        {
          type: 'response.created',
          response: { id: 'resp_or_1', created_at: 1700000000, model: 'open-resp-stream' }
        },
        { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', delta: 'OR summary' },
        { type: 'response.output_text.delta', delta: 'OR answer', output_index: 0 },
        {
          type: 'response.output_text.annotation.added',
          annotation: { type: 'url_citation', url: 'https://openresponses.org', title: 'Spec' }
        },
        { type: 'response.completed', usage: { input_tokens: 2, output_tokens: 3 } }
      ])

      const run = await ai.stream({ modelId: 'open-resp-stream', adapterFamily: 'open-responses' })
      expect(run.threw).toBeUndefined()
      expect(run.error).toBeUndefined()
      expect(run.reasoning).toBe('OR summary')
      expect(run.text).toBe('OR answer')
      expect(run.sources).toContainEqual(expect.objectContaining({ url: 'https://openresponses.org', title: 'Spec' }))

      // HTTP 429 error with param: null and numeric code (previously rejected by openResponsesErrorSchema)
      ai.onResponsesJson(
        'open-resp-429',
        { error: { message: 'Rate limited by upstream', type: 'rate_limit_error', param: null, code: 429 } },
        429
      )
      const errRun = await ai.stream({ modelId: 'open-resp-429', adapterFamily: 'open-responses' })
      expect(errRun.error).toMatchObject({
        statusCode: 429,
        message: 'Rate limited by upstream'
      })
    })
  })

  describe('P2: xAI adapter family tolerance & local Responses gateway end-to-end parity', () => {
    it('tolerates unknown stream events and unknown output items through xai-responses adapter family', async () => {
      ai.onResponses('grok-compat', [
        { type: 'ping' },
        { type: 'response.queued', response: { id: 'resp_xai' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'future_xai_item', id: 'f_1' } },
        {
          type: 'response.output_text.delta',
          item_id: 'msg_1',
          output_index: 1,
          content_index: 0,
          delta: 'Grok OK'
        },
        {
          type: 'response.completed',
          response: {
            id: 'resp_xai',
            object: 'response',
            status: 'completed',
            output: [],
            usage: { input_tokens: 1, output_tokens: 2 }
          }
        }
      ])

      const run = await ai.stream({ modelId: 'grok-compat', adapterFamily: 'xai' })

      expect(run.threw).toBeUndefined()
      expect(run.error).toBeUndefined()
      expect(run.text).toBe('Grok OK')
    })

    it('forwards tool_choice, parallel_tool_calls, reasoning.summary upstream and emits url_citation SSE downstream', async () => {
      ai.onResponses('gpt-5.6', [
        { type: 'response.created', response: { id: 'resp_gw_1' } },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Cited gateway reply' },
        {
          type: 'response.output_text.annotation.added',
          annotation: { type: 'url_citation', url: 'https://docs.example.com', title: 'Docs' }
        },
        { type: 'response.completed', response: { usage: { input_tokens: 6, output_tokens: 9 } } }
      ])

      const gw = await ai.gatewayResponses({
        model: 'openai:gpt-5.6',
        input: 'Search docs',
        tools: [
          {
            type: 'function',
            name: 'search_docs',
            description: 'Search docs',
            parameters: { type: 'object', properties: { q: { type: 'string' } } },
            strict: false
          }
        ],
        tool_choice: { type: 'function', name: 'search_docs' },
        parallel_tool_calls: false,
        reasoning: { effort: 'high', summary: 'detailed' },
        stream: true
      })

      // Verify exact upstream HTTP request body received by aimock
      expect(ai.wireRequests).toHaveLength(1)
      expect(ai.wireRequests[0]?.body).toMatchObject({
        model: 'gpt-5.6',
        tool_choice: { type: 'function', name: 'search_docs' },
        parallel_tool_calls: false,
        reasoning: expect.objectContaining({ summary: 'detailed' })
      })

      // Verify downstream Responses SSE emitted url_citation annotation
      expect(gw.events).toContainEqual(
        expect.objectContaining({
          type: 'response.output_text.annotation.added',
          annotation: expect.objectContaining({
            type: 'url_citation',
            url: 'https://docs.example.com',
            title: 'Docs'
          })
        })
      )
      expect(gw.rawSse).toContain('event: response.output_text.annotation.added')
    })
  })
})
