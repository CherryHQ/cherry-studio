import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModelV3FunctionTool } from '@ai-sdk/provider'
import type { MessageCreateParams } from '@anthropic-ai/sdk/resources/messages'
import { APICallError, asSchema, streamText, type ToolSet, type UIMessageChunk } from 'ai'
import { Semaphore } from 'async-mutex'
import { status } from 'elysia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createCherryIn } from '@cherrystudio/ai-sdk-provider'
import type { StreamDoneResult, StreamListener } from '@main/ai/streamManager/types'
import type { CallOverrides } from '@main/ai/types'
import { serializeError } from '@main/ai/utils/serializeError'
import type { CherryUIMessage } from '@shared/data/types/message'
import { createUniqueModelId, ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'

/**
 * Exercises the streaming path of `processMessage`: the `ReadableStream` wiring,
 * the `SseListener` push → adapter/formatter → SSE-frame flow, terminal close,
 * startup commitment, and `signal`-driven abort. The AiStreamManager, provider
 * lookup, and adapter factories are stubbed; the real listener/stream glue runs.
 */

const {
  mockStreamPrompt,
  mockAbort,
  mockGetProvider,
  mockListModels,
  mockResolveAgentSessionUsage,
  mockIsInternalAgentRequest,
  mockToUIMessages,
  mockToAiSdkTools,
  mockExtractStreamOptions,
  mockExtractProviderOptions,
  mockLoggerWarn,
  captured
} = vi.hoisted(() => ({
  mockStreamPrompt: vi.fn(),
  mockAbort: vi.fn(),
  mockGetProvider: vi.fn(),
  mockListModels: vi.fn(),
  mockResolveAgentSessionUsage: vi.fn(),
  mockIsInternalAgentRequest: vi.fn(),
  mockToUIMessages: vi.fn<(params: MessageCreateParams) => CherryUIMessage[]>(),
  mockToAiSdkTools: vi.fn<(params: MessageCreateParams, endpoint?: EndpointType) => ToolSet | undefined>(
    () => undefined
  ),
  mockExtractStreamOptions: vi.fn(() => ({})),
  mockExtractProviderOptions: vi.fn<
    (provider: unknown, model: unknown, params: MessageCreateParams, maxOutputTokens?: number) => undefined
  >(() => undefined),
  mockLoggerWarn: vi.fn(),
  captured: { listener: undefined as StreamListener | undefined }
}))

vi.mock('@application', () => ({
  application: {
    get: vi.fn((name: string) =>
      name === 'AiStreamManager'
        ? { streamPrompt: mockStreamPrompt, abort: mockAbort }
        : name === 'ApiGatewayService'
          ? {
              resolveAgentSessionUsage: mockResolveAgentSessionUsage,
              isInternalRequest: (headers: Headers) => mockIsInternalAgentRequest(headers),
              getAgentSessionId: (headers: Headers) => headers.get('x-cherry-agent-session-id') ?? undefined,
              getCredentialScope: () => undefined
            }
          : undefined
    )
  }
}))

vi.mock('@main/utils/appEdition', () => ({ getAppEdition: () => 'global' }))

vi.mock('@data/services/ProviderService', () => ({
  providerService: { getByProviderId: mockGetProvider }
}))

vi.mock('@data/services/ModelService', () => ({
  modelService: { list: mockListModels }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: vi.fn(() => ({ debug: vi.fn(), silly: vi.fn(), info: vi.fn(), warn: mockLoggerWarn, error: vi.fn() }))
  }
}))

// Deterministic converter + adapter + formatter so frame output is predictable.
vi.mock('../adapters', () => ({
  MessageConverterFactory: {
    create: () => ({
      toUIMessages: mockToUIMessages,
      toAiSdkTools: mockToAiSdkTools,
      extractStreamOptions: mockExtractStreamOptions,
      extractProviderOptions: mockExtractProviderOptions
    })
  },
  StreamAdapterFactory: {
    createAdapter: vi.fn(() => ({
      getMessageId: () => 'gateway-response',
      transformChunk: (chunk: UIMessageChunk) => {
        if (chunk.type === 'tool-input-error') throw new Error(chunk.errorText)
        return [chunk]
      },
      transformChunkWithOpening: (chunk: UIMessageChunk) => {
        if (chunk.type === 'tool-input-error') throw new Error(chunk.errorText)
        return { opening: [], events: [chunk] }
      },
      finalizeEvents: () => [],
      buildNonStreamingResponse: () => ({ done: true })
    })),
    getFormatter: vi.fn(() => ({
      formatEvent: (event: unknown) => `data: ${JSON.stringify(event)}\n\n`,
      formatDone: () => 'data: [DONE]\n\n'
    }))
  }
}))

import { StreamAdapterFactory, type OutputFormat } from '../adapters'
import { AnthropicMessageConverter } from '../adapters/converters/AnthropicMessageConverter'
import { OpenAiResponsesMessageConverter } from '../adapters/converters/OpenAiResponsesMessageConverter'
import { StreamAdapterFactory as RealStreamAdapterFactory } from '../adapters/factory/StreamAdapterFactory'
import { gatewayErrorHandler } from '../errors'
import { processMessage } from '../proxyStream'
import { AGENT_CONTINUATION_TEXT } from '../utils/agentContinuation'

function convertMockAnthropicMessages(params: MessageCreateParams): CherryUIMessage[] {
  const messages: CherryUIMessage[] = []

  params.messages.forEach((message, index) => {
    const parts: CherryUIMessage['parts'] = []
    if (typeof message.content === 'string') {
      if (message.content.length > 0) {
        parts.push({ type: 'text', text: message.content })
      }
    } else {
      for (const block of message.content) {
        if (block.type === 'text') {
          parts.push({ type: 'text', text: block.text })
        } else if (block.type === 'thinking') {
          parts.push({ type: 'reasoning', text: block.thinking })
        } else if (block.type === 'redacted_thinking') {
          parts.push({ type: 'reasoning', text: block.data })
        } else if (block.type === 'tool_use') {
          parts.push({
            type: 'dynamic-tool',
            toolName: block.name,
            toolCallId: block.id,
            state: 'input-available',
            input: block.input
          })
        }
      }
    }

    if (parts.length > 0) {
      messages.push({ id: `converted-${index}`, role: message.role, parts })
    }
  })

  return messages
}

beforeEach(() => {
  vi.clearAllMocks()
  captured.listener = undefined
  mockGetProvider.mockReturnValue({ id: 'openai', name: 'OpenAI', isEnabled: true })
  mockListModels.mockReturnValue([
    {
      id: createUniqueModelId('openai', 'gpt-4'),
      providerId: 'openai',
      apiModelId: 'gpt-4',
      capabilities: []
    }
  ])
  mockStreamPrompt.mockImplementation((opts: { listener: StreamListener }) => {
    captured.listener = opts.listener
  })
  mockResolveAgentSessionUsage.mockReturnValue(undefined)
  mockIsInternalAgentRequest.mockReturnValue(false)
  mockToUIMessages.mockImplementation(convertMockAnthropicMessages)
})

async function readAll(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return ''
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  return out
}

async function startStreaming(signal?: AbortSignal, release?: () => void) {
  const response = processMessage(
    {
      params: { model: 'openai:gpt-4', stream: true, messages: [] },
      inputFormat: 'openai',
      outputFormat: 'openai',
      signal
    },
    release
  )
  await vi.waitFor(() => expect(captured.listener).toBeDefined())
  return { response, listener: captured.listener! }
}

function commit(listener: StreamListener): void {
  listener.onChunk({ type: 'text-delta', id: 't1', delta: 'hello' } as any)
}

function useGatewayModel(
  apiModelId: string,
  endpointType: EndpointType = ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  providerId = 'aihubmix'
): void {
  mockGetProvider.mockReturnValue({ id: providerId, name: providerId, isEnabled: true })
  mockListModels.mockReturnValue([
    {
      id: createUniqueModelId(providerId, apiModelId),
      providerId,
      apiModelId,
      capabilities: [],
      endpointTypes: [endpointType]
    }
  ])
}

function createAnthropicParams(
  apiModelId: string,
  messages: MessageCreateParams['messages'],
  streaming = true,
  providerId = 'aihubmix'
): MessageCreateParams {
  return {
    model: `${providerId}:${apiModelId}`,
    max_tokens: 1024,
    messages,
    stream: streaming
  }
}

async function processAndCaptureStreamMessages(
  params: MessageCreateParams,
  inputFormat: 'anthropic' | 'openai' = 'anthropic'
): Promise<CherryUIMessage[]> {
  const response = processMessage({
    params,
    inputFormat,
    outputFormat: 'anthropic',
    requestHeaders: new Headers({ 'x-api-key': 'internal-agent-key' })
  })
  await vi.waitFor(() => expect(mockToUIMessages).toHaveBeenCalled())
  await vi.waitFor(() => expect(captured.listener).toBeDefined())

  if (params.stream === true) {
    commit(captured.listener!)
  }
  await captured.listener!.onDone({} as any)
  await response

  return mockStreamPrompt.mock.calls[0][0].messages as CherryUIMessage[]
}

