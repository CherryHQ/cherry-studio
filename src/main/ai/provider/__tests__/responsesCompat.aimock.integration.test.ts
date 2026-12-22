import { createOpenResponses } from '@ai-sdk/open-responses'
import { createOpenAI } from '@ai-sdk/openai'
import { OpenAIResponsesLanguageModel } from '@ai-sdk/openai/internal'
import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { createXai } from '@ai-sdk/xai'
import { LLMock } from '@copilotkit/aimock'
import { TypeValidationError, type UIMessageChunk } from 'ai'
import { net } from 'electron'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { Agent } from '@main/ai/runtime/aiSdk/Agent'
import { pipeStreamLoop } from '@main/ai/streamManager/pipeStreamLoop'
import { OpenAiResponsesMessageConverter } from '@main/features/apiGateway/adapters/converters/OpenAiResponsesMessageConverter'
import { AiSdkToOpenAiResponsesSse } from '@main/features/apiGateway/adapters/stream/AiSdkToOpenAiResponsesSse'
import { extractProviderErrorFromValidationValue } from '@shared/ai/providerError'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { resolveProviderAiSdkConfig } from '../config'

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: { resolveApiKey: () => ({ value: 'aimock-key', apiKeySelection: { attribution: 'unknown' } }) }
}))

type RawSseHandler = (body: Record<string, unknown>) => {
  status?: number
  headers?: Record<string, string>
  body: string
}

