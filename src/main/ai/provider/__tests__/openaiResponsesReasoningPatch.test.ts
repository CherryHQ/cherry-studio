import { createOpenAI } from '@ai-sdk/openai'
import { OpenAIResponsesLanguageModel } from '@ai-sdk/openai/internal'
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { describe, expect, it } from 'vitest'

const prompt: LanguageModelV3CallOptions['prompt'] = [
  { role: 'user', content: [{ type: 'text', text: 'Think before answering.' }] }
]

type ReasoningChunk =
  | { type: 'reasoning-start' | 'reasoning-end'; id: string }
  | { type: 'reasoning-delta'; id: string; delta: string }

function sseResponse(events: unknown[]): Response {
  const body = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

async function collectChunks(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
  const reader = stream.getReader()
  const chunks: LanguageModelV3StreamPart[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
  }
  return chunks
}

function extractReasoningChunks(chunks: LanguageModelV3StreamPart[]): ReasoningChunk[] {
  const reasoningChunks: ReasoningChunk[] = []
  for (const chunk of chunks) {
    switch (chunk.type) {
      case 'reasoning-start':
      case 'reasoning-end':
        reasoningChunks.push({ type: chunk.type, id: chunk.id })
        break
      case 'reasoning-delta':
        reasoningChunks.push({ type: chunk.type, id: chunk.id, delta: chunk.delta })
        break
    }
  }
  return reasoningChunks
}

async function streamReasoningEvents(events: unknown[], useInternal = false): Promise<LanguageModelV3StreamPart[]> {
  const customFetch = async () => sseResponse(events)
  const model = useInternal
    ? new OpenAIResponsesLanguageModel('provider-model', {
        provider: 'openai.responses',
        url: () => 'https://example.com/v1/responses',
        headers: () => ({}),
        fetch: customFetch,
        generateId: () => 'id'
      })
    : createOpenAI({
        apiKey: 'sk-test',
        baseURL: 'https://example.com/v1',
        fetch: customFetch
      }).responses('provider-model')

  const result = await model.doStream({ prompt })
  return collectChunks(result.stream)
}

// Guards patches/@ai-sdk__openai@3.0.149.patch. DeepSeek's Responses API emits
// response.reasoning_text.delta rather than OpenAI's reasoning summary delta event.
describe('patched @ai-sdk/openai Responses model capabilities', () => {
  it('does not send the Codex-only ultra effort to standard OpenAI Astra', async () => {
    let requestBody: { reasoning?: { effort?: string } } = {}
    const model = createOpenAI({
      apiKey: 'sk-test',
      baseURL: 'https://api.openai.com/v1',
      fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        requestBody = JSON.parse(init?.body as string)
        return new Response(
          JSON.stringify({
            id: 'resp_1',
            created_at: 0,
            model: 'gpt-6-astra',
            status: 'completed',
            output: [],
            usage: { input_tokens: 1, output_tokens: 1 }
          }),
          { headers: { 'content-type': 'application/json' } }
        )
      }
    }).responses('gpt-6-astra')

    const result = await model.doGenerate({
      prompt,
      providerOptions: { openai: { reasoningEffort: 'ultra' } }
    })

    expect(requestBody.reasoning?.effort).toBeUndefined()
    expect(result.warnings).toContainEqual(expect.objectContaining({ type: 'unsupported', feature: 'reasoningEffort' }))
  })
})