describe('Anthropic structured output on Responses', () => {
  const outputSchema = (closed: boolean) => ({
    type: 'object',
    properties: { answer: { type: 'string' } },
    required: ['answer'],
    ...(closed && { additionalProperties: false })
  })

  it.each(
    ['openai', 'cherryin'].flatMap((provider) =>
      [true, false].flatMap((stream) => [false, true].map((closed) => ({ provider, stream, closed })))
    )
  )('$provider stream=$stream closed=$closed', async ({ provider, stream, closed }) => {
    const modelId = provider === 'openai' ? 'gpt-6.2-astra' : 'openai/gpt-6.2-astra'
    useGatewayModel(modelId, ENDPOINT_TYPE.OPENAI_RESPONSES, provider)
    const params = createAnthropicParams(modelId, [{ role: 'user', content: 'Answer ok' }], stream, provider)
    params.output_config = { format: { type: 'json_schema', schema: outputSchema(closed) } }
    params.tools = [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }]
    const converter = new AnthropicMessageConverter()
    mockExtractStreamOptions.mockImplementationOnce(() => converter.extractStreamOptions(params))
    mockToAiSdkTools.mockImplementationOnce((input, endpoint) => converter.toAiSdkTools(input, endpoint))
    vi.mocked(StreamAdapterFactory.createAdapter).mockImplementationOnce(
      RealStreamAdapterFactory.createAdapter.bind(RealStreamAdapterFactory)
    )
    vi.mocked(StreamAdapterFactory.getFormatter).mockImplementationOnce(
      RealStreamAdapterFactory.getFormatter.bind(RealStreamAdapterFactory)
    )

    const pending = processMessage({ params, inputFormat: 'anthropic', outputFormat: 'anthropic' })
    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const listener = captured.listener!
    const overrides: CallOverrides = mockStreamPrompt.mock.calls[0][0].callOverrides
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      const format = JSON.parse(String(init?.body)).text.format
      if (format.strict && hasOpenObject(format.schema)) {
        return Response.json(
          {
            error: {
              type: 'invalid_request_error',
              message:
                "Invalid schema for response_format 'response': In context=(), 'additionalProperties' is required to be supplied and to be false."
            }
          },
          { status: 400 }
        )
      }
      const text = '{"answer":"ok"}'
      const item = {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text, annotations: [] }]
      }
      const events = [
        { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
        { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
        { type: 'response.output_item.done', output_index: 0, item },
        {
          type: 'response.completed',
          response: {
            id: 'resp_1',
            object: 'response',
            created_at: 1,
            model: modelId,
            status: 'completed',
            output: [item],
            usage: { input_tokens: 10, output_tokens: 5 }
          }
        }
      ]
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' }
      })
    })
    const settings = { apiKey: 'test-key', baseURL: 'https://capture.example/v1', fetch }
    const model = (provider === 'openai' ? createOpenAI(settings) : createCherryIn(settings)).responses(modelId)
    const result = streamText({ ...overrides, model, prompt: 'Answer ok', maxRetries: 0 })
    for await (const chunk of result.toUIMessageStream()) {
      if (chunk.type === 'error') throw new Error(chunk.errorText)
      listener.onChunk(chunk)
    }
    await listener.onDone({} as StreamDoneResult)
    const [url, init] = fetch.mock.calls[0]
    expect(String(url)).toBe('https://capture.example/v1/responses')
    const body = JSON.parse(String(init?.body))
    expect(body.text.format).toEqual({
      type: 'json_schema',
      name: 'response',
      schema: outputSchema(closed),
      strict: closed
    })
    expect(body.tools).toMatchObject([{ name: 'lookup', strict: false }])
    const response = await pending
    expect(response.status).toBe(200)
    const raw = await response.text()
    const output = stream
      ? raw
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => JSON.parse(line.slice(6)).delta?.text)
          .join('')
      : JSON.parse(raw).content[0].text
    expect(JSON.parse(output)).toEqual({ answer: 'ok' })
  })
})

function hasOpenObject(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  if (
    'type' in value &&
    value.type === 'object' &&
    (!('additionalProperties' in value) || value.additionalProperties !== false)
  )
    return true
  return Object.values(value).some(hasOpenObject)
}

describe('processMessage (Anthropic client tools)', () => {
  it.each(
    [
      { endpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES, modelId: 'claude-fable-5' },
      { endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, modelId: 'gpt-5' },
      { endpoint: ENDPOINT_TYPE.OPENAI_RESPONSES, modelId: 'gpt-5' }
    ].flatMap((target) => [true, false].map((streaming) => ({ ...target, streaming })))
  )(
    'forwards Anthropic client tools according to the resolved $endpoint ($streaming)',
    async ({ endpoint, modelId, streaming }) => {
      useGatewayModel(modelId, endpoint)
      const converter = new AnthropicMessageConverter()
      mockToAiSdkTools.mockImplementationOnce((params, target) => converter.toAiSdkTools(params, target))
      const params = createAnthropicParams(modelId, [{ role: 'user', content: 'Weather?' }], streaming)
      params.tools = [
        { name: 'get_weather', description: 'Get weather', input_schema: { type: 'object', properties: {} } }
      ]

      await processAndCaptureStreamMessages(params)

      const tools: ToolSet = mockStreamPrompt.mock.calls[0][0].callOverrides.tools
      expect(mockStreamPrompt.mock.calls[0][0].callOverrides.providerOptions?.openai?.strictJsonSchema).toBeUndefined()
      expect(tools).toBeDefined()
      expect(Object.keys(tools)).toEqual(['get_weather'])
      if (endpoint === ENDPOINT_TYPE.OPENAI_RESPONSES) expect(tools.get_weather.strict).toBe(false)
      else expect(tools.get_weather).not.toHaveProperty('strict')

      const wireBodies: {
        tools: { name?: string; strict?: boolean; function?: { name: string; strict?: boolean } }[]
      }[] = []
      const fetch: typeof globalThis.fetch = async (_input, init) => {
        wireBodies.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'captured' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' }
        })
      }
      const model =
        endpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
          ? createAnthropic({ apiKey: 'test-key', fetch })(modelId)
          : endpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
            ? createOpenAI({ apiKey: 'test-key', fetch }).chat(modelId)
            : createOpenAI({ apiKey: 'test-key', fetch }).responses(modelId)
      const forwardedTools: LanguageModelV3FunctionTool[] = await Promise.all(
        Object.entries(tools).map(async ([name, tool]) => ({
          type: 'function',
          name,
          description: tool.description,
          inputSchema: await asSchema(tool.inputSchema).jsonSchema,
          ...(Object.hasOwn(tool, 'strict') ? { strict: tool.strict } : {})
        }))
      )
      await expect(model.doGenerate({ prompt: [], tools: forwardedTools })).rejects.toMatchObject({ statusCode: 400 })
      expect(wireBodies).toHaveLength(1)
      expect(wireBodies[0].tools).toHaveLength(1)
      const wireTool = wireBodies[0].tools[0]
      if (endpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) {
        expect(wireTool.function?.name).toBe('get_weather')
        expect(wireTool.function).not.toHaveProperty('strict')
      } else {
        expect(wireTool.name).toBe('get_weather')
        if (endpoint === ENDPOINT_TYPE.OPENAI_RESPONSES) expect(wireTool.strict).toBe(false)
        else expect(wireTool).not.toHaveProperty('strict')
      }
    }
  )
})

