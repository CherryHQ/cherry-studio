import { createAnthropic } from '@ai-sdk/anthropic'
import { AnthropicMessagesLanguageModel } from '@ai-sdk/anthropic/internal'
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3StreamPart
} from '@ai-sdk/provider'
import { describe, expect, it, vi } from 'vitest'

import { createCherryIn } from '../cherryin-provider'

function captureRequest() {
  type WireBody = {
    model?: string
    stream?: boolean
    messages?: unknown
    contents?: unknown
    tools: {
      name?: string
      strict?: boolean
      function?: { name: string; strict?: boolean }
      input_schema?: unknown
      input_examples?: unknown
      eager_input_streaming?: boolean
      functionDeclarations?: unknown
    }[]
  }
  const requests: { url: string; body: WireBody; headers: Headers }[] = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) })
    return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'captured' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' }
    })
  }
  return { requests, fetch }
}

describe('CherryIN image routing', () => {
  it('uses generateContent with the full Nano Banana 2.1 ID on the default chat endpoint', async () => {
    const { requests, fetch } = captureRequest()
    const provider = createCherryIn({
      apiKey: 'test-key',
      endpointType: 'openai',
      geminiBaseURL: 'https://open.cherryin.ai/v1beta',
      fetch
    })
    const model = provider.imageModel('google/gemini-nano-banana-2.1')
    const prompt = 'A red apple on a white table.'

    await expect(
      model.doGenerate({
        prompt,
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {}
      })
    ).rejects.toMatchObject({ statusCode: 400 })

    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe('https://open.cherryin.ai/v1beta/models/google/gemini-nano-banana-2.1:generateContent')
    expect(requests[0].body.contents).toEqual([{ role: 'user', parts: [{ text: prompt }] }])
  })

  describe('Nano Banana 3 imageConfig', () => {
    const createNanoBanana3 = () => {
      const capture = captureRequest()
      const provider = createCherryIn({
        apiKey: 'test-key',
        endpointType: 'openai',
        geminiBaseURL: 'https://open.cherryin.ai/v1beta',
        fetch: capture.fetch
      })
      return { ...capture, model: provider.imageModel('google/gemini-nano-banana-3') }
    }
    const baseOptions = {
      prompt: 'a banana',
      n: 1,
      size: undefined,
      aspectRatio: undefined,
      seed: undefined,
      files: undefined,
      mask: undefined
    }
    const generationConfigOf = (body: unknown) =>
      (body as { generationConfig: Record<string, unknown> }).generationConfig

    it('forwards 8K, background and svg output from the cherryin bag', async () => {
      const { requests, model } = createNanoBanana3()

      await expect(
        model.doGenerate({
          ...baseOptions,
          aspectRatio: '16:9',
          providerOptions: { cherryin: { imageResolution: '8K', background: 'transparent', outputFormat: 'svg' } }
        })
      ).rejects.toMatchObject({ statusCode: 400 })

      expect(generationConfigOf(requests[0].body)).toEqual(
        expect.objectContaining({
          responseModalities: ['TEXT', 'IMAGE'],
          imageConfig: { aspectRatio: '16:9', imageSize: '8K', background: 'TRANSPARENT', task: 'SVG_LAYERING' }
        })
      )
    })

    it('omits the prompt and aspectRatio for an UPSCALE task', async () => {
      const { requests, model } = createNanoBanana3()

      await expect(
        model.doGenerate({
          ...baseOptions,
          aspectRatio: '1:1',
          files: [{ type: 'file', mediaType: 'image/png', data: 'QkFTRQ==' }],
          providerOptions: {
            google: { imageConfig: { aspectRatio: '1:1', task: 'UPSCALE' } },
            cherryin: { imageResolution: '4K' }
          }
        })
      ).rejects.toMatchObject({ statusCode: 400 })

      expect(requests[0].body.contents).toEqual([
        { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'QkFTRQ==' } }] }
      ])
      expect(generationConfigOf(requests[0].body).imageConfig).toEqual({ imageSize: '4K', task: 'UPSCALE' })
    })
  })
})

function successfulAnthropicFetch(): typeof globalThis.fetch {
  return async (_input, init) => {
    const message = {
      type: 'message',
      id: 'msg_test',
      model: 'claude-fable-5',
      role: 'assistant',
      content: [{ type: 'text', text: 'hello' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 }
    }
    if (!JSON.parse(String(init?.body)).stream) {
      return new Response(JSON.stringify(message), { headers: { 'content-type': 'application/json' } })
    }
    const events = [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' }
    ]
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' }
    })
  }
}