describe('Responses API protocol compatibility end-to-end (@copilotkit/aimock)', () => {
  let mock: LLMock
  let rawHandlers: Map<string, RawSseHandler>

  beforeAll(async () => {
    rawHandlers = new Map()
    mock = new LLMock()
    mock.mount('/raw-sse', {
      async handleRequest(req, res, pathname) {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const parsed =
          chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {}
        const model = String(parsed.model ?? '')
        const handler = rawHandlers.get(model) ?? rawHandlers.get(pathname)
        if (!handler) return false
        const reply = handler(parsed)
        res.writeHead(reply.status ?? 200, {
          'content-type': 'text/event-stream; charset=utf-8',
          ...reply.headers
        })
        res.end(reply.body)
        return true
      }
    })
    await mock.start()
  })

  beforeEach(() => {
    mock.clearFixtures()
    mock.clearRequests()
    rawHandlers.clear()
    vi.mocked(net.fetch).mockImplementation(globalThis.fetch)
  })

  afterEach(() => {
    vi.mocked(net.fetch).mockReset()
  })

  afterAll(async () => {
    await mock.stop()
  })

  async function runCherryPipeline({
    baseUrl,
    modelId,
    adapterFamily = 'openai'
  }: {
    baseUrl: string
    modelId: string
    adapterFamily?: 'openai' | 'open-responses' | 'xai-responses'
  }) {
    const endpoint = ENDPOINT_TYPE.OPENAI_RESPONSES
    const provider = makeProvider({
      id: 'aimock-responses',
      defaultChatEndpoint: endpoint,
      endpointConfigs: {
        [endpoint]: { baseUrl, adapterFamily }
      }
    })
    const model = makeModel({
      id: `${provider.id}::${modelId}`,
      providerId: provider.id,
      apiModelId: modelId,
      endpointTypes: [endpoint]
    })
    const { config } = await resolveProviderAiSdkConfig(provider, model)
    const agent = new Agent({ ...config, modelId, messageId: 'assistant-msg' })
    const signal = new AbortController().signal
    const chunks: UIMessageChunk[] = []
    const result = await pipeStreamLoop(
      agent.stream([{ id: 'user-msg', role: 'user', parts: [{ type: 'text', text: 'Run test' }] }], signal),
      signal,
      {
        onChunk(chunk) {
          chunks.push(chunk)
        }
      }
    )
    return { chunks, result }
  }

  describe('P0: #20940 stream validation & error envelope compatibility via AIMock', () => {
    it('streams output_text.delta without item_id, filters SSE-Keep-Alive, and reads top-level completed usage', async () => {
      mock.on(
        { model: 'compat-missing-itemid' },
        {
          raw: {
            wire: 'openai-responses',
            events: [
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
            ]
          }
        }
      )

      const { chunks, result } = await runCherryPipeline({
        baseUrl: `${mock.url}/v1`,
        modelId: 'compat-missing-itemid'
      })

      expect(result.threw).toBeUndefined()
      expect(result.streamErrorText).toBeUndefined()
      expect(chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta)).toEqual(['Hello ', 'world'])
      expect(result.finalMessage?.metadata?.stats).toMatchObject({
        inputTokens: 1219,
        outputTokens: 5460
      })
    })

    it('handles function_call output_item.added/done without output_index, id, or completed status (#006/#121/#132/#157)', async () => {
      mock.on(
        { model: 'compat-fn-incomplete' },
        {
          raw: {
            wire: 'openai-responses',
            events: [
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
            ]
          }
        }
      )

      const model = createOpenAI({ baseURL: `${mock.url}/v1`, apiKey: 'aimock-key' }).responses('compat-fn-incomplete')
      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'open page' }] }]
      })
      const parts: LanguageModelV3StreamPart[] = []
      for await (const part of stream) parts.push(part)

      expect(parts.some((p) => p.type === 'error')).toBe(false)
      expect(parts).toContainEqual(
        expect.objectContaining({
          type: 'tool-call',
          toolCallId: 'call_02_abc',
          toolName: 'browser_open',
          input: '{"url":"https://example.com"}'
        })
      )
    })

    it('handles reasoning_summary_part.added/done without summary_index or prior output_item.added without NPE (#078/#090)', async () => {
      mock.on(
        { model: 'compat-reasoning-part' },
        {
          raw: {
            wire: 'openai-responses',
            events: [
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
            ]
          }
        }
      )

      const { chunks, result } = await runCherryPipeline({
        baseUrl: `${mock.url}/v1`,
        modelId: 'compat-reasoning-part'
      })

      expect(result.threw).toBeUndefined()
      expect(result.streamErrorText).toBeUndefined()
      expect(chunks.filter((c) => c.type === 'reasoning-delta').map((c) => c.delta)).toEqual(['Step 1'])
      expect(chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta)).toEqual(['Done'])
    })

    it('ignores unknown annotation types and allows url_citation without title (#130)', async () => {
      mock.on(
        { model: 'compat-annotations' },
        {
          raw: {
            wire: 'openai-responses',
            events: [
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
            ]
          }
        }
      )

      const model = new OpenAIResponsesLanguageModel('compat-annotations', {
        provider: 'openai.responses',
        url: ({ path }) => `${mock.url}/v1${path}`,
        headers: () => ({ Authorization: 'Bearer aimock-key' }),
        fetch: globalThis.fetch
      })
      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'cite' }] }]
      })
      const parts: LanguageModelV3StreamPart[] = []
      for await (const part of stream) parts.push(part)

      expect(parts.some((p) => p.type === 'error')).toBe(false)
      expect(parts).toContainEqual(
        expect.objectContaining({
          type: 'source',
          sourceType: 'url',
          url: 'https://cherry-ai.com',
          title: ''
        })
      )
    })

    it('surfaces type:error without sequence_number and response.failed with top-level error as provider errors (#091/#106/#129)', async () => {
      mock.on(
        { model: 'compat-err-no-seq' },
        {
          raw: {
            wire: 'openai-responses',
            events: [
              {
                type: 'error',
                error: {
                  code: 'no_capacity',
                  type: 'too_many_requests',
                  message: 'System experiencing high demand'
                }
              }
            ]
          }
        }
      )

      const model1 = createOpenAI({ baseURL: `${mock.url}/v1`, apiKey: 'aimock-key' }).responses('compat-err-no-seq')
      await expect(
        model1.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
      ).rejects.toMatchObject({
        name: 'AI_APICallError',
        statusCode: 429,
        message: 'System experiencing high demand'
      })

      mock.on(
        { model: 'compat-failed-top-error' },
        {
          raw: {
            wire: 'openai-responses',
            events: [
              {
                type: 'response.failed',
                sequence_number: 3,
                error: { code: 'invalid_request', type: 'invalid_request', message: 'invalid request' }
              }
            ]
          }
        }
      )

      const model2 = createOpenAI({ baseURL: `${mock.url}/v1`, apiKey: 'aimock-key' }).responses(
        'compat-failed-top-error'
      )
      await expect(
        model2.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
      ).rejects.toMatchObject({
        name: 'AI_APICallError',
        statusCode: 400,
        message: 'invalid request'
      })
    })

    it('surfaces raw {error} and flat {code,message} SSE frames without type via AIMock raw mount (#010/#098)', async () => {
      rawHandlers.set('compat-flat-error', () => ({
        body: `data: {"code":"InvalidParameter","message":"Invalid 'id': message id must start with msg_","request_id":"req-1"}\n\n`
      }))
      rawHandlers.set('compat-raw-error', () => ({
        body: `data: {"error":{"message":"We were unable to start processing within 900s"}}\n\n`
      }))

      const flatModel = createOpenAI({ baseURL: `${mock.url}/raw-sse`, apiKey: 'aimock-key' }).responses(
        'compat-flat-error'
      )
      await expect(
        flatModel.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
      ).rejects.toMatchObject({
        name: 'AI_APICallError',
        statusCode: 400,
        message: "Invalid 'id': message id must start with msg_"
      })

      const rawModel = createOpenAI({ baseURL: `${mock.url}/raw-sse`, apiKey: 'aimock-key' }).responses(
        'compat-raw-error'
      )
      await expect(
        rawModel.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
      ).rejects.toMatchObject({
        name: 'AI_APICallError',
        message: 'We were unable to start processing within 900s'
      })
    })
  })

  describe('P1: SSE transport normalizer, non-streaming parity, extended events, Azure & open-responses', () => {
    it('backfills missing JSON type from SSE event: header and drops empty/keepalive data frames (#141)', async () => {
      rawHandlers.set('compat-event-backfill', () => ({
        body: [
          'data: \n\n',
          'event: response.created\ndata: {"response":{"id":"resp_backfill","model":"compat-event-backfill"}}\n\n',
          'event: response.output_text.delta\ndata: {"item_id":"msg_1","delta":"Backfilled OK"}\n\n',
          'event: response.completed\ndata: {"response":{"usage":{"input_tokens":4,"output_tokens":2}}}\n\n'
        ].join('')
      }))

      const { chunks, result } = await runCherryPipeline({
        baseUrl: `${mock.url}/raw-sse`,
        modelId: 'compat-event-backfill'
      })

      expect(result.threw).toBeUndefined()
      expect(result.streamErrorText).toBeUndefined()
      expect(chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta)).toEqual(['Backfilled OK'])
    })

    it('handles response.output_text.done fallback, response.done, and Azure encrypted_content backfill', async () => {
      mock.on(
        { model: 'compat-azure-done' },
        {
          raw: {
            wire: 'openai-responses',
            events: [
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
            ]
          }
        }
      )

      const model = createOpenAI({ baseURL: `${mock.url}/v1`, apiKey: 'aimock-key' }).responses('compat-azure-done')
      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'think' }] }]
      })
      const parts: LanguageModelV3StreamPart[] = []
      for await (const part of stream) parts.push(part)

      expect(parts.some((p) => p.type === 'error')).toBe(false)
      expect(parts).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'Done-only reply' }))
      expect(parts).toContainEqual(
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
      const finish = parts.find((p) => p.type === 'finish')
      expect(finish?.type === 'finish' && finish.usage.inputTokens.total).toBe(15)
      expect(finish?.type === 'finish' && finish.usage.outputTokens.total).toBeUndefined()
      expect(finish?.type === 'finish' && Number.isNaN(finish.usage.outputTokens.text)).toBe(false)
    })

    it('handles non-streaming doGenerate with unknown output items, summary-less reasoning, and missing created_at', async () => {
      mock.on(
        { model: 'compat-nonstream' },
        {
          raw: {
            wire: 'openai-responses',
            json: {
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
            }
          }
        }
      )

      const model = createOpenAI({ baseURL: `${mock.url}/v1`, apiKey: 'aimock-key' }).responses('compat-nonstream')
      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]
      })

      expect(result.content).toContainEqual(expect.objectContaining({ type: 'reasoning', text: 'Raw CoT' }))
      expect(result.content).toContainEqual(expect.objectContaining({ type: 'text', text: 'Final non-streaming text' }))
      expect(result.content).toContainEqual(
        expect.objectContaining({ type: 'source', sourceType: 'url', url: 'https://example.org', title: '' })
      )
      expect(result.response?.timestamp).toBeUndefined()
      expect(result.usage.inputTokens.total).toBe(7)
      expect(result.usage.outputTokens.total).toBeUndefined()
    })

    it('supports open-responses reasoning_summary_text.delta, url_citation, response.failed error, and lenient HTTP error schema', async () => {
      mock.on(
        { model: 'open-resp-stream' },
        {
          raw: {
            wire: 'openai-responses',
            events: [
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
            ]
          }
        }
      )

      const orProvider = createOpenResponses({
        url: `${mock.url}/v1/responses`,
        name: 'openai',
        apiKey: 'aimock-key'
      })
      const { stream } = await orProvider('open-resp-stream').doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }]
      })
      const parts: LanguageModelV3StreamPart[] = []
      for await (const part of stream) parts.push(part)

      expect(parts).toContainEqual(expect.objectContaining({ type: 'response-metadata', id: 'resp_or_1' }))
      expect(parts).toContainEqual(expect.objectContaining({ type: 'reasoning-delta', delta: 'OR summary' }))
      expect(parts).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'OR answer' }))
      expect(parts).toContainEqual(
        expect.objectContaining({ type: 'source', sourceType: 'url', url: 'https://openresponses.org', title: 'Spec' })
      )

      // HTTP 429 error with param: null and numeric code (previously rejected by openResponsesErrorSchema)
      mock.on(
        { model: 'open-resp-429' },
        {
          raw: {
            wire: 'openai-responses',
            status: 429,
            json: { error: { message: 'Rate limited by upstream', type: 'rate_limit_error', param: null, code: 429 } }
          }
        }
      )
      await expect(
        orProvider('open-resp-429').doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }]
        })
      ).rejects.toMatchObject({
        statusCode: 429,
        message: 'Rate limited by upstream'
      })
    })
  })

  describe('P2: xAI unknown chunk fallback, flat error unwrapping, and local Responses gateway parity', () => {
    it('tolerates unknown stream events and unknown output items in @ai-sdk/xai responses', async () => {
      mock.on(
        { model: 'grok-compat' },
        {
          raw: {
            wire: 'openai-responses',
            events: [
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
            ]
          }
        }
      )

      const xaiModel = createXai({ baseURL: `${mock.url}/v1`, apiKey: 'aimock-key' }).responses('grok-compat')
      const { stream } = await xaiModel.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
      })
      const parts: LanguageModelV3StreamPart[] = []
      for await (const part of stream) parts.push(part)

      expect(parts.some((p) => p.type === 'error')).toBe(false)
      expect(parts).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'Grok OK' }))
    })

    it('unwraps flat { code, message } provider error payloads from TypeValidationError', () => {
      const error = TypeValidationError.wrap({
        value: {
          code: 'InvalidParameter',
          message: "Invalid 'id': message id must be a string starting with 'msg_'",
          request_id: 'req-123'
        },
        cause: new Error('invalid_union')
      })

      expect(extractProviderErrorFromValidationValue(error.value)).toMatchObject({
        code: 'InvalidParameter',
        message: "Invalid 'id': message id must be a string starting with 'msg_'"
      })
    })

    it('forwards tool_choice, parallel_tool_calls, reasoning.summary, and source-url annotations in local Responses gateway adapters', async () => {
      const converter = new OpenAiResponsesMessageConverter()
      const streamOpts = converter.extractStreamOptions({
        model: 'openai:gpt-5.6',
        input: 'hi',
        tool_choice: { type: 'function', name: 'search_docs' }
      })
      expect(streamOpts.toolChoice).toEqual({ type: 'tool', toolName: 'search_docs' })

      const provider = makeProvider({ id: 'openai', defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES })
      const model = makeModel({ id: 'openai::gpt-5.6', providerId: 'openai', apiModelId: 'gpt-5.6' })
      const providerOpts = converter.extractProviderOptions(provider, model, {
        model: 'openai:gpt-5.6',
        input: 'hi',
        reasoning: { summary: 'detailed' },
        parallel_tool_calls: false
      })
      expect(providerOpts?.openai).toMatchObject({ reasoningSummary: 'detailed', parallelToolCalls: false })

      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-5.6' })
      const sourceStream = new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.enqueue({ type: 'text-delta', id: 'txt_1', delta: 'Answer with citation' })
          controller.enqueue({ type: 'source-url', sourceId: 's1', url: 'https://docs.example.com', title: 'Docs' })
          controller.enqueue({ type: 'finish', finishReason: 'stop' })
          controller.close()
        }
      })
      const events: unknown[] = []
      const reader = adapter.transform(sourceStream).getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        events.push(next.value)
      }

      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'response.output_text.annotation.added',
          annotation: expect.objectContaining({
            type: 'url_citation',
            url: 'https://docs.example.com',
            title: 'Docs'
          })
        })
      )
    })
  })
})