describe('processMessage (internal Agent continuation normalization)', () => {
  it('repairs internal Anthropic tool history before every conversion step for an OpenAI Responses target', async () => {
    useGatewayModel('gpt-5', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai')
    mockIsInternalAgentRequest.mockReturnValue(true)
    const call = {
      type: 'tool_use' as const,
      id: 'c1',
      name: 'read_file',
      input: { path: '/tmp/secret-input' }
    }
    const output = {
      type: 'tool_result' as const,
      tool_use_id: 'c1',
      content: 'SECRET_RESULT'
    }
    const params = createAnthropicParams(
      'gpt-5',
      [
        // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
        { role: 'assistant', content: [call, structuredClone(call)] },
        // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
        { role: 'user', content: [output, structuredClone(output)] }
      ],
      true,
      'openai'
    )
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const snapshot = structuredClone(params)

    await processAndCaptureStreamMessages(params)

    const effectiveParams = mockToUIMessages.mock.calls[0][0]
    expect(effectiveParams).not.toBe(params)
    expect(effectiveParams.messages[0].content).toEqual([call])
    expect(effectiveParams.messages[1].content).toEqual([output])
    expect(mockToAiSdkTools).toHaveBeenCalledWith(effectiveParams, ENDPOINT_TYPE.OPENAI_RESPONSES)
    expect(mockExtractStreamOptions).toHaveBeenCalledWith(effectiveParams)
    expect(mockExtractProviderOptions.mock.calls[0][2]).toBe(effectiveParams)
    expect(params).toEqual(snapshot)
    expect(mockLoggerWarn).toHaveBeenCalledWith('Repaired duplicate tool history in internal Agent request', {
      providerId: 'openai',
      modelId: 'gpt-5',
      duplicateToolUseCount: 1,
      duplicateToolResultCount: 1
    })
    expect(JSON.stringify(mockLoggerWarn.mock.calls)).not.toContain('/tmp/secret-input')
    expect(JSON.stringify(mockLoggerWarn.mock.calls)).not.toContain('SECRET_RESULT')
  })

  it('leaves duplicate external Anthropic history unchanged', async () => {
    useGatewayModel('claude-opus-5')
    mockIsInternalAgentRequest.mockReturnValue(false)
    const call = { type: 'tool_use' as const, id: 'c1', name: 'read_file', input: {} }
    const params = createAnthropicParams('claude-opus-5', [
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      { role: 'assistant', content: [call, structuredClone(call)] }
    ])

    await processAndCaptureStreamMessages(params)

    expect(mockToUIMessages).toHaveBeenCalledWith(params)
    expect(mockToAiSdkTools).toHaveBeenCalledWith(params, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    expect(mockExtractStreamOptions).toHaveBeenCalledWith(params)
    expect(mockExtractProviderOptions.mock.calls[0][2]).toBe(params)
    expect(mockLoggerWarn).not.toHaveBeenCalled()
  })

  it('leaves duplicate internal history unchanged for a non-Anthropic input format', async () => {
    useGatewayModel('gpt-5', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai')
    mockIsInternalAgentRequest.mockReturnValue(true)
    const call = { type: 'tool_use' as const, id: 'c1', name: 'read_file', input: {} }
    const params = createAnthropicParams(
      'gpt-5',
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      [{ role: 'assistant', content: [call, structuredClone(call)] }],
      true,
      'openai'
    )

    await processAndCaptureStreamMessages(params, 'openai')

    expect(mockToUIMessages).toHaveBeenCalledWith(params)
    expect(mockLoggerWarn).not.toHaveBeenCalled()
  })

  it('rejects conflicting internal history before conversion or stream startup', async () => {
    useGatewayModel('claude-opus-5')
    mockIsInternalAgentRequest.mockReturnValue(true)
    const controller = new AbortController()
    controller.abort()
    const params = createAnthropicParams('claude-opus-5', [
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'c1', name: 'read_file', input: { path: '/tmp/secret-input' } },
          { type: 'tool_use', id: 'c1', name: 'write_file', input: { content: 'SECRET_WRITE' } }
        ]
      }
    ])

    await expect(
      processMessage({
        params,
        inputFormat: 'anthropic',
        outputFormat: 'anthropic',
        signal: controller.signal,
        requestHeaders: new Headers({ 'x-api-key': 'internal-agent-key' })
      })
    ).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/tool_use ids must be unique/i) })
    expect(mockToUIMessages).not.toHaveBeenCalled()
    expect(mockToAiSdkTools).not.toHaveBeenCalled()
    expect(mockExtractStreamOptions).not.toHaveBeenCalled()
    expect(mockExtractProviderOptions).not.toHaveBeenCalled()
    expect(mockStreamPrompt).not.toHaveBeenCalled()
    expect(JSON.stringify(mockLoggerWarn.mock.calls)).not.toContain('/tmp/secret-input')
    expect(JSON.stringify(mockLoggerWarn.mock.calls)).not.toContain('SECRET_WRITE')
  })

  it('appends a continuation for an internal Agent request without mutating config params', async () => {
    useGatewayModel('claude-opus-5')
    mockIsInternalAgentRequest.mockReturnValue(true)
    const params = createAnthropicParams('claude-opus-5', [
      { role: 'user', content: 'Build the requested feature' },
      { role: 'assistant', content: 'Deferred tools, agents, and skills context' }
    ])
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const snapshot = structuredClone(params)

    const messages = await processAndCaptureStreamMessages(params)

    expect(mockToUIMessages).toHaveBeenCalledWith(params)
    expect(messages).toEqual([
      { id: 'converted-0', role: 'user', parts: [{ type: 'text', text: 'Build the requested feature' }] },
      {
        id: 'converted-1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Deferred tools, agents, and skills context' }]
      },
      {
        id: 'no-prefill-continuation',
        role: 'user',
        parts: [{ type: 'text', text: AGENT_CONTINUATION_TEXT }]
      }
    ])
    expect(params).toEqual(snapshot)
  })

  it('appends after a settled local tool followed by text without mutating config params', async () => {
    useGatewayModel('claude-opus-5')
    mockIsInternalAgentRequest.mockReturnValue(true)
    const converter = new AnthropicMessageConverter()
    mockToUIMessages.mockImplementationOnce((params) => converter.toUIMessages(params))
    const params = createAnthropicParams('claude-opus-5', [
      { role: 'user', content: 'Continue task' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_1', name: 'Bash', input: {} },
          { type: 'text', text: 'Working' }
        ]
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'Tool failed', is_error: true }]
      }
    ])
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const snapshot = structuredClone(params)

    const messages = await processAndCaptureStreamMessages(params)

    expect(messages).toMatchObject([
      { role: 'user', parts: [{ type: 'text', text: 'Continue task' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolName: 'Bash',
            toolCallId: 'call_1',
            state: 'output-error',
            input: {},
            errorText: 'Tool failed'
          },
          { type: 'text', text: 'Working' }
        ]
      },
      { id: 'no-prefill-continuation', role: 'user', parts: [{ type: 'text', text: AGENT_CONTINUATION_TEXT }] }
    ])
    expect(params).toEqual(snapshot)
  })

  it('appends after conversion when a trailing empty user message is dropped', async () => {
    useGatewayModel('claude-opus-5')
    mockIsInternalAgentRequest.mockReturnValue(true)
    const params = createAnthropicParams('claude-opus-5', [
      { role: 'user', content: 'Run the background agent task' },
      { role: 'assistant', content: 'Deferred tools, agents, and skills context' },
      { role: 'user', content: '' }
    ])
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const snapshot = structuredClone(params)

    const messages = await processAndCaptureStreamMessages(params)

    expect(mockToUIMessages.mock.calls[0][0]).toBe(params)
    expect(messages).toEqual([
      { id: 'converted-0', role: 'user', parts: [{ type: 'text', text: 'Run the background agent task' }] },
      {
        id: 'converted-1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Deferred tools, agents, and skills context' }]
      },
      {
        id: 'no-prefill-continuation',
        role: 'user',
        parts: [{ type: 'text', text: AGENT_CONTINUATION_TEXT }]
      }
    ])
    expect(params).toEqual(snapshot)
  })

  it('appends a continuation for an internal request without an active usage context', async () => {
    useGatewayModel('claude-opus-5')
    mockIsInternalAgentRequest.mockReturnValue(true)
    mockResolveAgentSessionUsage.mockReturnValue(undefined)
    const params = createAnthropicParams('claude-opus-5', [
      { role: 'user', content: 'Run the background agent task' },
      { role: 'assistant', content: 'Deferred tools, agents, and skills context' }
    ])

    const messages = await processAndCaptureStreamMessages(params)

    expect(messages.at(-1)).toEqual({
      id: 'no-prefill-continuation',
      role: 'user',
      parts: [{ type: 'text', text: AGENT_CONTINUATION_TEXT }]
    })
  })

  it('leaves an external gateway request unchanged', async () => {
    useGatewayModel('claude-opus-5')
    mockIsInternalAgentRequest.mockReturnValue(false)
    const params = createAnthropicParams('claude-opus-5', [
      { role: 'user', content: 'External request' },
      { role: 'assistant', content: 'Intentional prefill' }
    ])

    const messages = await processAndCaptureStreamMessages(params)

    expect(messages).toHaveLength(2)
    expect(messages.at(-1)).toMatchObject({ role: 'assistant' })
  })

  it('appends a continuation for an internal request targeting an older Claude model', async () => {
    useGatewayModel('claude-opus-4-5')
    mockIsInternalAgentRequest.mockReturnValue(true)
    const params = createAnthropicParams('claude-opus-4-5', [
      { role: 'user', content: 'Original request' },
      { role: 'assistant', content: 'Supported prefill' }
    ])

    const messages = await processAndCaptureStreamMessages(params)

    expect(messages).toHaveLength(3)
    expect(messages.at(-1)).toEqual({
      id: 'no-prefill-continuation',
      role: 'user',
      parts: [{ type: 'text', text: AGENT_CONTINUATION_TEXT }]
    })
  })

  it('does not duplicate a continuation when the request already ends with a user message', async () => {
    useGatewayModel('claude-opus-5')
    mockIsInternalAgentRequest.mockReturnValue(true)
    const params = createAnthropicParams('claude-opus-5', [{ role: 'user', content: 'Original request' }])

    const messages = await processAndCaptureStreamMessages(params)

    expect(messages).toHaveLength(1)
    expect(messages.at(-1)).toMatchObject({ role: 'user' })
  })

  it('leaves a trailing assistant tool_use block unchanged', async () => {
    useGatewayModel('claude-opus-5')
    mockIsInternalAgentRequest.mockReturnValue(true)
    const params = createAnthropicParams('claude-opus-5', [
      { role: 'user', content: 'Original request' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: '/tmp/file' } }]
      }
    ])

    const messages = await processAndCaptureStreamMessages(params)

    expect(messages).toHaveLength(2)
    expect(messages.at(-1)).toMatchObject({
      role: 'assistant',
      parts: [expect.objectContaining({ type: 'dynamic-tool' })]
    })
  })

  it('appends a continuation for an internal request targeting an OpenAI-compatible endpoint', async () => {
    useGatewayModel('claude-opus-5', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    mockIsInternalAgentRequest.mockReturnValue(true)
    const params = createAnthropicParams('claude-opus-5', [
      { role: 'user', content: 'Original request' },
      { role: 'assistant', content: 'Intentional prefill' }
    ])

    const messages = await processAndCaptureStreamMessages(params)

    expect(messages).toHaveLength(3)
    expect(messages.at(-1)).toEqual({
      id: 'no-prefill-continuation',
      role: 'user',
      parts: [{ type: 'text', text: AGENT_CONTINUATION_TEXT }]
    })
  })

  it('appends a continuation for Doubao GLM-5.2 through OpenAI Responses', async () => {
    useGatewayModel('glm-5-2-260617', ENDPOINT_TYPE.OPENAI_RESPONSES, 'doubao')
    mockIsInternalAgentRequest.mockReturnValue(true)
    const params = createAnthropicParams(
      'glm-5-2-260617',
      [
        { role: 'user', content: 'Original request' },
        { role: 'assistant', content: 'Deferred Agent context' }
      ],
      true,
      'doubao'
    )

    const messages = await processAndCaptureStreamMessages(params)

    expect(messages).toHaveLength(3)
    expect(messages.at(-1)).toEqual({
      id: 'no-prefill-continuation',
      role: 'user',
      parts: [{ type: 'text', text: AGENT_CONTINUATION_TEXT }]
    })
  })

  it('leaves a non-Anthropic input format unchanged', async () => {
    useGatewayModel('claude-opus-5')
    mockIsInternalAgentRequest.mockReturnValue(true)
    const params = createAnthropicParams('claude-opus-5', [
      { role: 'user', content: 'Original request' },
      { role: 'assistant', content: 'Intentional prefill' }
    ])

    const messages = await processAndCaptureStreamMessages(params, 'openai')

    expect(messages).toHaveLength(2)
    expect(messages.at(-1)).toMatchObject({ role: 'assistant' })
  })

  it.each([true, false])('normalizes before the streaming branch when stream is %s', async (streaming) => {
    useGatewayModel('claude-opus-5')
    mockIsInternalAgentRequest.mockReturnValue(true)
    const params = createAnthropicParams(
      'claude-opus-5',
      [
        { role: 'user', content: 'Original request' },
        { role: 'assistant', content: 'Deferred tools context' }
      ],
      streaming
    )

    const messages = await processAndCaptureStreamMessages(params)

    expect(messages).toHaveLength(3)
    expect(messages.at(-1)).toEqual({
      id: 'no-prefill-continuation',
      role: 'user',
      parts: [{ type: 'text', text: AGENT_CONTINUATION_TEXT }]
    })
  })
})