function exampleTool(): LanguageModelV3FunctionTool {
  return {
    type: 'function',
    name: 'lookup',
    description: 'Look up a value',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    inputExamples: [{ input: { query: 'hello' } }]
  }
}

function callOptions(tool = exampleTool()): LanguageModelV3CallOptions {
  return { prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], tools: [tool] }
}

const advancedBeta = 'advanced-tool-use-2025-11-20'

it.each(['none', 'low', 'high', 'xhigh'] as const)(
  'sends Qwen4 Max reasoning selection %s on both CherryIN endpoints',
  async (effort) => {
    const { requests, fetch } = captureRequest()
    const id = 'qwen/qwen4-max'
    const chat = createCherryIn({ apiKey: 'test-key', endpointType: 'openai', fetch })(id)
    const messages = createCherryIn({ apiKey: 'test-key', endpointType: 'anthropic', fetch })(id)
    const prompt = callOptions().prompt
    const chatOptions =
      effort === 'none' ? { enable_thinking: false } : { enable_thinking: true, reasoningEffort: effort }
    const messagesOptions = effort === 'none' ? { thinking: { type: 'disabled' } } : { effort }

    await expect(
      chat.doGenerate({ prompt, maxOutputTokens: 4096, providerOptions: { cherryin: chatOptions } })
    ).rejects.toMatchObject({ statusCode: 400 })
    await expect(
      messages.doGenerate({ prompt, maxOutputTokens: 4096, providerOptions: { anthropic: messagesOptions } })
    ).rejects.toMatchObject({
      statusCode: 400
    })

    expect(new URL(requests[0].url).pathname).toBe('/v1/chat/completions')
    expect(new URL(requests[1].url).pathname).toBe('/v1/messages')
    expect(requests.map(({ body }) => body)).toEqual([
      expect.objectContaining({ max_tokens: 4096 }),
      expect.objectContaining({ max_tokens: 4096 })
    ])
    if (effort === 'none') {
      expect(requests[0].body).toMatchObject({ model: id, enable_thinking: false })
      expect(requests[0].body).not.toHaveProperty('reasoning_effort')
      expect(requests[1].body).toMatchObject({ model: id, thinking: { type: 'disabled' } })
      expect(requests[1].body).not.toHaveProperty('output_config')
    } else {
      expect(requests[0].body).toMatchObject({ model: id, enable_thinking: true, reasoning_effort: effort })
      expect(requests[0].body).not.toHaveProperty('thinking_budget')
      expect(requests[1].body).toMatchObject({ model: id, output_config: { effort } })
      expect(requests[1].body).not.toHaveProperty('thinking')
    }
  }
)

it('caps the explicit Chat Completions output budget when Qwen4 Max reasoning effort is none', async () => {
  const { requests, fetch } = captureRequest()
  const model = createCherryIn({ apiKey: 'test-key', endpointType: 'openai', fetch })('qwen/qwen4-max')
  await expect(
    model.doGenerate({
      prompt: callOptions().prompt,
      providerOptions: { cherryin: { reasoningEffort: 'none', max_completion_tokens: 262_144 } }
    })
  ).rejects.toMatchObject({ statusCode: 400 })

  expect(requests[0].body).toMatchObject({ reasoning_effort: 'none', max_completion_tokens: 131_072 })
})

