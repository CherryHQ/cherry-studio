import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { APICallError, type LanguageModelV3, type LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { wrapLanguageModel, type LanguageModelMiddleware } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type { AiRequestContext } from '@cherrystudio/ai-core'
import { upstreamRequestIdCacheKey } from '@shared/ai/upstreamRequestId'

import { createAiUsagePlugin } from '../billingHook'
import {
  createChatUpstreamRequestIdSink,
  createUpstreamRequestIdFetch,
  createUpstreamRequestIdSession,
  invalidateUpstreamRequestId
} from '../upstreamRequestId'

const messageId = 'upstream-request-test'
const key = upstreamRequestIdCacheKey('chat', messageId)
const cache = application.get('CacheService')
const cachedId = () => cache.getShared(key)
const newSession = () => createUpstreamRequestIdSession(createChatUpstreamRequestIdSink(messageId))
const url = 'https://provider.test/v1'
const encoder = new TextEncoder()
const prompt: LanguageModelV3CallOptions['prompt'] = [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }]
const sse = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`

function chunks(parts: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(controller) {
      const part = parts.shift()
      if (part) controller.enqueue(part)
      else controller.close()
    }
  })
}

function sseResponse(parts: string | string[], headers?: Record<string, string>) {
  return new Response(typeof parts === 'string' ? parts : chunks(parts.map((part) => encoder.encode(part))), {
    headers: { 'content-type': 'text/event-stream', ...headers }
  })
}

const chatChunk = (id?: string) => ({
  id,
  object: 'chat.completion.chunk',
  model: 'test',
  created: 1,
  choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }
})
const chatReply = {
  id: 'chatcmpl-body',
  object: 'chat.completion',
  created: 1,
  model: 'test',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }
}
const anthropicReply = {
  id: 'msg-body',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-4-5',
  content: [{ type: 'text', text: 'Hello' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 2, output_tokens: 1 }
}
const geminiReply = {
  responseId: 'gemini-body',
  candidates: [{ content: { role: 'model', parts: [{ text: 'Hello' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 }
}
const responsesReply = {
  id: 'resp-body',
  object: 'response',
  model: 'test',
  created_at: 1,
  output: [
    {
      type: 'message',
      id: 'item',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Hello', annotations: [] }]
    }
  ],
  usage: { input_tokens: 2, output_tokens: 1 }
}

const chat = (fetch: typeof globalThis.fetch) => createOpenAI({ apiKey: 'fixture', baseURL: url, fetch }).chat('test')
const responses = (fetch: typeof globalThis.fetch) =>
  createOpenAI({ apiKey: 'fixture', baseURL: url, fetch }).responses('test')
const compatible = (fetch: typeof globalThis.fetch) =>
  createOpenAICompatible({ name: 'local', apiKey: 'fixture', baseURL: url, fetch })('test')
const anthropic = (fetch: typeof globalThis.fetch) =>
  createAnthropic({ apiKey: 'fixture', baseURL: url, fetch })('claude-sonnet-4-5')
const gemini = (fetch: typeof globalThis.fetch) =>
  createGoogleGenerativeAI({ apiKey: 'fixture', baseURL: url, fetch })('gemini-2.5-flash')
const bedrock = (fetch: typeof globalThis.fetch) =>
  createAmazonBedrock({ region: 'us-east-1', accessKeyId: 'fixture', secretAccessKey: 'fixture', fetch })(
    'anthropic.claude-sonnet-4-5'
  )

async function collect(model: LanguageModelV3) {
  return Array.fromAsync((await model.doStream({ prompt })).stream)
}

function wrap(response: Response, session = newSession()) {
  return createUpstreamRequestIdFetch(async () => response, session)
}

describe('captures only real upstream request IDs', () => {
  beforeEach(() => cache.deleteShared(key))

  it.each([
    [{ 'X-Request-ID': ' H ', 'Request-ID': 'lower-priority' }, 'H'],
    [{ 'x-request-id': ' ', 'Request-ID': ' next ', 'x-amzn-requestid': 'lower-priority' }, 'next']
  ])('prefers the first non-blank header to the body ID', async (headers, id) => {
    const response = Response.json(chatReply, { headers: headers as HeadersInit })
    const result = await chat(wrap(response)).doGenerate({ prompt })
    expect(result.content).toContainEqual({ type: 'text', text: 'Hello' })
    expect(cachedId()).toBe(id)
  })

  it('accepts the Bedrock request header through the real adapter', async () => {
    const model = bedrock(
      wrap(
        Response.json(
          {
            output: { message: { role: 'assistant', content: [{ text: 'Hello' }] } },
            stopReason: 'end_turn',
            usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
            metrics: { latencyMs: 1 }
          },
          { headers: { 'x-amzn-requestid': 'bedrock-header' } }
        )
      )
    )
    expect((await model.doGenerate({ prompt })).content).toContainEqual({ type: 'text', text: 'Hello' })
    expect(cachedId()).toBe('bedrock-header')
  })

  it.each([
    [chat, chatReply, 'chatcmpl-body'],
    [responses, responsesReply, 'resp-body'],
    [anthropic, anthropicReply, 'msg-body'],
    [gemini, geminiReply, 'gemini-body']
  ] as const)('uses real generation IDs from headerless JSON (%#)', async (provider, reply, id) => {
    const result = await provider(wrap(Response.json(reply))).doGenerate({ prompt })
    expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'Hello' })]))
    expect(cachedId()).toBe(id)
  })

  it.each([
    [chat, sse(chatChunk('chatcmpl-stream')), 'chatcmpl-stream'],
    [
      responses,
      sse({ type: 'response.created', response: responsesReply }) +
        sse({ type: 'response.output_text.delta', item_id: 'item', delta: 'Hello' }) +
        sse({ type: 'response.completed', response: responsesReply }),
      'resp-body'
    ],
    [
      anthropic,
      sse({ type: 'message_start', message: { ...anthropicReply, content: [], stop_reason: null } }) +
        sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
        sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } }) +
        sse({ type: 'content_block_stop', index: 0 }) +
        sse({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 1 }
        }) +
        sse({ type: 'message_stop' }),
      'msg-body'
    ],
    [gemini, sse(geminiReply), 'gemini-body']
  ] as const)('uses real generation IDs from headerless SSE (%#)', async (provider, body, id) => {
    const parts = await collect(provider(wrap(sseResponse(body))))
    expect(parts).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'Hello' }))
    expect(cachedId()).toBe(id)
  })

  it.each([429, 204])('publishes headers even when the SDK rejects HTTP %s', async (status) => {
    const response = new Response(status === 204 ? null : '{"error":{"message":"Rate limited"}}', {
      status,
      headers: { 'x-request-id': 'header-only' }
    })
    await expect(chat(wrap(response)).doGenerate({ prompt })).rejects.toBeInstanceOf(APICallError)
    expect(cachedId()).toBe('header-only')
  })

  it.each([429, 200])('publishes headers before SDK body read and preserves abort (HTTP %s)', async (status) => {
    const error = new DOMException('Stopped by caller', 'AbortError')
    const response = new Response(new ReadableStream({ start: (controller) => controller.error(error) }), {
      status,
      headers: { 'request-id': 'before-abort', 'content-type': 'text/event-stream' }
    })
    const read = status === 429 ? chat(wrap(response)).doGenerate({ prompt }) : collect(anthropic(wrap(response)))
    await expect(read).rejects.toBe(error)
    expect(cachedId()).toBe('before-abort')
  })

  it('finds an OpenAI-compatible ID arriving after the metadata chunk', async () => {
    const parts = await collect(compatible(wrap(sseResponse([sse(chatChunk()), sse(chatChunk('late-id'))]))))
    expect(parts.filter((part) => part.type === 'text-delta')).toHaveLength(2)
    expect(cachedId()).toBe('late-id')
  })

  it('finds a headerless Anthropic stream error ID while preserving the SDK error', async () => {
    const error = {
      type: 'error',
      request_id: 'stream-error',
      error: { type: 'overloaded_error', message: 'Overloaded' }
    }
    await expect(collect(anthropic(wrap(sseResponse(sse(error)))))).rejects.toMatchObject({ message: 'Overloaded' })
    expect(cachedId()).toBe('stream-error')
  })

  it.each([400, 429])('finds the request ID in a headerless HTTP %s JSON error', async (status) => {
    const response = Response.json(
      {
        request_id: 'root-error',
        requestId: 'lower-priority',
        error: { type: 'invalid_request_error', message: 'Bad request', request_id: 'nested-error' }
      },
      { status }
    )
    await expect(anthropic(wrap(response)).doGenerate({ prompt })).rejects.toMatchObject({ statusCode: status })
    expect(cachedId()).toBe('root-error')
  })

  it.each([`: ${'x'.repeat(65_536)}\n\n`, sse({ id: 'oversized', choices: [], ignored: 'é'.repeat(32_768) })])(
    'scans past an oversized or ignored SSE event',
    async (first) => {
      const response = sseResponse([first, sse(chatChunk('later-event'))])
      await (await wrap(response)(url)).text()
      expect(cachedId()).toBe('later-event')
    }
  )

  it.each([true, false])('ignores a single oversized envelope (SSE: %s)', async (isSse) => {
    const data = { id: 'oversized', choices: [], ignored: 'é'.repeat(32_768) }
    const response = isSse ? sseResponse(sse(data)) : Response.json(data)
    await (await wrap(response)(url)).text()
    expect(cachedId()).toBeUndefined()
  })

  it('recognizes the only event after a split UTF-8 BOM', async () => {
    const bytes = encoder.encode('\uFEFF' + sse(chatChunk('after-bom')))
    const response = new Response(chunks([bytes.slice(0, 1), bytes.slice(1, 2), bytes.slice(2)]), {
      headers: { 'content-type': 'text/event-stream' }
    })
    expect(await collect(compatible(wrap(response)))).toContainEqual(
      expect.objectContaining({ type: 'text-delta', delta: 'Hello' })
    )
    expect(cachedId()).toBe('after-bom')
  })

  it('never uses item IDs or malformed JSON and leaves an ID-less model usable', async () => {
    const data = [
      sse({ type: 'response.output_item.added', id: 'tool', item: { id: 'item' } }),
      'data: {"choices":[],"id":"broken"\n\n',
      sse({ type: 'content_block_start', content_block: { id: 'text' } })
    ].join('')
    expect(await (await wrap(sseResponse(data))(url)).text()).toBe(data)
    expect(await collect(compatible(wrap(sseResponse(sse(chatChunk())))))).toContainEqual(
      expect.objectContaining({ type: 'text-delta', delta: 'Hello' })
    )
    expect(cachedId()).toBeUndefined()
  })

  it('preserves wire bytes, metadata, and UTF-8 IDs across arbitrary chunk boundaries', async () => {
    const bytes = encoder.encode(': comment\r\nevent: message\ndata: {"choices":[],\rdata: "id":"請🙂"}\r\n\r\n')
    const fixture = () =>
      new Response(chunks(Array.from(bytes, (byte) => new Uint8Array([byte]))), {
        status: 201,
        statusText: 'Fixture',
        headers: { 'content-type': 'text/event-stream', 'x-fixture': 'value' }
      })
    const original = fixture()
    const observed = await wrap(fixture())(url)
    expect([observed.status, observed.statusText, [...observed.headers]]).toEqual([
      original.status,
      original.statusText,
      [...original.headers]
    ])
    expect(await observed.bytes()).toEqual(await original.bytes())
    expect(cachedId()).toBe('請🙂')
  })

  it('propagates cancellation reasons without draining an unread source', async () => {
    let reads = 0
    let reportCancel!: (reason: unknown) => void
    const cancelled = new Promise((resolve) => {
      reportCancel = resolve
    })
    const response = new Response(
      new ReadableStream({
        pull(controller) {
          reads++
          controller.enqueue(encoder.encode(': keepalive\n'))
        },
        cancel: reportCancel
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    )
    const observed = await wrap(response)(url)
    const reader = observed.body!.getReader()
    await reader.read()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(reads).toBeLessThanOrEqual(3)
    const reason = new Error('consumer stopped')
    await reader.cancel(reason)
    expect(await cancelled).toBe(reason)
  })

  it.each([new Error('socket lost'), new DOMException('stopped', 'AbortError')])(
    'preserves source error identity',
    async (error) => {
      const response = new Response(new ReadableStream({ start: (controller) => controller.error(error) }))
      await expect((await wrap(response)(url)).text()).rejects.toBe(error)
    }
  )

  it.each(['setShared', 'deleteShared'] as const)(
    'isolates %s failures from generation and billing',
    async (operation) => {
      const write = vi.spyOn(cache, operation).mockImplementationOnce(() => {
        throw new Error('cache unavailable')
      })
      try {
        const records: unknown[] = []
        const context = { middlewares: [] as LanguageModelMiddleware[] }
        const plugin = createAiUsagePlugin(
          {
            providerId: 'fixture',
            modelId: 'test',
            pricingSnapshot: null,
            credentialReceipt: { attribution: 'unknown' },
            source: null,
            messageRef: null,
            providerName: 'Fixture',
            modelName: 'test',
            trustProviderReportedCost: false,
            reportedCostCurrency: null
          },
          (record) => records.push(record)
        )
        await plugin.configureContext!(context as AiRequestContext)
        const model = wrapLanguageModel({
          model: compatible(wrap(sseResponse('data: broken\n\n' + sse(chatChunk('billable'))))),
          middleware: context.middlewares
        })
        expect(await collect(model)).toContainEqual(expect.objectContaining({ type: 'finish' }))
        expect(records).toEqual([expect.objectContaining({ usage: expect.objectContaining({ totalTokens: 3 }) })])
      } finally {
        write.mockRestore()
      }
    }
  )

  it('clears on a later headerless response and preserves the ID when no response arrives', async () => {
    const session = newSession()
    const controller = new AbortController()
    const fetch = createUpstreamRequestIdFetch(async (_input, init) => {
      init?.signal?.throwIfAborted()
      return init?.method === 'POST'
        ? new Response(null, { status: 429, headers: { 'x-request-id': 'H1' } })
        : Response.json({})
    }, session)
    controller.abort()
    await expect(fetch(url, { signal: controller.signal })).rejects.toBe(controller.signal.reason)
    expect(cachedId()).toBeUndefined()
    await fetch(url, { method: 'POST' })
    await expect(fetch(url, { signal: controller.signal })).rejects.toBe(controller.signal.reason)
    expect(cachedId()).toBe('H1')
    await fetch(url)
    expect(cachedId()).toBeUndefined()
  })

  it('constructs and writes a chat sink when shared cache reads and writes throw', () => {
    const unavailable = () => {
      throw new Error('cache unavailable')
    }
    const readPrivate = vi.spyOn(cache, 'get').mockImplementation(unavailable)
    const read = vi.spyOn(cache, 'getShared').mockImplementation(unavailable)
    const write = vi.spyOn(cache, 'setShared').mockImplementation(unavailable)
    try {
      expect(() => createChatUpstreamRequestIdSink(messageId).set('wire-id', 1)).not.toThrow()
    } finally {
      readPrivate.mockRestore()
      read.mockRestore()
      write.mockRestore()
    }
  })

  it('ignores both stale response callbacks and stale generations without affecting a sibling', async () => {
    const session = newSession()
    const first = await wrap(Response.json(chatReply), session)(url)
    const second = await wrap(new Response(null, { headers: { 'request-id': 'latest' } }), session)(url)
    await first.text()
    session.clearOnHeaderlessResponse(1)
    expect(second.headers.get('request-id')).toBe('latest')
    expect(cachedId()).toBe('latest')

    const stale = createChatUpstreamRequestIdSink(messageId)
    invalidateUpstreamRequestId('chat', messageId)
    expect(cachedId()).toBeUndefined()
    const siblingKey = upstreamRequestIdCacheKey('chat', 'sibling')
    const sibling = createUpstreamRequestIdSession(createChatUpstreamRequestIdSink('sibling'))
    await Promise.all([
      wrap(new Response(null, { headers: { 'request-id': 'new-generation' } }))(url),
      wrap(new Response(null, { headers: { 'request-id': 'sibling-id' } }), sibling)(url)
    ])
    stale.set('stale', 3)
    stale.clear(4)
    expect(cachedId()).toBe('new-generation')
    expect(cache.getShared(siblingKey)).toBe('sibling-id')
  })
})