describe('processMessage (streaming)', () => {
  it('passes validated internal agent-session correlation to provider-call usage capture', async () => {
    const usageContext = {
      agentSessionId: 'session-1',
      source: { type: 'agent', id: 'agent-1', name: 'Original Agent', icon: '🧠' }
    }
    mockIsInternalAgentRequest.mockReturnValue(true)
    mockResolveAgentSessionUsage.mockReturnValue(usageContext)
    const requestHeaders = new Headers({ 'x-api-key': 'internal-agent-key', 'x-cherry-agent-session-id': 'session-1' })
    const response = processMessage({
      params: { model: 'openai:gpt-4', stream: true, messages: [] },
      inputFormat: 'openai',
      outputFormat: 'openai',
      requestHeaders
    })
    await vi.waitFor(() => expect(captured.listener).toBeDefined())

    expect(mockResolveAgentSessionUsage).toHaveBeenCalledWith(requestHeaders, 'gateway-response')
    expect(mockStreamPrompt).toHaveBeenCalledWith(expect.objectContaining({ tokenUsageSource: 'agent', usageContext }))

    commit(captured.listener!)
    await captured.listener!.onDone({} as any)
    await response
  })

  it.each([true, false])(
    'serves only the admitted model, without Cherry retries or fallbacks (stream=%s)',
    async (stream) => {
      const response = processMessage({
        params: { model: 'openai:gpt-4', stream, messages: [] },
        inputFormat: 'openai',
        outputFormat: 'openai'
      })
      await vi.waitFor(() => expect(captured.listener).toBeDefined())

      expect(mockStreamPrompt).toHaveBeenCalledWith(expect.objectContaining({ maxRetries: 0 }))

      if (stream) commit(captured.listener!)
      await captured.listener!.onDone({} as any)
      await response
    }
  )

  it('marks internal Agent usage when no active turn correlation is available', async () => {
    mockIsInternalAgentRequest.mockReturnValue(true)
    const response = processMessage({
      params: { model: 'openai:gpt-4', stream: true, messages: [] },
      inputFormat: 'openai',
      outputFormat: 'openai',
      requestHeaders: new Headers({ 'x-api-key': 'internal-agent-key', 'x-cherry-agent-session-id': 'session-1' })
    })
    await vi.waitFor(() => expect(captured.listener).toBeDefined())

    const streamPromptInput = mockStreamPrompt.mock.calls[0][0]
    expect(streamPromptInput).toEqual(expect.objectContaining({ tokenUsageSource: 'agent' }))
    expect(streamPromptInput).not.toHaveProperty('usageContext')

    commit(captured.listener!)
    await captured.listener!.onDone({} as any)
    await response
  })

  it('buffers protocol scaffolding until a semantic chunk, then flushes frames + done marker', async () => {
    const { response, listener } = await startStreaming()

    listener.onChunk({ type: 'start' } as any)
    commit(listener)
    await listener.onDone({} as any)

    const res = await response
    expect(res.headers.get('Content-Type')).toBe('text/event-stream')
    expect(mockStreamPrompt).toHaveBeenCalledOnce()

    const text = await readAll(res.body)
    expect(text).toContain('"type":"start"')
    expect(text).toContain('"type":"text-delta"')
    expect(text).toContain('hello')
    expect(text).toContain('data: [DONE]')
  })

  it.each([
    'text-start',
    'text-delta',
    'text-end',
    'reasoning-start',
    'reasoning-delta',
    'reasoning-end',
    'tool-input-available',
    'finish'
  ])('commits on the semantic %s chunk', async (type) => {
    const { response, listener } = await startStreaming()

    listener.onChunk({ type, id: 'part-1' } as any)
    const res = await response
    await listener.onDone({} as any)

    expect(res.headers.get('Content-Type')).toBe('text/event-stream')
    await readAll(res.body)
  })

  it('returns a finalized empty successful stream when done arrives before a semantic chunk', async () => {
    const { response, listener } = await startStreaming()

    await listener.onDone({} as any)

    const res = await response
    await expect(readAll(res.body)).resolves.toBe('data: [DONE]\n\n')
  })

  it('does not start the upstream stream when the request is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()

    const res = await processMessage({
      params: { model: 'openai:gpt-4', stream: true, messages: [] },
      inputFormat: 'openai',
      outputFormat: 'openai',
      signal: controller.signal
    })

    expect(mockStreamPrompt).not.toHaveBeenCalled()
    await expect(readAll(res.body)).resolves.toBe('')
  })

  it('settles as an empty response when the client aborts before commitment', async () => {
    const controller = new AbortController()
    const { response } = await startStreaming(controller.signal)

    controller.abort()

    const res = await response
    expect(mockAbort).toHaveBeenCalledOnce()
    await expect(readAll(res.body)).resolves.toBe('')
  })

  it.each(['completion', 'disconnect'] as const)(
    'holds request capacity until %s after SSE commitment',
    async (end) => {
      const budget = new Semaphore(1)
      const [, release] = await budget.acquire()
      const controller = new AbortController()
      const { response, listener } = await startStreaming(controller.signal, release)
      commit(listener)
      const pendingResponse = await response
      expect(budget.getValue()).toBe(0)

      if (end === 'completion') await listener.onDone({} as any)
      else controller.abort()

      await readAll(pendingResponse.body)
      expect(budget.getValue()).toBe(1)
    }
  )

  it('marks streaming requests as caller-owned', async () => {
    const { response, listener } = await startStreaming()
    commit(listener)
    await response

    expect(mockStreamPrompt).toHaveBeenCalledWith(expect.objectContaining({ contextOwner: 'caller' }))
  })

  it('returns JSON (not a stream) for non-streaming requests', async () => {
    const resPromise = processMessage({
      params: { model: 'openai:gpt-4', messages: [] },
      inputFormat: 'openai',
      outputFormat: 'openai'
    })

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    await captured.listener!.onDone({} as any)

    const res = await resPromise
    expect(res.headers.get('Content-Type')).toBe('application/json')
    await expect(res.json()).resolves.toEqual({ done: true })
  })

  it('marks non-streaming internal Agent usage as agent usage', async () => {
    mockIsInternalAgentRequest.mockReturnValue(true)
    const resPromise = processMessage({
      params: { model: 'openai:gpt-4', messages: [] },
      inputFormat: 'openai',
      outputFormat: 'openai',
      requestHeaders: new Headers({ 'x-api-key': 'internal-agent-key', 'x-cherry-agent-session-id': 'session-1' })
    })

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    expect(mockStreamPrompt).toHaveBeenCalledWith(expect.objectContaining({ tokenUsageSource: 'agent' }))
    await captured.listener!.onDone({} as any)
    await resPromise
  })
})

