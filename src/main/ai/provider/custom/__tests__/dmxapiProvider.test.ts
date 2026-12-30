import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { afterEach, describe, expect, it, vi } from 'vitest'

const ChatCtor = vi.fn()
const EmbCtor = vi.fn()
const TransportCtor = vi.fn()

vi.mock('@ai-sdk/openai-compatible', () => ({
  OpenAICompatibleChatLanguageModel: class {
    provider: string
    constructor(modelId: string, config: { provider: string; headers: () => Record<string, string> }) {
      ChatCtor(modelId, config)
      this.provider = config.provider
    }
  },
  OpenAICompatibleEmbeddingModel: class {
    provider: string
    constructor(modelId: string, config: { provider: string }) {
      EmbCtor(modelId, config)
      this.provider = config.provider
    }
  }
}))

vi.mock('../dmxapi/dmxapiTransport', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    createDmxapiTransport: (settings: { apiKey: string; baseURL?: string }) => {
      TransportCtor(settings)
      return { submit: vi.fn() }
    }
  }
})

import { createDmxapiProvider } from '../dmxapi/dmxapiProvider'

const prompt: LanguageModelV3CallOptions['prompt'] = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]

function chatCompletionResponse(usage: Record<string, unknown>) {
  return Response.json({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 1,
    model: 'gpt-4o',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage
  })
}

function chatCompletionStreamResponse(usage: Record<string, unknown>) {
  const chunks = [
    { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }
  ]
  return new Response(
    chunks
      .map(
        (chunk) =>
          `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o', ...chunk })}\n\n`
      )
      .join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } }
  )
}

async function readFinishUsage(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const reader = stream.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) throw new Error('Expected finish chunk')
    if (value.type === 'finish') return value.usage
  }
}

describe('createDmxapiProvider', () => {
  afterEach(() => {
    ChatCtor.mockReset()
    EmbCtor.mockReset()
    TransportCtor.mockReset()
  })

  it('languageModel uses "dmxapi.chat" with Bearer auth at chat baseURL', () => {
    const provider = createDmxapiProvider({ apiKey: 'sk', baseURL: 'https://www.dmxapi.cn' })
    provider.languageModel('qwen-max')

    const [, config] = ChatCtor.mock.calls[0]
    expect(config.url({ path: '/chat/completions', modelId: 'qwen-max' })).toBe(
      'https://www.dmxapi.cn/chat/completions'
    )
    expect(config.headers()).toMatchObject({ Authorization: 'Bearer sk' })
  })

  it('normalizes OpenAI GPT cache usage for omitted, explicit zero, and contradictory cached_tokens', async () => {
    const fetch: typeof globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(chatCompletionResponse({ prompt_tokens: 100, completion_tokens: 10 }))
      .mockResolvedValueOnce(chatCompletionStreamResponse({ prompt_tokens: 100, completion_tokens: 10 }))
      .mockResolvedValueOnce(
        chatCompletionResponse({
          prompt_tokens: 100,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 0 }
        })
      )
      .mockResolvedValueOnce(
        chatCompletionResponse({
          prompt_tokens: 100,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 120 }
        })
      )

    const model = createDmxapiProvider({ apiKey: 'sk', baseURL: 'https://www.dmxapi.cn', fetch }).languageModel(
      'gpt-4o'
    )

    const genMissing = await model.doGenerate({ prompt })
    expect(genMissing.usage.inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })

    const { stream } = await model.doStream({ prompt })
    expect((await readFinishUsage(stream)).inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })

    const genZero = await model.doGenerate({ prompt })
    expect(genZero.usage.inputTokens).toEqual({
      total: 100,
      noCache: 100,
      cacheRead: 0,
      cacheWrite: undefined
    })

    const genContradictory = await model.doGenerate({ prompt })
    expect(genContradictory.usage.inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })
  })
})