// Without the patch, the SDK accepts the event as an unknown chunk and silently
// drops the reasoning text before it reaches Cherry Studio's stream pipeline.
describe('patched @ai-sdk/openai Responses reasoning parser', () => {
  it.each([false, true])(
    'drops empty-ciphertext reasoning items without raw content when store is false (useInternal=%s)',
    async (useInternal) => {
      let requestBody: { input: Array<Record<string, unknown>> } | undefined
      const customFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        requestBody = JSON.parse(init?.body as string)
        if (requestBody!.input.some((item) => item.type === 'reasoning' && !Array.isArray(item.content))) {
          return Response.json(
            { error: { message: "Invalid input: item['content'] is not an array" } },
            { status: 400 }
          )
        }
        return Response.json({
          id: 'resp_2',
          created_at: 0,
          model: 'qwen4-35b-a3b',
          status: 'completed',
          output: [],
          usage: { input_tokens: 1, output_tokens: 1 }
        })
      }
      const model = useInternal
        ? new OpenAIResponsesLanguageModel('qwen4-35b-a3b', {
            provider: 'openai.responses',
            url: () => 'https://example.com/v1/responses',
            headers: () => ({}),
            fetch: customFetch,
            generateId: () => 'id'
          })
        : createOpenAI({
            apiKey: 'sk-test',
            baseURL: 'https://example.com/v1',
            fetch: customFetch
          }).responses('qwen4-35b-a3b')

      const result = await model.doGenerate({
        prompt: [
          {
            role: 'assistant',
            content: [
              {
                type: 'reasoning',
                text: '',
                providerOptions: {
                  openai: { itemId: 'rs_31296_0002', rawReasoningContent: false, reasoningEncryptedContent: '' }
                }
              },
              { type: 'text', text: 'Turn 1 answer' }
            ]
          },
          { role: 'user', content: [{ type: 'text', text: 'Turn 2 follow-up' }] }
        ],
        providerOptions: { openai: { store: false } }
      })

      expect(requestBody?.input.filter((item) => item.type === 'reasoning')).toEqual([])
      expect(result.warnings).toContainEqual(
        expect.objectContaining({ type: 'other', message: expect.stringContaining('without encrypted content') })
      )
      expect(requestBody?.input).toContainEqual(
        expect.objectContaining({
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Turn 1 answer' }]
        })
      )
      expect(requestBody?.input).toContainEqual(
        expect.objectContaining({
          role: 'user',
          content: [{ type: 'input_text', text: 'Turn 2 follow-up' }]
        })
      )
    }
  )

  it('omits empty encrypted_content while preserving raw reasoning_text and non-empty ciphertext when store is false', async () => {
    let requestBody: { input: Array<Record<string, unknown>> } | undefined
    const model = createOpenAI({
      apiKey: 'sk-test',
      baseURL: 'https://example.com/v1',
      fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        requestBody = JSON.parse(init?.body as string)
        return Response.json({
          id: 'resp_3',
          created_at: 0,
          model: 'qwen4-35b-a3b',
          status: 'completed',
          output: [],
          usage: { input_tokens: 1, output_tokens: 1 }
        })
      }
    }).responses('qwen4-35b-a3b')

    await model.doGenerate({
      prompt: [
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: 'chain of thought',
              providerOptions: {
                openai: { itemId: 'rs_raw', rawReasoningContent: true, reasoningEncryptedContent: '' }
              }
            },
            {
              type: 'reasoning',
              text: 'brief summary',
              providerOptions: {
                openai: { itemId: 'rs_enc', rawReasoningContent: false, reasoningEncryptedContent: 'enc-real' }
              }
            },
            {
              type: 'reasoning',
              text: '',
              providerOptions: { openai: { rawReasoningContent: false, reasoningEncryptedContent: '' } }
            },
            { type: 'text', text: 'Done' }
          ]
        },
        { role: 'user', content: [{ type: 'text', text: 'Next' }] }
      ],
      providerOptions: { openai: { store: false } }
    })

    const reasoningItems = requestBody!.input.filter((item) => item.type === 'reasoning')
    expect(reasoningItems).toEqual([
      { type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'chain of thought' }] },
      {
        type: 'reasoning',
        id: 'rs_enc',
        encrypted_content: 'enc-real',
        summary: [{ type: 'summary_text', text: 'brief summary' }]
      }
    ])
    expect('encrypted_content' in reasoningItems[0]).toBe(false)
    expect('content' in reasoningItems[1]).toBe(false)
  })

  it.each([{ itemId: 'reasoning-item' }, { reasoningEncryptedContent: 'opaque' }])(
    'replays raw reasoning content when store is false (%j)',
    async (metadata) => {
      let requestBody: any
      const model = createOpenAI({
        apiKey: 'sk-test',
        baseURL: 'https://example.com/v1',
        fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
          requestBody = JSON.parse(init?.body as string)
          return new Response(
            JSON.stringify({
              id: 'resp_1',
              created_at: 0,
              model: 'deepseek-v4-flash',
              status: 'completed',
              output: [],
              usage: { input_tokens: 1, output_tokens: 1 }
            }),
            { headers: { 'content-type': 'application/json' } }
          )
        }
      }).responses('deepseek-v4-flash')

      await model.doGenerate({
        prompt: [
          {
            role: 'assistant',
            content: [
              {
                type: 'reasoning',
                text: 'First step',
                providerOptions: { openai: { ...metadata, rawReasoningContent: true } }
              }
            ]
          },
          { role: 'user', content: [{ type: 'text', text: 'Continue.' }] }
        ],
        providerOptions: { openai: { store: false } }
      })

      expect(requestBody.input).toContainEqual({
        type: 'reasoning',
        summary: [],
        content: [{ type: 'reasoning_text', text: 'First step' }],
        ...(metadata.reasoningEncryptedContent && { encrypted_content: metadata.reasoningEncryptedContent })
      })
    }
  )

  it('starts a reasoning part when response.reasoning_text.delta arrives without an item-added event', async () => {
    const events = [
      { type: 'response.reasoning_text.delta', item_id: 'reasoning-item', delta: 'First ' },
      { type: 'response.reasoning_text.delta', item_id: 'reasoning-item', delta: 'step' },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { type: 'reasoning', id: 'reasoning-item', encrypted_content: null }
      },
      {
        type: 'response.completed',
        response: {
          incomplete_details: null,
          service_tier: null,
          usage: {
            input_tokens: 3,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 2,
            output_tokens_details: { reasoning_tokens: 2 }
          }
        }
      }
    ]
    const body = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`
    const model = createOpenAI({
      apiKey: 'sk-test',
      baseURL: 'https://example.com/v1',
      fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    }).responses('deepseek-v4-flash')

    const result = await model.doStream({ prompt })
    const reader = result.stream.getReader()
    const chunks: LanguageModelV3StreamPart[] = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }

    const reasoningChunks: Array<
      { type: 'reasoning-start' | 'reasoning-end'; id: string } | { type: 'reasoning-delta'; id: string; delta: string }
    > = []
    for (const chunk of chunks) {
      switch (chunk.type) {
        case 'reasoning-start':
        case 'reasoning-end':
          reasoningChunks.push({ type: chunk.type, id: chunk.id })
          break
        case 'reasoning-delta':
          reasoningChunks.push({ type: chunk.type, id: chunk.id, delta: chunk.delta })
          break
      }
    }

    const id = reasoningChunks[0]?.id
    expect(id).toBeTruthy()
    expect(reasoningChunks).toEqual([
      { type: 'reasoning-start', id },
      { type: 'reasoning-delta', id, delta: 'First ' },
      { type: 'reasoning-delta', id, delta: 'step' },
      { type: 'reasoning-end', id }
    ])
    expect(chunks).toContainEqual({
      type: 'reasoning-end',
      id,
      providerMetadata: {
        openai: { itemId: 'reasoning-item', reasoningEncryptedContent: null, rawReasoningContent: true }
      }
    })
  })

  it('defaults omitted summary_index to 0 on response.reasoning_summary_text.delta even with non-zero output_index', async () => {
    const chunks = await streamReasoningEvents([
      {
        type: 'response.output_item.added',
        output_index: 2,
        item: { type: 'reasoning', id: 'rs_provider', encrypted_content: null }
      },
      { type: 'response.reasoning_summary_text.delta', item_id: 'rs_provider', output_index: 2, delta: 'First step' },
      {
        type: 'response.output_item.done',
        output_index: 2,
        item: { type: 'reasoning', id: 'rs_provider', encrypted_content: null }
      },
      {
        type: 'response.completed',
        response: {
          incomplete_details: null,
          service_tier: null,
          usage: {
            input_tokens: 1,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 1,
            output_tokens_details: { reasoning_tokens: 1 }
          }
        }
      }
    ])

    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false)
    expect(extractReasoningChunks(chunks)).toEqual([
      { type: 'reasoning-start', id: 'rs_provider:0' },
      { type: 'reasoning-delta', id: 'rs_provider:0', delta: 'First step' },
      { type: 'reasoning-end', id: 'rs_provider:0' }
    ])
  })

  it('preserves explicit non-zero summary_index on response.reasoning_summary_text.delta', async () => {
    const chunks = await streamReasoningEvents([
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'reasoning', id: 'rs_multi', encrypted_content: null }
      },
      { type: 'response.reasoning_summary_part.added', item_id: 'rs_multi', summary_index: 1 },
      {
        type: 'response.reasoning_summary_text.delta',
        item_id: 'rs_multi',
        summary_index: 1,
        delta: 'Second summary'
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { type: 'reasoning', id: 'rs_multi', encrypted_content: null }
      }
    ])

    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false)
    expect(chunks).toContainEqual(
      expect.objectContaining({ type: 'reasoning-delta', id: 'rs_multi:1', delta: 'Second summary' })
    )
  })

  it('rejects null summary_index on response.reasoning_summary_text.delta', async () => {
    const chunks = await streamReasoningEvents([
      { type: 'response.reasoning_summary_text.delta', item_id: 'rs_bad', summary_index: null, delta: 'Bad' }
    ])

    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(true)
    expect(chunks.some((chunk) => chunk.type === 'reasoning-delta')).toBe(false)
  })

  it('defaults omitted summary_index to 0 through the internal bundle custom providers use', async () => {
    const chunks = await streamReasoningEvents(
      [
        {
          type: 'response.output_item.added',
          output_index: 2,
          item: { type: 'reasoning', id: 'rs_internal', encrypted_content: null }
        },
        {
          type: 'response.reasoning_summary_text.delta',
          item_id: 'rs_internal',
          output_index: 2,
          delta: 'Internal step'
        },
        {
          type: 'response.output_item.done',
          output_index: 2,
          item: { type: 'reasoning', id: 'rs_internal', encrypted_content: null }
        }
      ],
      true
    )

    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false)
    expect(chunks).toContainEqual(
      expect.objectContaining({ type: 'reasoning-delta', id: 'rs_internal:0', delta: 'Internal step' })
    )
  })
})