describe('processMessage (error & pause)', () => {
  it.each(['before-commit', 'after-commit', 'non-streaming'])(
    'terminates adapter failures without returning a callable tool or success: %s',
    async (mode) => {
      const response = processMessage({
        params: { model: 'openai:gpt-4', stream: mode !== 'non-streaming', messages: [] },
        inputFormat: 'openai',
        outputFormat: 'openai'
      })
      const settled = response.then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      )
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!
      if (mode === 'after-commit') commit(listener)
      listener.onChunk({
        type: 'tool-input-error',
        toolCallId: 'bad',
        toolName: 'read',
        input: null,
        errorText: 'Invalid tool arguments'
      })
      listener.onChunk({ type: 'tool-input-available', toolCallId: 'late', toolName: 'read', input: {} })
      await listener.onDone({} as any)
      const result = await settled
      if (mode === 'after-commit') {
        if (!('value' in result)) throw new Error('Committed response rejected')
        const body = await readAll(result.value.body)
        expect(body).toContain('"error"')
        expect(body).not.toContain('[DONE]')
        expect(body).not.toContain('tool-input-available')
      } else {
        expect(result).toEqual({ error: new Error('Invalid tool arguments') })
      }
      expect(listener.isAlive?.()).toBe(false)
    }
  )

  it('rejects the original provider error before semantic commitment', async () => {
    const { response, listener } = await startStreaming()
    const error = { name: 'AI_APICallError', message: 'Provider rejected the request', stack: null, statusCode: 400 }

    listener.onChunk({ type: 'start' } as any)
    void listener.onError({ status: 'error', error } as any)

    await expect(response).rejects.toBe(error)
  })

  it('streaming: an error after commitment emits a dialect error frame, not the raw SerializedError', async () => {
    const { response, listener } = await startStreaming()
    commit(listener)
    const res = await response

    void listener.onError({
      status: 'error',
      error: {
        name: 'AI_APICallError',
        message: 'Provider rejected the request',
        stack: 'secret stack',
        statusCode: 429,
        url: 'https://provider/v1',
        requestBodyValues: { prompt: 'SECRET PROMPT' },
        responseBody: 'secret body'
      }
    } as any)

    const text = await readAll(res.body)
    expect(text).toContain('"error"')
    expect(text).toContain('Provider rejected the request')
    expect(text).not.toContain('secret stack')
    expect(text).not.toContain('SECRET PROMPT')
    expect(text).not.toContain('secret body')
    expect(text).not.toContain('https://provider/v1')
  })

  it.each([false, true])(
    'keeps provider error details after stream commitment only for internal requests (%s)',
    async (internal) => {
      mockIsInternalAgentRequest.mockReturnValue(internal)
      const onError = vi.fn()
      const pending = processMessage({
        params: { model: 'openai:gpt-4', stream: true, messages: [] },
        inputFormat: 'openai',
        outputFormat: 'openai',
        requestHeaders: new Headers({ authorization: 'Bearer fixture' }),
        onError
      })
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!
      commit(listener)
      const response = await pending
      const upstream = new APICallError({
        message: 'A provider-specific failure',
        url: 'https://private.invalid',
        requestBodyValues: { secret: 'request-secret' },
        statusCode: 429,
        responseHeaders: { 'retry-after': '37', authorization: 'private-token' },
        responseBody: JSON.stringify({
          error: { message: 'A provider-specific failure', type: 'custom_type', code: 'vendor_busy', param: 'mode' },
          request_id: 'upstream-id'
        })
      })
      await listener.onError({ status: 'error', error: serializeError(upstream) }, upstream)
      const text = await readAll(response.body)
      expect(response.status).toBe(200)
      expect(onError).toHaveBeenCalledOnce()
      expect(text).toContain('A provider-specific failure')
      if (internal) {
        expect(text).toContain('vendor_busy')
        expect(text).toContain('custom_type')
        expect(text).toContain('upstream-id')
      } else {
        expect(text).not.toContain('vendor_busy')
        expect(text).not.toContain('upstream-id')
      }
      expect(text).not.toContain('request-secret')
      expect(text).not.toContain('private-token')
    }
  )

  it('rejects with a 504 when the stream pauses before semantic commitment', async () => {
    const { response, listener } = await startStreaming()

    await listener.onPaused({ status: 'paused' } as any)

    await expect(response).rejects.toMatchObject({ status: 504 })
  })

  it('streaming: a pause after commitment emits a truncation error frame (not a clean [DONE])', async () => {
    const { response, listener } = await startStreaming()
    commit(listener)
    const res = await response

    await listener.onPaused({ status: 'paused' } as any)

    const text = await readAll(res.body)
    expect(text).toContain('"error"')
    expect(text).not.toContain('[DONE]')
  })

  it('non-streaming: a terminal error rejects (propagates to the route → onError envelope)', async () => {
    const resPromise = processMessage({
      params: { model: 'openai:gpt-4', messages: [] },
      inputFormat: 'openai',
      outputFormat: 'openai'
    })
    await vi.waitFor(() => expect(captured.listener).toBeDefined())

    void captured.listener!.onError({
      status: 'error',
      error: { name: 'AI_APICallError', message: 'boom', stack: null, statusCode: 401 }
    } as any)

    await expect(resPromise).rejects.toMatchObject({ statusCode: 401 })
  })

  it('non-streaming: an idle-timeout pause rejects with a 504 (truncation is not a 200)', async () => {
    const resPromise = processMessage({
      params: { model: 'openai:gpt-4', messages: [] },
      inputFormat: 'openai',
      outputFormat: 'openai'
    })
    await vi.waitFor(() => expect(captured.listener).toBeDefined())

    await captured.listener!.onPaused({ status: 'paused' } as any)

    await expect(resPromise).rejects.toMatchObject({ status: 504 })
  })

  it('non-streaming: client disconnect resolves without a 504 (response is moot)', async () => {
    const controller = new AbortController()
    const resPromise = processMessage({
      params: { model: 'openai:gpt-4', messages: [] },
      inputFormat: 'openai',
      outputFormat: 'openai',
      signal: controller.signal
    })
    await vi.waitFor(() => expect(captured.listener).toBeDefined())

    controller.abort()
    await captured.listener!.onPaused({ status: 'paused' } as any)

    const res = await resPromise
    expect(res.headers.get('Content-Type')).toBe('application/json')
    expect(mockAbort).toHaveBeenCalled()
  })
})

// These payloads are the serialized boundary projections also driven by real upstreams in errors.http.test.ts.
describe('processMessage (statusless interruption delivery)', () => {
  const payloads = [
    {
      id: 'typed-timeout',
      error: serializeError(new DOMException('Private upstream detail', 'TimeoutError')),
      message: 'Upstream request timed out'
    },
    {
      id: 'typed-abort',
      error: serializeError(new DOMException('Private upstream detail', 'AbortError')),
      message: 'Upstream stream aborted'
    },
    {
      id: 'sdk-text-only',
      error: serializeError({ message: 'Upstream idle timeout exceeded' }),
      message: 'Upstream request timed out'
    },
    {
      id: 'ResponseAborted',
      error: serializeError(Object.assign(new Error('Private upstream detail'), { name: 'ResponseAborted' })),
      message: 'Upstream stream aborted'
    }
  ]
  const formats: { format: OutputFormat; path: string }[] = [
    { format: 'anthropic', path: '/v1/messages' },
    { format: 'openai', path: '/v1/chat/completions' },
    { format: 'openai-responses', path: '/v1/responses' },
    { format: 'gemini', path: '/v1beta/models/fixture:generateContent' }
  ]
  for (const { format, path } of formats) {
    for (const payload of payloads) {
      for (const mode of ['before-commit', 'after-commit', 'non-streaming']) {
        it(`${format} / ${mode} / ${payload.id}`, async () => {
          const response = processMessage({
            params: { model: 'openai:gpt-4', stream: mode !== 'non-streaming', messages: [] },
            inputFormat: 'openai',
            outputFormat: format
          })
          // Attach rejection handling before invoking the terminal listener.
          const settled = response.then(
            (value) => ({ value }),
            (error: unknown) => ({ error })
          )
          await vi.waitFor(() => expect(captured.listener).toBeDefined())
          const listener = captured.listener!
          listener.onChunk({ type: 'start', messageId: 'fixture' })
          if (mode === 'after-commit') commit(listener)
          await listener.onError({ status: 'error', error: payload.error })
          const result = await settled
          if (mode === 'after-commit') {
            if (!('value' in result)) throw new Error('Committed response rejected')
            expect(result.value.status).toBe(200)
            const body = await readAll(result.value.body)
            expect(body).toContain('hello')
            expect(body.split(payload.message)).toHaveLength(2)
            expect(body).not.toContain('Private upstream detail')
            expect(body).not.toContain('[DONE]')
            expect(body).not.toContain('Internal server error')
            expect(body.endsWith('\n\n')).toBe(true)
            const frames = body.trim().split('\n\n')
            const terminal = JSON.parse(frames.at(-1)!.split('data: ')[1])
            if (format === 'gemini')
              expect(terminal).toEqual({ error: { code: 504, message: payload.message, status: 'DEADLINE_EXCEEDED' } })
            else if (format === 'anthropic')
              expect(terminal).toEqual({ type: 'error', error: { type: 'api_error', message: payload.message } })
            else if (format === 'openai-responses')
              expect(terminal).toEqual({ type: 'error', code: 'internal_error', message: payload.message })
            else
              expect(terminal).toEqual({
                error: { message: payload.message, type: 'server_error', code: 'internal_error' }
              })
          } else {
            if (!('error' in result)) throw new Error('Pending failure returned a successful response')
            expect(result.error).toBe(payload.error)
            const mapped = gatewayErrorHandler({
              request: new Request(`http://fixture${path}`),
              code: 'UNKNOWN',
              error: result.error,
              status
            } as Parameters<typeof gatewayErrorHandler>[0])
            expect(mapped.code).toBe(504)
            expect(mapped.response).toMatchObject(
              format === 'gemini'
                ? { error: { code: 504, message: payload.message } }
                : { error: { message: payload.message } }
            )
          }
        })
      }
    }
  }
})