it.each(['generate', 'stream'] as const)(
  'counts Gemini tool prompt tokens and preserves modality details on %s',
  async (mode) => {
    const payload = {
      candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: {
        promptTokenCount: 30,
        toolUsePromptTokenCount: 12,
        cachedContentTokenCount: 8,
        candidatesTokenCount: 7,
        thoughtsTokenCount: 3,
        totalTokenCount: 52,
        promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 6 }],
        toolUsePromptTokensDetails: [{ modality: 'AUDIO', tokenCount: 4 }],
        candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 5 }]
      }
    }
    const fetch: typeof globalThis.fetch = async (input) => {
      expect(new URL(String(input)).pathname).toBe(
        `/v1beta/models/google/gemini-3.1-flash-lite:${mode === 'generate' ? 'generateContent' : 'streamGenerateContent'}`
      )
      return mode === 'generate'
        ? Response.json(payload)
        : new Response(`data: ${JSON.stringify(payload)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    }
    const model = createCherryIn({ apiKey: 'test-key', endpointType: 'gemini', fetch })('google/gemini-3.1-flash-lite')
    const { prompt } = callOptions()
    const usage = await (async () => {
      if (mode === 'generate') return (await model.doGenerate({ prompt })).usage
      const { stream } = await model.doStream({ prompt })
      for await (const chunk of stream as unknown as AsyncIterable<LanguageModelV3StreamPart>) {
        if (chunk.type === 'finish') return chunk.usage
      }
      return undefined
    })()

    expect(usage).toMatchObject({
      inputTokens: { total: 42, noCache: 34, cacheRead: 8 },
      outputTokens: { total: 10, text: 7, reasoning: 3 },
      raw: payload.usageMetadata
    })
  }
)

it.each(['google/gemini-2.5-flash-image', 'google/gemini-nano-banana-2.1'])(
  'generates images through Gemini for %s',
  async (modelId) => {
    const fetch: typeof globalThis.fetch = async (input, options) => {
      expect(new URL(String(input)).pathname).toBe(`/v1beta/models/${modelId}:generateContent`)
      expect(JSON.parse(String(options?.body)).generationConfig).toMatchObject({ responseModalities: ['IMAGE'] })
      return Response.json({
        candidates: [
          {
            content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } }] },
            finishReason: 'STOP'
          }
        ]
      })
    }
    const provider = createCherryIn({
      apiKey: 'test-key',
      geminiBaseURL: 'https://proxy.example/v1beta/models/',
      fetch
    })
    const model = provider.image(modelId)
    const result = await model.doGenerate({
      prompt: 'Draw a square',
      n: 1,
      size: undefined,
      aspectRatio: undefined,
      seed: undefined,
      files: undefined,
      mask: undefined,
      providerOptions: {}
    })

    expect(result.images).toEqual(['aW1hZ2U='])
  }
)

describe('CherryIN Anthropic thinking display', () => {
  const beta = 'thinking-display-updates-2026-08-18'

  it.each(['anthropic', 'cherryin', 'both'])(
    'summarizes updates from %s without changing shared options',
    async (key) => {
      const { requests, fetch } = captureRequest()
      const settings = { apiKey: 'test-key', fetch }
      const thinking = { type: 'adaptive', display: 'updates', blockBinding: { prefixMismatchBehavior: 'error' } }
      const namespace = { thinking, effort: 'high' }
      const options = {
        ...callOptions(),
        providerOptions: key === 'both' ? { anthropic: namespace, cherryin: namespace } : { [key]: namespace }
      }
      const sonnet = createCherryIn(settings)('anthropic/claude-sonnet-5.5')
      const opus = createCherryIn({ ...settings, endpointType: 'anthropic' })('anthropic/claude-opus-5.5')
      await expect(sonnet.doStream(options)).rejects.toMatchObject({ statusCode: 400 })
      await expect(opus.doGenerate(options)).rejects.toMatchObject({ statusCode: 400 })

      expect(requests).toHaveLength(2)
      for (const { body, headers } of requests) {
        expect.soft(body).toMatchObject({
          thinking: { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'error' } },
          output_config: { effort: 'high' }
        })
        expect(headers.get('anthropic-beta')).toContain('thinking-binding-controls-2026-08-01')
        expect(headers.get('anthropic-beta')).not.toContain(beta)
      }
      expect(thinking.display).toBe('updates')
      if (key === 'anthropic') {
        await expect(createAnthropic(settings)('claude-sonnet-5-5').doStream(options)).rejects.toMatchObject({
          statusCode: 400
        })
        expect(requests[2].body).toHaveProperty('thinking.display', 'updates')
        expect(requests[2].headers.get('anthropic-beta')).toContain(beta)
      }
    }
  )

  it.each([
    [
      { type: 'adaptive', display: 'summarized' },
      { type: 'adaptive', display: 'summarized' }
    ],
    [
      { type: 'adaptive', display: 'omitted' },
      { type: 'adaptive', display: 'omitted' }
    ],
    [
      { type: 'enabled', budgetTokens: 4000 },
      { type: 'enabled', budget_tokens: 4000 }
    ],
    [{ type: 'disabled' }, { type: 'disabled' }],
    [{ type: 'between_tools' }, { type: 'between_tools' }]
  ] as const)('preserves supported thinking %j', async (thinking, expected) => {
    const { requests, fetch } = captureRequest()
    const model = createCherryIn({ apiKey: 'test-key', fetch })('anthropic/claude-sonnet-5.5')
    const options = { prompt: [], providerOptions: { anthropic: { thinking } } }
    const spy = vi.spyOn(AnthropicMessagesLanguageModel.prototype, 'doGenerate')
    try {
      await expect(model.doGenerate(options)).rejects.toMatchObject({ statusCode: 400 })
      expect(spy.mock.calls[0][0]).toBe(options)
      expect(requests[0].body).toHaveProperty('thinking', expected)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('CherryIN Anthropic tool streaming', () => {
  it.each(['anthropic/claude-sonnet-4.5', 'claude-sonnet-4-5-20250929'])(
    'omits default and explicitly enabled eager streaming for %s',
    async (modelId) => {
      const { requests, fetch } = captureRequest()
      const model = createCherryIn({ apiKey: 'test-key', endpointType: 'anthropic', fetch })(modelId)
      const tool = exampleTool()
      const optedIn = { ...tool, name: 'opted_in', providerOptions: { anthropic: { eagerInputStreaming: true } } }
      const options = {
        ...callOptions(),
        tools: [tool, optedIn],
        providerOptions: { anthropic: { toolStreaming: true }, cherryin: { toolStreaming: true } }
      }
      await expect(model.doStream(options)).rejects.toThrow()
      await expect(model.doGenerate(options)).rejects.toThrow()

      expect(requests.map(({ body }) => body.tools.map(({ eager_input_streaming }) => eager_input_streaming))).toEqual([
        [undefined, undefined],
        [undefined, undefined]
      ])
      expect(requests[0].body.tools[1].input_schema).toMatchObject(tool.inputSchema)
      expect(optedIn.providerOptions.anthropic.eagerInputStreaming).toBe(true)
    }
  )

  it('preserves eager streaming for another Sonnet version', async () => {
    const { requests, fetch } = captureRequest()
    const model = createCherryIn({ apiKey: 'test-key', fetch })('anthropic/claude-sonnet-4.6')
    await expect(model.doStream(callOptions())).rejects.toThrow()
    expect(requests[0].body.tools[0].eager_input_streaming).toBe(true)
  })
})

describe('CherryIN Anthropic tool input examples', () => {
  it('omits unsupported Anthropic tool fields while preserving schema and metadata', async () => {
    const { requests, fetch } = captureRequest()
    const tool = exampleTool()
    tool.strict = true
    tool.providerOptions = {
      anthropic: { cacheControl: { type: 'ephemeral' }, deferLoading: true, allowedCallers: ['direct'] }
    }
    const model = createCherryIn({ apiKey: 'test-key', endpointType: 'anthropic', fetch })('claude-haiku-5.5')
    await expect(model.doGenerate(callOptions(tool))).rejects.toMatchObject({ statusCode: 400 })
    expect(requests).toHaveLength(1)
    expect(requests[0].body.model).toBe('claude-haiku-5.5')
    expect(requests[0].body.tools).toEqual([
      {
        name: 'lookup',
        description: 'Look up a value',
        input_schema: { ...tool.inputSchema, additionalProperties: false },
        cache_control: { type: 'ephemeral' },
        defer_loading: true,
        allowed_callers: ['direct']
      }
    ])
    expect(requests[0].body.tools[0]).not.toHaveProperty('strict')
    expect(requests[0].body.tools[0]).not.toHaveProperty('input_examples')
    expect(requests[0].headers.get('anthropic-beta')?.split(',')).toContain(advancedBeta)
  })

  it('omits examples when the model id automatically routes to Anthropic', async () => {
    const { requests, fetch } = captureRequest()
    await expect(
      createCherryIn({ apiKey: 'test-key', fetch })('anthropic/claude-haiku-5.5').doGenerate(callOptions())
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(requests).toHaveLength(1)
    expect(new URL(requests[0].url).pathname).toBe('/v1/messages')
    expect(requests[0].body.model).toBe('anthropic/claude-haiku-5.5')
    expect(requests[0].body.tools[0].name).toBe('lookup')
    expect(requests[0].body.tools[0]).not.toHaveProperty('input_examples')
  })

  it('omits empty inputExamples arrays', async () => {
    const { requests, fetch } = captureRequest()
    const tool = exampleTool()
    tool.inputExamples = []
    await expect(
      createCherryIn({ apiKey: 'test-key', endpointType: 'anthropic', fetch })('claude-haiku-5.5').doGenerate(
        callOptions(tool)
      )
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(requests[0].body.tools).toEqual([
      {
        name: 'lookup',
        description: 'Look up a value',
        input_schema: { ...tool.inputSchema, additionalProperties: false }
      }
    ])
    expect(requests[0].headers.get('anthropic-beta') ?? '').not.toContain(advancedBeta)
  })

  it.each(['openai', 'gemini'] as const)('preserves requests on explicit %s endpoints', async (endpointType) => {
    const { requests, fetch } = captureRequest()
    const modelId = endpointType === 'openai' ? 'gpt-5' : 'gemini-3.5-flash'
    await expect(
      createCherryIn({ apiKey: 'test-key', endpointType, fetch })(modelId).doGenerate(callOptions())
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(requests).toHaveLength(1)
    const { body, url } = requests[0]
    if (endpointType === 'openai') {
      expect(new URL(url).pathname).toBe('/v1/chat/completions')
      expect(body.model).toBe('gpt-5')
      expect(body.messages).toEqual([{ role: 'user', content: 'hello' }])
      expect(body.tools).toEqual([
        {
          type: 'function',
          function: {
            name: 'lookup',
            description: 'Look up a value',
            parameters: exampleTool().inputSchema
          }
        }
      ])
    } else {
      expect(new URL(url).pathname).toBe('/v1beta/models/gemini-3.5-flash:generateContent')
      expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'hello' }] }])
      expect(body.tools[0].functionDeclarations).toEqual([
        {
          name: 'lookup',
          description: 'Look up a value',
          parameters: exampleTool().inputSchema
        }
      ])
    }
  })

  it('preserves caller options and references while copying only tools with examples', async () => {
    const { requests, fetch } = captureRequest()
    const tool = exampleTool()
    tool.providerOptions = { anthropic: { cacheControl: { type: 'ephemeral' } } }
    const clean = { ...exampleTool(), name: 'clean' }
    delete clean.inputExamples
    const options = callOptions(tool)
    options.tools!.push(clean)
    options.providerOptions = { anthropic: { thinking: { type: 'disabled' } } }
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const before = structuredClone(options)
    const tools = options.tools
    const spy = vi.spyOn(AnthropicMessagesLanguageModel.prototype, 'doGenerate')
    try {
      await expect(
        createCherryIn({ apiKey: 'test-key', endpointType: 'anthropic', fetch })('claude-haiku-5.5').doGenerate(options)
      ).rejects.toMatchObject({ statusCode: 400 })
      const forwarded = spy.mock.calls[0][0]
      expect(forwarded).not.toBe(options)
      expect(forwarded.tools).not.toBe(tools)
      expect(forwarded.tools![0]).not.toBe(tool)
      expect(forwarded.tools![1]).toBe(clean)
      expect(forwarded.tools![0]).not.toHaveProperty('inputExamples')
      expect((forwarded.tools![0] as LanguageModelV3FunctionTool).inputSchema).toBe(tool.inputSchema)
      expect((forwarded.tools![0] as LanguageModelV3FunctionTool).providerOptions).toBe(tool.providerOptions)
      expect(forwarded.providerOptions).toBe(options.providerOptions)
      expect(options).toEqual(before)
      expect(options.tools).toBe(tools)
      expect(options.tools![0]).toBe(tool)
      expect(requests[0].body.tools.map((entry) => entry.name)).toEqual(['lookup', 'clean'])
    } finally {
      spy.mockRestore()
    }
  })

  it.each([undefined, []])('forwards unchanged options when tools have no examples: %s', async (tools) => {
    const { requests, fetch } = captureRequest()
    const options: LanguageModelV3CallOptions = { prompt: [], tools }
    const spy = vi.spyOn(AnthropicMessagesLanguageModel.prototype, 'doGenerate')
    try {
      await expect(
        createCherryIn({ apiKey: 'test-key', endpointType: 'anthropic', fetch })('claude-haiku-5.5').doGenerate(options)
      ).rejects.toMatchObject({ statusCode: 400 })
      expect(spy.mock.calls[0][0]).toBe(options)
      expect(requests[0].body.model).toBe('claude-haiku-5.5')
      expect(requests[0].body).not.toHaveProperty('tools')
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps shared examples available for a subsequent official Anthropic call', async () => {
    const { requests, fetch } = captureRequest()
    const options = callOptions()
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const before = structuredClone(options)
    await expect(
      createCherryIn({ apiKey: 'test-key', endpointType: 'anthropic', fetch })('claude-haiku-5.5').doGenerate(options)
    ).rejects.toMatchObject({ statusCode: 400 })
    await expect(
      createAnthropic({ apiKey: 'test-key', fetch })('claude-haiku-5.5').doGenerate(options)
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(requests).toHaveLength(2)
    expect(requests[0].body.tools[0]).not.toHaveProperty('input_examples')
    expect(requests[1].body.tools[0].input_examples).toEqual([{ query: 'hello' }])
    expect(requests[1].headers.get('anthropic-beta')?.split(',')).toContain(advancedBeta)
    expect(options).toEqual(before)
  })

  it('preserves provider tools mixed with function tools', async () => {
    const { requests, fetch } = captureRequest()
    const providerTool = {
      type: 'provider',
      id: 'anthropic.web_search_20250305',
      name: 'web_search',
      args: { maxUses: 2 }
    } as const
    const options = callOptions()
    options.tools!.push(providerTool)
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const before = structuredClone(options)
    const spy = vi.spyOn(AnthropicMessagesLanguageModel.prototype, 'doGenerate')
    try {
      await expect(
        createCherryIn({ apiKey: 'test-key', endpointType: 'anthropic', fetch })('claude-haiku-5.5').doGenerate(options)
      ).rejects.toMatchObject({ statusCode: 400 })
      expect(spy.mock.calls[0][0].tools![1]).toBe(providerTool)
      expect(requests[0].body.tools[0]).not.toHaveProperty('input_examples')
      expect(requests[0].body.tools[1]).toEqual({ type: 'web_search_20250305', name: 'web_search', max_uses: 2 })
      expect(options).toEqual(before)
    } finally {
      spy.mockRestore()
    }
  })

  it('preserves business schema properties named input_examples and inputExamples', async () => {
    const { requests, fetch } = captureRequest()
    const tool = exampleTool()
    tool.inputSchema = {
      type: 'object',
      properties: {
        input_examples: { type: 'string' },
        inputExamples: { type: 'array', items: { type: 'string' } }
      }
    }
    await expect(
      createCherryIn({ apiKey: 'test-key', endpointType: 'anthropic', fetch })('claude-haiku-5.5').doGenerate(
        callOptions(tool)
      )
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(requests[0].body.tools[0].input_schema).toEqual({ ...tool.inputSchema, additionalProperties: false })
    expect(requests[0].body.tools[0]).not.toHaveProperty('input_examples')
  })

  it('omits examples on doStream requests', async () => {
    const { requests, fetch } = captureRequest()
    await expect(
      createCherryIn({ apiKey: 'test-key', endpointType: 'anthropic', fetch })('claude-haiku-5.5').doStream(
        callOptions()
      )
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(requests[0].body.stream).toBe(true)
    expect(requests[0].body.tools[0].name).toBe('lookup')
    expect(requests[0].body.tools[0]).not.toHaveProperty('input_examples')
  })

  it.each([false, true])('removes example-only beta while preserving explicit headers: %s', async (explicit) => {
    const { requests, fetch } = captureRequest()
    await expect(
      createCherryIn({
        apiKey: 'test-key',
        endpointType: 'anthropic',
        fetch,
        headers: explicit ? { 'anthropic-beta': `${advancedBeta},interleaved-thinking-2025-05-14` } : undefined
      })('claude-haiku-5.5').doGenerate(callOptions())
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(requests[0].body.tools[0]).not.toHaveProperty('input_examples')
    const betas = requests[0].headers.get('anthropic-beta')?.split(',') ?? []
    if (explicit) {
      expect(betas).toContain(advancedBeta)
      expect(betas).toContain('interleaved-thinking-2025-05-14')
    } else {
      expect(betas).not.toContain(advancedBeta)
    }
  })
})

describe('CherryIN Anthropic strict tools', () => {
  it.each(['doGenerate', 'doStream'] as const)(
    'reports unsupported strict when a tool declares one (%s)',
    async (method) => {
      const model = createCherryIn({
        apiKey: 'test-key',
        endpointType: 'anthropic',
        fetch: successfulAnthropicFetch()
      })('claude-fable-5')
      for (const strict of [true, false, undefined]) {
        const tool = exampleTool()
        delete tool.inputExamples
        if (strict !== undefined) tool.strict = strict
        let warnings
        if (method === 'doGenerate') {
          const result = await model.doGenerate(callOptions(tool))
          expect(result.content).toContainEqual({ type: 'text', text: 'hello' })
          expect(result.finishReason.unified).toBe('stop')
          warnings = result.warnings
        } else {
          const { stream } = await model.doStream(callOptions(tool))
          const reader = stream.getReader()
          const chunks: LanguageModelV3StreamPart[] = []
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(value)
          }
          expect(chunks.filter((chunk) => chunk.type === 'error')).toEqual([])
          expect(chunks).toContainEqual({ type: 'text-delta', id: '0', delta: 'hello' })
          expect(chunks).toContainEqual(
            expect.objectContaining({ type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' } })
          )
          const start = chunks.find((chunk) => chunk.type === 'stream-start')
          expect(start).toBeDefined()
          warnings = start!.warnings
        }
        if (strict === undefined) expect(warnings).not.toContainEqual(expect.objectContaining({ feature: 'strict' }))
        else expect(warnings).toContainEqual(expect.objectContaining({ type: 'unsupported', feature: 'strict' }))
      }
    }
  )

  it.each(
    [true, false].flatMap((strict) =>
      (['doGenerate', 'doStream'] as const).flatMap((method) =>
        (['explicit', 'automatic'] as const).map((route) => ({ strict, method, route }))
      )
    )
  )('omits explicit strict without inputExamples ($strict, $method, $route)', async ({ strict, method, route }) => {
    const { requests, fetch } = captureRequest()
    const tool = exampleTool()
    delete tool.inputExamples
    tool.strict = strict
    const modelId = route === 'explicit' ? 'claude-fable-5' : 'anthropic/claude-fable-5'
    const model = createCherryIn({
      apiKey: 'test-key',
      fetch,
      ...(route === 'explicit' ? { endpointType: 'anthropic' } : {})
    })(modelId)

    await expect(model[method](callOptions(tool))).rejects.toMatchObject({ statusCode: 400 })

    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe('https://open.cherryin.net/v1/messages')
    expect(requests[0].body.model).toBe(modelId)
    expect(requests[0].body.tools[0].name).toBe('lookup')
    expect(requests[0].body.tools[0]).not.toHaveProperty('strict')
    expect(requests[0].body.tools[0].input_schema).toMatchObject(tool.inputSchema)
    if (method === 'doStream') expect(requests[0].body.stream).toBe(true)
  })

  it.each(['doGenerate', 'doStream'] as const)('keeps tools without strict free of strict (%s)', async (method) => {
    const { requests, fetch } = captureRequest()
    const tool = exampleTool()
    delete tool.inputExamples
    await expect(
      createCherryIn({ apiKey: 'test-key', endpointType: 'anthropic', fetch })('claude-fable-5')[method](
        callOptions(tool)
      )
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(requests[0].body.tools[0].name).toBe('lookup')
    expect(requests[0].body.tools[0]).not.toHaveProperty('strict')
  })

  it('preserves a business schema property named strict', async () => {
    const { requests, fetch } = captureRequest()
    const tool = exampleTool()
    tool.strict = true
    tool.inputSchema = { type: 'object', properties: { strict: { type: 'string' } } }
    await expect(
      createCherryIn({ apiKey: 'test-key', endpointType: 'anthropic', fetch })('claude-fable-5').doGenerate(
        callOptions(tool)
      )
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(requests[0].body.tools[0].input_schema).toMatchObject({ properties: { strict: { type: 'string' } } })
    expect(requests[0].body.tools[0]).not.toHaveProperty('strict')
  })

  it('keeps shared strict tools reusable with official Anthropic', async () => {
    const { requests, fetch } = captureRequest()
    const tool = exampleTool()
    delete tool.inputExamples
    tool.strict = true
    const options = callOptions(tool)
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const before = structuredClone(options)
    await expect(
      createCherryIn({ apiKey: 'test-key', endpointType: 'anthropic', fetch })('claude-fable-5').doGenerate(options)
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(options).toEqual(before)
    await expect(
      createAnthropic({ apiKey: 'test-key', fetch })('claude-fable-5').doGenerate(options)
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(requests).toHaveLength(2)
    expect(requests[0].body.tools[0]).not.toHaveProperty('strict')
    expect(requests[1].body.tools[0].strict).toBe(true)
    expect(options).toEqual(before)
    expect(options.tools![0]).toBe(tool)
  })

  it.each(
    (['openai', 'openai-response'] as const).flatMap((endpoint) =>
      [true, false].map((strict) => ({ endpoint, strict }))
    )
  )('preserves explicit strict on CherryIN $endpoint tools ($strict)', async ({ endpoint, strict }) => {
    const { requests, fetch } = captureRequest()
    const tool = exampleTool()
    tool.strict = strict
    await expect(
      createCherryIn({ apiKey: 'test-key', endpointType: endpoint, fetch })('gpt-5').doGenerate(callOptions(tool))
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(requests).toHaveLength(1)
    if (endpoint === 'openai') {
      expect(new URL(requests[0].url).pathname).toBe('/v1/chat/completions')
      expect(requests[0].body.tools[0].function).toMatchObject({ name: 'lookup', strict })
    } else {
      expect(new URL(requests[0].url).pathname).toBe('/v1/responses')
      expect(requests[0].body.tools[0]).toMatchObject({ name: 'lookup', strict })
    }
  })
})

describe('CherryIN Gemini parallel tool call IDs', () => {
  const geminiParallelResponse = {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [
            { functionCall: { name: 'get_weather', args: { city: 'Tokyo' } } },
            { functionCall: { name: 'get_time', args: { tz: 'Asia/Tokyo' } } }
          ]
        },
        finishReason: 'STOP'
      }
    ],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 12, totalTokenCount: 22 }
  }

  const promptOptions: LanguageModelV3CallOptions = {
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'Check weather and time in Tokyo' }] }],
    tools: [
      {
        type: 'function',
        name: 'get_weather',
        inputSchema: { type: 'object', properties: { city: { type: 'string' } } }
      },
      {
        type: 'function',
        name: 'get_time',
        inputSchema: { type: 'object', properties: { tz: { type: 'string' } } }
      }
    ]
  }

  it('assigns distinct toolCallIds to parallel Gemini functionCall parts in doGenerate', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_734_000_000_000)
    try {
      const fetch: typeof globalThis.fetch = async () =>
        new Response(JSON.stringify(geminiParallelResponse), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      const model = createCherryIn({ apiKey: 'test-key', fetch })('google/gemini-2.5-pro')
      const result = await model.doGenerate(promptOptions)

      const toolCalls = result.content.filter((part) => part.type === 'tool-call')
      expect(toolCalls).toHaveLength(2)
      expect(toolCalls.map((call) => call.toolName)).toEqual(['get_weather', 'get_time'])
      const ids = toolCalls.map((call) => call.toolCallId)
      expect(new Set(ids).size).toBe(2)
      for (const id of ids) {
        expect(id).toMatch(/^cherryin-[A-Za-z0-9]+$/)
      }
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('assigns distinct toolCallIds to parallel Gemini functionCall parts in doStream', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_734_000_000_000)
    try {
      const ssePayload = `data: ${JSON.stringify(geminiParallelResponse)}\n\n`
      const fetch: typeof globalThis.fetch = async () =>
        new Response(ssePayload, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        })
      const model = createCherryIn({ apiKey: 'test-key', fetch })('google/gemini-2.5-pro')
      const { stream } = await model.doStream(promptOptions)

      const parts: LanguageModelV3StreamPart[] = []
      const reader = stream.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        parts.push(value)
      }

      const toolCalls = parts.filter((part) => part.type === 'tool-call')
      expect(toolCalls).toHaveLength(2)
      expect(toolCalls.map((call) => call.toolName)).toEqual(['get_weather', 'get_time'])
      const ids = toolCalls.map((call) => call.toolCallId)
      expect(new Set(ids).size).toBe(2)
      for (const id of ids) {
        expect(id).toMatch(/^cherryin-[A-Za-z0-9]+$/)
      }
    } finally {
      nowSpy.mockRestore()
    }
  })
})