describe('caller-owned Responses instructions', () => {
  it.each([undefined, '', 'Client instructions'])(
    'keeps instructions %s separate from developer turns on the same protocol',
    async (instructions) => {
      useGatewayModel('gpt-5', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai')
      mockGetProvider.mockReturnValue({
        id: 'openai',
        name: 'OpenAI',
        isEnabled: true,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { adapterFamily: 'openai' } }
      })
      const converter = new OpenAiResponsesMessageConverter()
      mockToUIMessages.mockImplementation((params) =>
        converter.toUIMessages(params as unknown as Parameters<typeof converter.toUIMessages>[0])
      )
      mockIsInternalAgentRequest.mockReturnValue(true)
      const response = processMessage({
        params: {
          model: 'openai:gpt-5',
          stream: true,
          instructions,
          input: [
            { role: 'developer', content: 'Client skill catalog' },
            { role: 'user', content: 'Which skills?' }
          ]
        },
        inputFormat: 'openai-responses',
        outputFormat: 'openai-responses',
        requestHeaders: new Headers({ 'x-cherry-reasoning-effort': 'low' })
      })
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const request = mockStreamPrompt.mock.calls[0][0]
      expect(request.callOverrides.providerOptions?.openai?.instructions).toBe(instructions)
      expect(
        request.messages.map((message: CherryUIMessage) => ({ role: message.role, parts: message.parts }))
      ).toEqual([
        { role: 'system', parts: [{ type: 'text', text: 'Client skill catalog' }] },
        { role: 'user', parts: [{ type: 'text', text: 'Which skills?' }] }
      ])
      commit(captured.listener!)
      void captured.listener!.onDone({} as never)
      await readAll((await response).body)
    }
  )
})

describe('processMessage (terminal finish reasons)', () => {
  afterEach(() => {
    vi.mocked(StreamAdapterFactory.createAdapter).mockReset()
    vi.mocked(StreamAdapterFactory.getFormatter).mockReset()
  })
  const formats: { format: OutputFormat; path: string }[] = [
    { format: 'gemini', path: '/v1beta/models/fixture:generateContent' },
    { format: 'anthropic', path: '/v1/messages' },
    { format: 'openai', path: '/v1/chat/completions' },
    { format: 'openai-responses', path: '/v1/responses' }
  ]
  it.each([
    { format: 'gemini', terminal: '"finishReason":"OTHER"', done: '"finishReason":"OTHER"' },
    { format: 'anthropic', terminal: '"stop_reason":"end_turn"', done: 'event: message_stop' },
    { format: 'openai', terminal: '"finish_reason":"stop"', done: 'data: [DONE]' },
    { format: 'openai-responses', terminal: '"status":"completed"', done: 'event: response.completed' }
  ] as const)('$format / other completes successfully', async ({ format, terminal, done }) => {
    vi.mocked(StreamAdapterFactory.createAdapter).mockImplementation(
      RealStreamAdapterFactory.createAdapter.bind(RealStreamAdapterFactory)
    )
    vi.mocked(StreamAdapterFactory.getFormatter).mockImplementation(
      RealStreamAdapterFactory.getFormatter.bind(RealStreamAdapterFactory)
    )
    const pending = processMessage({
      params: { model: 'openai:gpt-4', stream: true, messages: [] },
      inputFormat: 'openai',
      outputFormat: format
    })
    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const listener = captured.listener!
    listener.onChunk({ type: 'finish', finishReason: 'other' })
    await listener.onDone({} as any)
    const response = await pending
    expect(response.status).toBe(200)
    const body = await readAll(response.body)
    expect(body).toContain(terminal)
    expect(body).toContain(done)
    expect(body).not.toContain('"error"')
    expect(listener.isAlive?.()).toBe(false)
  })
  for (const { format, path } of formats) {
    for (const reason of ['error'] as const) {
      for (const withTool of [false, true]) {
        for (const stream of [false, true]) {
          it(`${format} / ${reason} / tool=${withTool} / stream=${stream}`, async () => {
            vi.mocked(StreamAdapterFactory.createAdapter).mockImplementation(
              RealStreamAdapterFactory.createAdapter.bind(RealStreamAdapterFactory)
            )
            vi.mocked(StreamAdapterFactory.getFormatter).mockImplementation(
              RealStreamAdapterFactory.getFormatter.bind(RealStreamAdapterFactory)
            )
            const pending = processMessage({
              params: { model: 'openai:gpt-4', stream, messages: [] },
              inputFormat: 'openai',
              outputFormat: format
            })
            const settled = pending.then(
              (value) => ({ value }),
              (error: unknown) => ({ error })
            )
            await vi.waitFor(() => expect(captured.listener).toBeDefined())
            const listener = captured.listener!
            if (withTool)
              listener.onChunk({ type: 'tool-input-available', toolCallId: 'call', toolName: 'read', input: {} })
            listener.onChunk({ type: 'finish', finishReason: reason })
            listener.onChunk({ type: 'text-delta', id: 'late', delta: 'late' })
            await listener.onDone({} as any)
            const result = await settled
            expect(listener.isAlive?.()).toBe(false)
            if (stream) {
              if (!('value' in result)) throw result.error
              expect(result.value.status).toBe(200)
              const body = await readAll(result.value.body)
              const frames = body.trim().split(/\r?\n\r?\n/)
              const payloads = frames.map((frame) => {
                const data = frame.match(/^data:\s?(.*)$/m)
                expect(data).not.toBeNull()
                return JSON.parse(data![1])
              })
              const errors = payloads.filter((payload) => payload.error || payload.type === 'error')
              expect(errors).toHaveLength(1)
              const message = expect.stringContaining(reason)
              if (format === 'gemini') expect(errors[0]).toEqual({ error: { code: 502, message, status: 'INTERNAL' } })
              else if (format === 'anthropic') {
                expect(frames.find((frame) => frame.startsWith('event: error'))).toBeDefined()
                expect(errors[0]).toEqual({ type: 'error', error: { type: 'api_error', message } })
              } else if (format === 'openai-responses')
                expect(errors[0]).toEqual({ type: 'error', code: 'internal_error', message })
              else expect(errors[0]).toEqual({ error: { message, type: 'server_error', code: 'internal_error' } })
              expect(body).not.toContain('data: [DONE]')
              expect(body).not.toContain('"finishReason":"STOP"')
              expect(frames.some((frame) => /^event:\s*message_stop\s*$/m.test(frame))).toBe(false)
              for (const payload of payloads) {
                if (payload.type === 'message_delta') expect(payload.delta?.stop_reason || null).toBeNull()
                for (const choice of payload.choices ?? []) expect(choice.finish_reason || null).toBeNull()
                for (const candidate of payload.candidates ?? []) expect(candidate).not.toHaveProperty('finishReason')
              }
              expect(
                payloads.some(
                  (payload) => payload.type === 'response.completed' || payload.response?.status === 'completed'
                )
              ).toBe(false)
              expect(body).not.toContain('late')
            } else {
              if (!('error' in result)) throw new Error('Expected rejection')
              expect(result.error).toMatchObject({ statusCode: 502 })
              const mapped = gatewayErrorHandler({
                request: new Request(`http://fixture${path}`),
                code: 'UNKNOWN',
                error: result.error,
                status
              } as Parameters<typeof gatewayErrorHandler>[0])
              expect(mapped.code).toBe(502)
              expect(mapped.response).toMatchObject(
                format === 'gemini'
                  ? { error: { code: 502 } }
                  : format === 'anthropic'
                    ? { error: { type: 'api_error' } }
                    : { error: { type: 'server_error', code: 'internal_error' } }
              )
            }
          })
        }
      }
    }
  }
})

describe('processMessage (tool-input-error & file startup commitment)', () => {
  beforeEach(() => {
    vi.mocked(StreamAdapterFactory.createAdapter).mockImplementation(
      RealStreamAdapterFactory.createAdapter.bind(RealStreamAdapterFactory)
    )
    vi.mocked(StreamAdapterFactory.getFormatter).mockImplementation(
      RealStreamAdapterFactory.getFormatter.bind(RealStreamAdapterFactory)
    )
  })

  afterEach(() => {
    vi.mocked(StreamAdapterFactory.createAdapter).mockReset()
    vi.mocked(StreamAdapterFactory.getFormatter).mockReset()
  })

  const waitStartup = async <T>(pending: Promise<T>): Promise<T> =>
    Promise.race([
      pending,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Startup content timed out')), 500))
    ])

  async function readUntil(stream: ReadableStream<Uint8Array>, ...expected: string[]): Promise<string> {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let body = ''
    try {
      while (expected.some((value) => !body.includes(value))) {
        const { done, value } = await reader.read()
        if (done) break
        body += decoder.decode(value, { stream: true })
      }
      return body
    } finally {
      reader.releaseLock()
    }
  }

  it.each([
    { format: 'anthropic', deltaKey: 'partial_json', done: 'content_block_stop' },
    { format: 'openai', deltaKey: 'arguments', done: '"finish_reason":"tool_calls"' },
    { format: 'openai-responses', deltaKey: 'delta', done: 'response.function_call_arguments.done' }
  ] as const)(
    '$format exposes a tool-first partial argument while upstream is still running',
    async ({ format, deltaKey, done }) => {
      const pending = processMessage({
        params: { model: 'openai:gpt-4', stream: true, messages: [] },
        inputFormat: 'openai',
        outputFormat: format
      })
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!
      const toolCallId = 'call-1'
      const toolName = 'Write'
      listener.onChunk({ type: 'tool-input-start', toolCallId, toolName })
      const response = await waitStartup(pending)
      listener.onChunk({ type: 'tool-input-delta', toolCallId, inputTextDelta: '{"content":"第一段' })
      const partial = await waitStartup(readUntil(response.body!, toolName, deltaKey, '第一段'))
      expect(partial).toContain('第一段')
      expect(partial).not.toContain(done)

      listener.onChunk({ type: 'tool-input-delta', toolCallId, inputTextDelta: '第二段"}' })
      listener.onChunk({ type: 'tool-input-available', toolCallId, toolName, input: { content: '第一段第二段' } })
      listener.onChunk({ type: 'finish', finishReason: 'tool-calls' })
      await listener.onDone({ status: 'success' } as never)
      const rest = await waitStartup(readUntil(response.body!, done))
      expect(rest).toContain('第二段')
      expect(rest).toContain(done)
    }
  )

  it.each([
    { format: 'openai', argsKey: 'arguments' },
    { format: 'anthropic', argsKey: 'partial_json' },
    { format: 'openai-responses', argsKey: 'arguments' },
    { format: 'gemini', argsKey: 'args' }
  ] as const)(
    '$format commits startup immediately on valid object tool-input-error without waiting for finish/onDone',
    async ({ format, argsKey }) => {
      const pending = processMessage({
        params: { model: 'openai:gpt-4', stream: true, messages: [] },
        inputFormat: 'openai',
        outputFormat: format
      })
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!

      listener.onChunk({
        type: 'tool-input-error',
        toolCallId: 'call-1',
        toolName: 'unknown_tool',
        input: { path: { nested: true } },
        errorText: 'Schema mismatch'
      })

      const res = await waitStartup(pending)
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Type')).toBe('text/event-stream')

      const args = '{"path":{"nested":true}}'
      const expectedName = '"name":"unknown_tool"'
      const expectedArgs = `"${argsKey}":${format === 'gemini' ? args : JSON.stringify(args)}`
      const beforeDone = await waitStartup(readUntil(res.body!, expectedName, expectedArgs))
      expect(beforeDone).toContain(expectedName)
      expect(beforeDone).toContain(expectedArgs)
      if (format === 'openai') {
        expect(beforeDone.indexOf('"role":"assistant"')).toBeGreaterThanOrEqual(0)
        expect(beforeDone.indexOf('"role":"assistant"')).toBeLessThan(beforeDone.indexOf(expectedName))
      } else if (format === 'anthropic') {
        expect(beforeDone.indexOf('event: message_start')).toBeGreaterThanOrEqual(0)
        expect(beforeDone.indexOf('event: message_start')).toBeLessThan(beforeDone.indexOf(expectedName))
      } else if (format === 'openai-responses') {
        expect(beforeDone.indexOf('event: response.created')).toBeGreaterThanOrEqual(0)
        expect(beforeDone.indexOf('event: response.in_progress')).toBeGreaterThan(
          beforeDone.indexOf('event: response.created')
        )
        expect(beforeDone.indexOf('event: response.in_progress')).toBeLessThan(beforeDone.indexOf(expectedName))
      }

      await listener.onDone({} as any)
      const body = beforeDone + (await readAll(res.body))
      expect(body).toContain('"unknown_tool"')
      expect(body).not.toContain('"error"')
    }
  )

  it('gemini commits startup immediately on valid base64 data-URL file chunk without waiting for finish/onDone', async () => {
    const pending = processMessage({
      params: { model: 'openai:gpt-4', stream: true, messages: [] },
      inputFormat: 'openai',
      outputFormat: 'gemini'
    })
    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const listener = captured.listener!

    listener.onChunk({
      type: 'file',
      mediaType: 'image/png',
      url: 'data:image/png;base64,AAAA'
    })

    const res = await waitStartup(pending)
    expect(res.status).toBe(200)

    const inlineData = '"inlineData":{"mimeType":"image/png","data":"AAAA"}'
    const beforeDone = await waitStartup(readUntil(res.body!, inlineData))
    expect(beforeDone).toContain(inlineData)

    await listener.onDone({} as any)
    const body = beforeDone + (await readAll(res.body))
    expect(body).toContain('"inlineData":{"mimeType":"image/png","data":"AAAA"}')
    expect(body).not.toContain('"error"')
  })

  it.each(['openai', 'anthropic', 'openai-responses'] as const)(
    '%s preserves a startup rejection after an ignored file chunk',
    async (outputFormat) => {
      const pending = processMessage({
        params: { model: 'openai:gpt-4', stream: true, messages: [] },
        inputFormat: 'openai',
        outputFormat
      })
      const error = serializeError(new Error('Upstream failed'))
      const rejected = expect(pending).rejects.toEqual(error)
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!

      listener.onChunk({ type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' })
      await listener.onError({ status: 'error', error })

      await rejected
    }
  )

  it.each([
    { outputFormat: 'openai', openingMarker: '"role":"assistant"' },
    { outputFormat: 'anthropic', openingMarker: 'event: message_start' },
    { outputFormat: 'openai-responses', openingMarker: 'event: response.created' }
  ] as const)(
    '$outputFormat emits ordered single opening scaffolding when an ignored file chunk precedes text-delta or onDone',
    async ({ outputFormat, openingMarker }) => {
      const pendingWithText = processMessage({
        params: { model: 'openai:gpt-4', stream: true, messages: [] },
        inputFormat: 'openai',
        outputFormat
      })
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listenerWithText = captured.listener!
      let settledWithText = false
      void pendingWithText.then(() => {
        settledWithText = true
      })

      listenerWithText.onChunk({ type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' })
      await Promise.resolve()
      expect(settledWithText).toBe(false)

      listenerWithText.onChunk({ type: 'text-delta', id: 't1', delta: 'after ignored file' })
      const resWithText = await waitStartup(pendingWithText)
      await listenerWithText.onDone({} as any)
      const bodyWithText = await readAll(resWithText.body)
      expect(bodyWithText.split(openingMarker).length - 1).toBe(1)
      expect(bodyWithText.indexOf(openingMarker)).toBeLessThan(bodyWithText.indexOf('after ignored file'))

      captured.listener = undefined
      const pendingDone = processMessage({
        params: { model: 'openai:gpt-4', stream: true, messages: [] },
        inputFormat: 'openai',
        outputFormat
      })
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listenerDone = captured.listener!
      listenerDone.onChunk({ type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' })
      await listenerDone.onDone({} as any)
      const resDone = await waitStartup(pendingDone)
      const bodyDone = await readAll(resDone.body)
      expect(bodyDone.split(openingMarker).length - 1).toBe(1)
    }
  )

  it.each([undefined, '', '   '])(
    'rejects malformed tool-input-error before startup commitment when input is %j',
    async (badInput) => {
      const pending = processMessage({
        params: { model: 'openai:gpt-4', stream: true, messages: [] },
        inputFormat: 'openai',
        outputFormat: 'openai'
      })
      const settled = pending.then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      )
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!

      listener.onChunk({
        type: 'tool-input-error',
        toolCallId: 'bad-call',
        toolName: 'read_file',
        input: badInput,
        errorText: 'Invalid tool arguments'
      })

      const result = await settled
      expect('error' in result).toBe(true)
      expect((result as { error: Error }).error).toMatchObject({ message: 'Invalid tool arguments' })
      expect(listener.isAlive?.()).toBe(false)
    }
  )

  it('commits and forwards raw malformed JSON string tool-input-error on streaming openai', async () => {
    const rawArgs = '{"path":"/tmp/az_ax2.png"'
    const pending = processMessage({
      params: { model: 'openai:gpt-4', stream: true, messages: [] },
      inputFormat: 'openai',
      outputFormat: 'openai'
    })
    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const listener = captured.listener!

    listener.onChunk({
      type: 'tool-input-error',
      toolCallId: 'bad-json',
      toolName: 'read',
      input: rawArgs,
      errorText: 'JSON parsing failed'
    })

    const res = await pending
    expect(res.status).toBe(200)
    listener.onChunk({ type: 'finish', finishReason: 'tool-calls' })
    await listener.onDone({} as any)

    const body = await readAll(res.body)
    expect(body).toContain(JSON.stringify(rawArgs))
    expect(body).toContain('data: [DONE]')
  })

  it('still rejects raw malformed JSON string tool-input-error on gemini', async () => {
    const pending = processMessage({
      params: { model: 'openai:gpt-4', stream: true, messages: [] },
      inputFormat: 'openai',
      outputFormat: 'gemini'
    })
    const settled = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )
    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const listener = captured.listener!

    listener.onChunk({
      type: 'tool-input-error',
      toolCallId: 'bad-call',
      toolName: 'read_file',
      input: 'invalid-json',
      errorText: 'Invalid tool arguments'
    })

    const result = await settled
    expect('error' in result).toBe(true)
    expect((result as { error: Error }).error).toMatchObject({ message: 'Invalid tool arguments' })
    expect(listener.isAlive?.()).toBe(false)
  })

  it('rejects non-streaming anthropic malformed tool-input-error when building response', async () => {
    const pending = processMessage({
      params: { model: 'openai:gpt-4', stream: false, messages: [] },
      inputFormat: 'anthropic',
      outputFormat: 'anthropic'
    })
    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const listener = captured.listener!

    listener.onChunk({
      type: 'tool-input-error',
      toolCallId: 'bad-call',
      toolName: 'read_file',
      input: 'invalid-json',
      errorText: 'Invalid tool arguments'
    })
    listener.onChunk({ type: 'finish', finishReason: 'tool-calls' })
    await listener.onDone({} as any)

    await expect(pending).rejects.toThrow('Invalid tool arguments for read_file: expected an object')
  })

  it.each([
    { input: [1, 2], serialized: '[1,2]' },
    { input: 'Beijing', serialized: '"Beijing"' }
  ])('returns non-object tool-input-available %j on non-streaming openai', async ({ input, serialized }) => {
    const pending = processMessage({
      params: { model: 'openai:gpt-4', stream: false, messages: [] },
      inputFormat: 'openai',
      outputFormat: 'openai'
    })
    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const listener = captured.listener!

    listener.onChunk({
      type: 'tool-input-available',
      toolCallId: 'call-1',
      toolName: 'weather',
      input
    })
    listener.onChunk({ type: 'finish', finishReason: 'tool-calls' })
    await listener.onDone({} as any)

    const res = await pending
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      choices: Array<{ message: { tool_calls: Array<{ function: { name: string; arguments: string } }> } }>
    }
    expect(body.choices[0].message.tool_calls[0].function).toEqual({ name: 'weather', arguments: serialized })
  })

  it.each([
    { outputFormat: 'openai', input: [1, 2], serialized: '[1,2]' },
    { outputFormat: 'openai', input: 'Beijing', serialized: '"Beijing"' },
    { outputFormat: 'openai-responses', input: [1, 2], serialized: '[1,2]' },
    { outputFormat: 'openai-responses', input: 'Beijing', serialized: '"Beijing"' },
    { outputFormat: 'anthropic', input: [1, 2], serialized: '[1,2]' },
    { outputFormat: 'anthropic', input: 'Beijing', serialized: '"Beijing"' }
  ] as const)(
    'streams non-object tool-input-available $input on $outputFormat without failing',
    async ({ outputFormat, input, serialized }) => {
      const pending = processMessage({
        params: { model: 'openai:gpt-4', stream: true, messages: [] },
        inputFormat: outputFormat === 'anthropic' ? 'anthropic' : 'openai',
        outputFormat
      })
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!

      listener.onChunk({ type: 'tool-input-start', toolCallId: 'call-1', toolName: 'weather' })
      const res = await pending
      expect(res.status).toBe(200)

      listener.onChunk({ type: 'tool-input-delta', toolCallId: 'call-1', inputTextDelta: serialized })
      listener.onChunk({ type: 'tool-input-available', toolCallId: 'call-1', toolName: 'weather', input })
      listener.onChunk({ type: 'finish', finishReason: 'tool-calls' })
      await listener.onDone({} as any)

      const body = await readAll(res.body)
      expect(body).toContain(JSON.stringify(serialized))
      expect(body).not.toContain('"error"')
      if (outputFormat === 'anthropic') expect(body).toContain('message_stop')
      else if (outputFormat === 'openai-responses') expect(body).toContain('response.completed')
      else expect(body).toContain('data: [DONE]')
    }
  )

  it.each(['anthropic', 'gemini'] as const)(
    'rejects non-streaming %s when tool-input-available is non-object',
    async (outputFormat) => {
      const pending = processMessage({
        params: { model: 'openai:gpt-4', stream: false, messages: [] },
        inputFormat: outputFormat,
        outputFormat
      })
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!

      listener.onChunk({
        type: 'tool-input-available',
        toolCallId: 'call-1',
        toolName: 'weather',
        input: [1, 2]
      })
      listener.onChunk({ type: 'finish', finishReason: 'tool-calls' })
      await listener.onDone({} as any)

      await expect(pending).rejects.toThrow('Invalid tool arguments for weather: expected an object')
    }
  )

  it('rejects non-base64 Gemini file chunk before startup commitment', async () => {
    const pending = processMessage({
      params: { model: 'openai:gpt-4', stream: true, messages: [] },
      inputFormat: 'openai',
      outputFormat: 'gemini'
    })
    const settled = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )
    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const listener = captured.listener!

    listener.onChunk({
      type: 'file',
      mediaType: 'image/png',
      url: 'https://example.com/image.png'
    })

    const result = await settled
    expect('error' in result).toBe(true)
    expect((result as { error: Error }).error).toMatchObject({
      message: 'Generated Gemini file must contain base64 data'
    })
    expect(listener.isAlive?.()).toBe(false)
  })

  it('emits terminal SSE error frame when malformed tool-input-error or non-base64 file arrives after commitment', async () => {
    for (const badChunk of [
      {
        type: 'tool-input-error' as const,
        toolCallId: 'bad-call',
        toolName: 'read_file',
        input: null,
        errorText: 'Invalid tool arguments'
      },
      {
        type: 'file' as const,
        mediaType: 'image/png',
        url: 'https://example.com/image.png'
      }
    ]) {
      captured.listener = undefined
      const pending = processMessage({
        params: { model: 'openai:gpt-4', stream: true, messages: [] },
        inputFormat: 'openai',
        outputFormat: 'gemini'
      })
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!

      commit(listener)
      const res = await pending
      listener.onChunk(badChunk)

      const body = await readAll(res.body)
      expect(body).toContain('"error"')
      expect(body).not.toContain('data: [DONE]')
      expect(listener.isAlive?.()).toBe(false)
    }
  })
})

describe('processMessage (release and terminal callback invariants)', () => {
  it.each(['pre-commit-error', 'pre-commit-pause', 'pre-commit-adapter-error', 'non-streaming-error'] as const)(
    'invokes release exactly once without inflating semaphore capacity (%s)',
    async (scenario) => {
      const budget = new Semaphore(1)
      const [, semaphoreRelease] = await budget.acquire()
      const release = vi.fn(() => semaphoreRelease())
      const streaming = scenario !== 'non-streaming-error'

      const pending = processMessage(
        {
          params: { model: 'openai:gpt-4', stream: streaming, messages: [] },
          inputFormat: 'openai',
          outputFormat: 'openai'
        },
        release
      )
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!

      if (scenario === 'pre-commit-error' || scenario === 'non-streaming-error') {
        void listener.onError({
          status: 'error',
          error: { name: 'AI_APICallError', message: 'boom', stack: null, statusCode: 500 }
        } as any)
      } else if (scenario === 'pre-commit-pause') {
        await listener.onPaused({ status: 'paused' } as any)
      } else {
        listener.onChunk({
          type: 'tool-input-error',
          toolCallId: 'bad',
          toolName: 'read',
          input: undefined,
          errorText: 'Invalid tool arguments'
        })
      }

      await expect(pending).rejects.toBeDefined()
      expect(release).toHaveBeenCalledTimes(1)
      expect(budget.getValue()).toBe(1)
    }
  )

  it.each(['before-commit', 'after-commit'] as const)(
    'invokes onError and never onComplete on streaming failure (%s)',
    async (stage) => {
      const onError = vi.fn()
      const onComplete = vi.fn()
      const pending = processMessage({
        params: { model: 'openai:gpt-4', stream: true, messages: [] },
        inputFormat: 'openai',
        outputFormat: 'openai',
        onError,
        onComplete
      })
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!
      const error = { name: 'AI_APICallError', message: 'Upstream failed', stack: null, statusCode: 502 }

      if (stage === 'after-commit') {
        commit(listener)
        const res = await pending
        await listener.onError({ status: 'error', error } as any)
        const body = await readAll(res.body)
        expect(body).toContain('"error"')
      } else {
        await listener.onError({ status: 'error', error } as any)
        await expect(pending).rejects.toBe(error)
      }

      expect(onError).toHaveBeenCalledTimes(1)
      expect(onComplete).not.toHaveBeenCalled()
    }
  )

  it.each(['before-commit', 'after-commit'] as const)(
    'invokes onError and never onComplete on streaming idle-timeout pause (%s)',
    async (stage) => {
      const onError = vi.fn()
      const onComplete = vi.fn()
      const pending = processMessage({
        params: { model: 'openai:gpt-4', stream: true, messages: [] },
        inputFormat: 'openai',
        outputFormat: 'openai',
        onError,
        onComplete
      })
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!

      if (stage === 'after-commit') {
        commit(listener)
        const res = await pending
        await listener.onPaused({ status: 'paused' } as any)
        const body = await readAll(res.body)
        expect(body).toContain('"error"')
      } else {
        await listener.onPaused({ status: 'paused' } as any)
        await expect(pending).rejects.toMatchObject({ status: 504 })
      }

      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ status: 504 }))
      expect(onComplete).not.toHaveBeenCalled()
    }
  )

  it('invokes onComplete once on clean streaming completion even without prior semantic chunks', async () => {
    const onError = vi.fn()
    const onComplete = vi.fn()
    const release = vi.fn()
    const pending = processMessage(
      {
        params: { model: 'openai:gpt-4', stream: true, messages: [] },
        inputFormat: 'openai',
        outputFormat: 'openai',
        onError,
        onComplete
      },
      release
    )
    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const listener = captured.listener!

    listener.onChunk({ type: 'start' } as any)
    await listener.onDone({} as any)

    const res = await pending
    const body = await readAll(res.body)
    expect(body).toContain('[DONE]')
    expect(onComplete).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('does not invoke onComplete when a non-streaming request is aborted by client disconnect', async () => {
    const controller = new AbortController()
    const onComplete = vi.fn()
    const release = vi.fn()
    const pending = processMessage(
      {
        params: { model: 'openai:gpt-4', messages: [] },
        inputFormat: 'openai',
        outputFormat: 'openai',
        signal: controller.signal,
        onComplete
      },
      release
    )
    await vi.waitFor(() => expect(captured.listener).toBeDefined())

    controller.abort()
    await captured.listener!.onPaused({ status: 'paused' } as any)

    await pending
    expect(onComplete).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(1)
  })
})
