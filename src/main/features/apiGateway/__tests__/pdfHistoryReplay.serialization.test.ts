import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createAzure } from '@ai-sdk/azure'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { MessageCreateParams } from '@anthropic-ai/sdk/resources/messages'
import { generateText } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { makeModel, makeProvider } from '@main/ai/__tests__/fixtures'
import { toModelMessages } from '@main/ai/messages/messageRules'
import { BaseService } from '@main/core/lifecycle'
import { createUniqueModelId, ENDPOINT_TYPE, MODEL_CAPABILITY, type Model } from '@shared/data/types/model'
import type { AuthConfig, Provider } from '@shared/data/types/provider'

const {
  mockGetProvider,
  mockGetAuthConfig,
  mockResolveApiKey,
  mockListModels,
  mockIsInternalRequest,
  mockGetAgentSessionId
} = vi.hoisted(() => ({
  mockGetProvider: vi.fn<(providerId: string) => Provider>(),
  mockGetAuthConfig: vi.fn<(providerId: string) => AuthConfig | null>(),
  mockResolveApiKey: vi.fn(),
  mockListModels: vi.fn<() => Model[]>(),
  mockIsInternalRequest: vi.fn<(headers: Headers) => boolean>(),
  mockGetAgentSessionId: vi.fn<(headers: Headers) => string | undefined>()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  const overrides = {
    ...defaultServiceInstances,
    ApiGatewayService: {
      isInternalRequest: mockIsInternalRequest,
      getAgentSessionId: mockGetAgentSessionId,
      getCredentialScope: () => undefined
    },
    CacheService: { get: () => undefined, set: () => undefined }
  }
  return mockApplicationFactory(overrides)
})
vi.mock('@data/services/ProviderService', () => ({
  providerService: {
    getByProviderId: mockGetProvider,
    getAuthConfig: mockGetAuthConfig,
    resolveApiKey: mockResolveApiKey
  }
}))
vi.mock('@data/services/ModelService', () => ({
  modelService: { list: mockListModels }
}))
vi.mock('@logger', () => ({
  loggerService: { withContext: vi.fn(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })) }
}))

import { providerToAiSdkConfig } from '@main/ai/provider/config'

import { prepareGatewayMessage } from '../prepareGatewayMessage'

// Minimal valid PDF header/footer matching the reproduction payload shape.
const PDF_BASE64 = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').toString('base64')
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='

type ChatMessageBody = { role?: string; content?: unknown }
type CapturedRequest = { body: Record<string, unknown>; status: number }

function registerRoute(provider: Provider, model: Model): void {
  mockGetProvider.mockImplementation((providerId) => {
    if (providerId === provider.id) return provider
    throw new Error(`Provider not found: ${providerId}`)
  })
  mockListModels.mockReturnValue([model])
}

function pdfReadHistory(modelAddress: string): MessageCreateParams {
  return {
    model: modelAddress,
    max_tokens: 1024,
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path']
        }
      }
    ],
    messages: [
      { role: 'user', content: 'Summarize the attached PDF.' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_pdf_1', name: 'Read', input: { file_path: '/tmp/report.pdf' } }]
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_pdf_1',
            content: [
              { type: 'text', text: 'PDF pages: 1' },
              {
                type: 'document',
                title: 'report.pdf',
                source: { type: 'base64', media_type: 'application/pdf', data: PDF_BASE64 }
              }
            ]
          }
        ]
      },
      { role: 'user', content: 'Continue our conversation.' }
    ]
  }
}

function createDeepSeekContractFetch(): { fetch: typeof fetch; captured: CapturedRequest[] } {
  const captured: CapturedRequest[] = []
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    const messages = Array.isArray(body.messages) ? (body.messages as ChatMessageBody[]) : []
    for (let i = 0; i < messages.length; i++) {
      const content = messages[i]?.content
      if (!Array.isArray(content)) continue
      for (let j = 0; j < content.length; j++) {
        const block = content[j] as Record<string, unknown> | null
        if (!block || block.type !== 'file') continue
        if (typeof block.file_id !== 'string' && typeof block.file_data !== 'string') {
          captured.push({ body, status: 400 })
          return new Response(
            JSON.stringify({
              error: {
                message: `.messages[${i}].content[${j}]: file must have a file_id or file_data (request_id: local-fixture)`,
                type: 'invalid_request_error'
              }
            }),
            { status: 400, headers: { 'content-type': 'application/json' } }
          )
        }
      }
    }
    captured.push({ body, status: 200 })
    return Response.json({
      id: 'chatcmpl_fixture',
      object: 'chat.completion',
      created: 0,
      model: String(body.model ?? 'deepseek-chat'),
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'Recovered' },
          finish_reason: 'stop'
        }
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    })
  }
  return { fetch: fetchImpl, captured }
}

function findFileBlocks(messages: ChatMessageBody[]): Array<Record<string, unknown>> {
  return messages.flatMap((msg) =>
    Array.isArray(msg.content)
      ? msg.content.filter(
          (block): block is Record<string, unknown> =>
            typeof block === 'object' && block !== null && (block as Record<string, unknown>).type === 'file'
        )
      : []
  )
}

function customDeepSeekRoute(capabilities: Model['capabilities'] = []) {
  const provider = makeProvider({
    id: 'custom-deepseek',
    name: 'Custom DeepSeek',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: 'https://deepseek.fixture.invalid/v1'
      }
    }
  })
  const model = makeModel({
    id: createUniqueModelId(provider.id, 'deepseek-chat'),
    providerId: provider.id,
    apiModelId: 'deepseek-chat',
    name: 'deepseek-chat',
    endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
    capabilities
  })
  return { provider, model, modelAddress: `${provider.id}:${model.apiModelId}` }
}

beforeEach(() => {
  BaseService.resetInstances()
  vi.clearAllMocks()
  mockIsInternalRequest.mockReturnValue(true)
  mockGetAgentSessionId.mockReturnValue(undefined)
  mockGetAuthConfig.mockReturnValue(null)
  mockResolveApiKey.mockReturnValue({
    value: 'test-key',
    apiKeySelection: { attribution: 'explicit', id: 'k', masked: 't***' }
  })
})

describe('PDF history replay gateway serialization', () => {
  it('downgrades existing PDF Read tool_result history on custom OpenAI-compatible Chat Completions routes', async () => {
    const { provider, model, modelAddress } = customDeepSeekRoute()
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: pdfReadHistory(modelAddress),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const sdkConfig = await providerToAiSdkConfig(provider, prepared.model, {
      resolvedEndpoint: prepared.endpoint,
      routeOnly: true
    })
    expect(sdkConfig.providerId).toBe('openai-compatible')
    const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
    const { fetch, captured } = createDeepSeekContractFetch()
    const sdkModel = createOpenAICompatible({
      ...(sdkConfig.providerSettings as Parameters<typeof createOpenAICompatible>[0]),
      fetch
    }).chatModel(prepared.modelId)

    const result = await generateText({
      model: sdkModel,
      messages: prompt,
      tools: prepared.callOverrides.tools,
      maxRetries: 0
    })

    expect(result.text).toBe('Recovered')
    expect(captured).toHaveLength(1)
    expect(captured[0].status).toBe(200)
    const sentMessages = (captured[0].body.messages ?? []) as ChatMessageBody[]
    expect(findFileBlocks(sentMessages)).toEqual([])
    const toolMessage = sentMessages.find((msg) => msg.role === 'tool')
    expect(String(toolMessage?.content ?? '')).toContain('PDF pages: 1')
    expect(String(toolMessage?.content ?? '')).toContain('omitted')
    expect(JSON.stringify(captured[0].body)).not.toContain(PDF_BASE64)
  })

  it('downgrades top-level user PDF document blocks on external /v1/messages requests to custom OpenAI-compatible routes', async () => {
    mockIsInternalRequest.mockReturnValue(false)
    const { provider, model, modelAddress } = customDeepSeekRoute()
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: {
        model: modelAddress,
        max_tokens: 1024,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Read this.' },
              {
                type: 'document',
                title: 'spec.pdf',
                source: { type: 'base64', media_type: 'application/pdf', data: PDF_BASE64 }
              }
            ]
          }
        ]
      } satisfies MessageCreateParams,
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
    const { fetch, captured } = createDeepSeekContractFetch()
    const sdkModel = createOpenAICompatible({
      name: provider.id,
      baseURL: 'https://deepseek.fixture.invalid/v1',
      apiKey: 'test-key',
      fetch
    }).chatModel('deepseek-chat')

    const result = await generateText({ model: sdkModel, messages: prompt, maxRetries: 0 })

    expect(result.text).toBe('Recovered')
    expect(captured[0].status).toBe(200)
    const sentMessages = (captured[0].body.messages ?? []) as ChatMessageBody[]
    expect(findFileBlocks(sentMessages)).toEqual([])
    expect(JSON.stringify(captured[0].body)).not.toContain(PDF_BASE64)
  })

  it('passes the text-only control on the custom OpenAI-compatible route', async () => {
    const { provider, model, modelAddress } = customDeepSeekRoute()
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: {
        model: modelAddress,
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'Hello without PDF.' }]
      } satisfies MessageCreateParams,
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
    const { fetch, captured } = createDeepSeekContractFetch()
    const sdkModel = createOpenAICompatible({
      name: provider.id,
      baseURL: 'https://deepseek.fixture.invalid/v1',
      apiKey: 'test-key',
      fetch
    }).chatModel('deepseek-chat')

    const result = await generateText({ model: sdkModel, messages: prompt, maxRetries: 0 })

    expect(result.text).toBe('Recovered')
    expect(captured[0].status).toBe(200)
  })

  it('preserves image Read tool_result relocation and image_url serialization on custom OpenAI-compatible routes', async () => {
    const { provider, model, modelAddress } = customDeepSeekRoute([MODEL_CAPABILITY.IMAGE_RECOGNITION])
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: {
        model: modelAddress,
        max_tokens: 1024,
        tools: [{ name: 'Read', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } }],
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_img_1', name: 'Read', input: { file_path: '/tmp/shot.png' } }]
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_img_1',
                content: [
                  { type: 'text', text: 'image read' },
                  { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_BASE64 } }
                ]
              }
            ]
          }
        ]
      } satisfies MessageCreateParams,
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
    const { fetch, captured } = createDeepSeekContractFetch()
    const sdkModel = createOpenAICompatible({
      name: provider.id,
      baseURL: 'https://deepseek.fixture.invalid/v1',
      apiKey: 'test-key',
      fetch
    }).chatModel('deepseek-chat')

    const result = await generateText({
      model: sdkModel,
      messages: prompt,
      tools: prepared.callOverrides.tools,
      maxRetries: 0
    })

    expect(result.text).toBe('Recovered')
    expect(captured[0].status).toBe(200)
    const sentMessages = (captured[0].body.messages ?? []) as ChatMessageBody[]
    const serialized = JSON.stringify(sentMessages)
    expect(serialized).toContain('image=1')
    expect(serialized).toContain(`data:image/png;base64,${PNG_BASE64}`)
  })

  it('preserves native PDF document serialization for Anthropic direct', async () => {
    const provider = makeProvider({
      id: 'anthropic',
      name: 'Anthropic',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: { 'anthropic-messages': { adapterFamily: 'anthropic' } }
    })
    const model = makeModel({
      id: createUniqueModelId(provider.id, 'claude-sonnet-4-5'),
      providerId: provider.id,
      apiModelId: 'claude-sonnet-4-5',
      name: 'claude-sonnet-4-5',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: pdfReadHistory(`${provider.id}:${model.apiModelId}`),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
    let body: Record<string, unknown> | undefined
    const sdkModel = createAnthropic({
      apiKey: 'test-key',
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          id: 'msg_pdf_ok',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'OK' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 }
        })
      }
    })('claude-sonnet-4-5')

    await generateText({ model: sdkModel, messages: prompt, tools: prepared.callOverrides.tools, maxRetries: 0 })

    expect(JSON.stringify(body)).toContain('"type":"document"')
    expect(JSON.stringify(body)).toContain('"media_type":"application/pdf"')
    expect(JSON.stringify(body)).toContain(PDF_BASE64)
  })

  it('preserves native PDF input_file serialization for OpenAI Responses', async () => {
    mockIsInternalRequest.mockReturnValue(false)
    const provider = makeProvider({
      id: 'openai',
      name: 'OpenAI',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: { 'openai-responses': { adapterFamily: 'openai' } }
    })
    const model = makeModel({
      id: createUniqueModelId(provider.id, 'gpt-5'),
      providerId: provider.id,
      apiModelId: 'gpt-5',
      name: 'gpt-5',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
    })
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: pdfReadHistory(`${provider.id}:${model.apiModelId}`),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
    let body: Record<string, unknown> | undefined
    const sdkModel = createOpenAI({
      apiKey: 'test-key',
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          id: 'resp_pdf_ok',
          object: 'response',
          created_at: 0,
          status: 'completed',
          model: 'gpt-5',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'OK', annotations: [] }]
            }
          ],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
        })
      }
    }).responses('gpt-5')

    await generateText({ model: sdkModel, messages: prompt, tools: prepared.callOverrides.tools, maxRetries: 0 })

    expect(JSON.stringify(body)).toContain('"type":"input_file"')
    expect(JSON.stringify(body)).toContain(`"file_data":"data:application/pdf;base64,${PDF_BASE64}"`)
  })

  it('preserves native PDF inlineData serialization for Google Gemini', async () => {
    mockIsInternalRequest.mockReturnValue(false)
    const provider = makeProvider({
      id: 'gemini',
      name: 'Gemini',
      defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      endpointConfigs: { 'google-generate-content': { adapterFamily: 'google' } }
    })
    const model = makeModel({
      id: createUniqueModelId(provider.id, 'gemini-2.5-pro'),
      providerId: provider.id,
      apiModelId: 'gemini-2.5-pro',
      name: 'gemini-2.5-pro',
      endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]
    })
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: pdfReadHistory(`${provider.id}:${model.apiModelId}`),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
    let body: Record<string, unknown> | undefined
    const sdkModel = createGoogleGenerativeAI({
      apiKey: 'test-key',
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
        })
      }
    })('gemini-2.5-pro')

    await generateText({ model: sdkModel, messages: prompt, tools: prepared.callOverrides.tools, maxRetries: 0 })

    expect(JSON.stringify(body)).toContain('"mimeType":"application/pdf"')
    expect(JSON.stringify(body)).toContain(PDF_BASE64)
  })

  it('preserves native PDF FileUIPart for Vertex AI Anthropic Claude routes', async () => {
    const provider = makeProvider({
      id: 'vertexai',
      name: 'VertexAI',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: { 'anthropic-messages': { adapterFamily: 'google-vertex-anthropic' } }
    })
    const model = makeModel({
      id: createUniqueModelId(provider.id, 'claude-sonnet-4-5'),
      providerId: provider.id,
      apiModelId: 'claude-sonnet-4-5',
      name: 'claude-sonnet-4-5',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: pdfReadHistory(`${provider.id}:${model.apiModelId}`),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })

    const pdfParts = prepared.messages.flatMap((msg) =>
      msg.parts.filter((part) => part.type === 'file' && part.mediaType === 'application/pdf')
    )
    expect(pdfParts).toHaveLength(1)
  })

  it('preserves native PDF for Azure Claude preset on openai-chat-completions matching providerToAiSdkConfig', async () => {
    const provider = makeProvider({
      id: 'azure-openai',
      name: 'Azure OpenAI',
      authType: 'iam-azure',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://myres.openai.azure.com',
          adapterFamily: 'azure'
        }
      }
    })
    const model = makeModel({
      id: createUniqueModelId(provider.id, 'claude-sonnet-4-5'),
      providerId: provider.id,
      apiModelId: 'claude-sonnet-4-5',
      name: 'claude-sonnet-4-5',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: pdfReadHistory(`${provider.id}:${model.apiModelId}`),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const sdkConfig = await providerToAiSdkConfig(provider, prepared.model, {
      resolvedEndpoint: prepared.endpoint,
      routeOnly: true
    })

    expect(sdkConfig.providerId).toBe('azure-anthropic')
    const pdfParts = prepared.messages.flatMap((msg) =>
      msg.parts.filter((part) => part.type === 'file' && part.mediaType === 'application/pdf')
    )
    expect(pdfParts).toHaveLength(1)
    expect(JSON.stringify(prepared.messages)).not.toContain('omitted because this endpoint')

    const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
    let body: Record<string, unknown> | undefined
    const sdkModel = createAnthropic({
      ...(sdkConfig.providerSettings as Parameters<typeof createAnthropic>[0]),
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          id: 'msg_azure_pdf_ok',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'OK' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 }
        })
      }
    })(prepared.modelId)

    await generateText({ model: sdkModel, messages: prompt, tools: prepared.callOverrides.tools, maxRetries: 0 })

    expect(JSON.stringify(body)).toContain('"type":"document"')
    expect(JSON.stringify(body)).toContain('"media_type":"application/pdf"')
    expect(JSON.stringify(body)).toContain(PDF_BASE64)
  })

  it('preserves native PDF input_file serialization for Azure Responses custom deployment alias matching providerToAiSdkConfig', async () => {
    const provider = makeProvider({
      id: 'azure-openai',
      name: 'Azure OpenAI',
      authType: 'iam-azure',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
          baseUrl: 'https://myres.openai.azure.com',
          adapterFamily: 'azure-responses'
        }
      }
    })
    const model = makeModel({
      id: createUniqueModelId(provider.id, 'production'),
      providerId: provider.id,
      apiModelId: 'production',
      name: 'production',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
    })
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: pdfReadHistory(`${provider.id}:${model.apiModelId}`),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const sdkConfig = await providerToAiSdkConfig(provider, prepared.model, {
      resolvedEndpoint: prepared.endpoint,
      routeOnly: true
    })

    expect(sdkConfig.providerId).toBe('azure-responses')
    expect(JSON.stringify(prepared.messages)).not.toContain('omitted because this endpoint')

    const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
    let body: Record<string, unknown> | undefined
    const sdkModel = createAzure({
      ...(sdkConfig.providerSettings as Parameters<typeof createAzure>[0]),
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          id: 'resp_azure_pdf_ok',
          object: 'response',
          created_at: 0,
          status: 'completed',
          model: 'production',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'OK', annotations: [] }]
            }
          ],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
        })
      }
    }).responses(prepared.modelId)

    await generateText({ model: sdkModel, messages: prompt, tools: prepared.callOverrides.tools, maxRetries: 0 })

    expect(JSON.stringify(body)).toContain('"type":"input_file"')
    expect(JSON.stringify(body)).toContain(`"file_data":"data:application/pdf;base64,${PDF_BASE64}"`)
  })

  it('preserves native PDF for Vertex AI Claude on default google-generate-content matching providerToAiSdkConfig', async () => {
    mockGetAuthConfig.mockImplementation((providerId) =>
      providerId === 'vertexai' ? { type: 'iam-gcp', project: 'test-proj', location: 'us-east5' } : null
    )
    const provider = makeProvider({
      id: 'vertexai',
      name: 'VertexAI',
      authType: 'iam-gcp',
      defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      endpointConfigs: {
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { adapterFamily: 'google-vertex' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'google-vertex-anthropic' }
      }
    })
    const model = makeModel({
      id: createUniqueModelId(provider.id, 'claude-sonnet-4-5'),
      providerId: provider.id,
      apiModelId: 'claude-sonnet-4-5',
      name: 'claude-sonnet-4-5',
      endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]
    })
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: pdfReadHistory(`${provider.id}:${model.apiModelId}`),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const sdkConfig = await providerToAiSdkConfig(provider, prepared.model, {
      resolvedEndpoint: prepared.endpoint,
      routeOnly: true
    })

    expect(prepared.endpoint.endpointType).toBe(ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)
    expect(sdkConfig.providerId).toBe('google-vertex-anthropic')
    const pdfParts = prepared.messages.flatMap((msg) =>
      msg.parts.filter((part) => part.type === 'file' && part.mediaType === 'application/pdf')
    )
    expect(pdfParts).toHaveLength(1)
    expect(JSON.stringify(prepared.messages)).not.toContain('omitted because this endpoint')
  })

  it('preserves native PDF for AWS Bedrock catalog Claude cross-region ID matching providerToAiSdkConfig', async () => {
    mockGetAuthConfig.mockImplementation((providerId) =>
      providerId === 'aws-bedrock'
        ? { type: 'iam-aws', region: 'us-east-1', accessKeyId: 'AKIA', secretAccessKey: 'secret' }
        : null
    )
    const provider = makeProvider({
      id: 'aws-bedrock',
      name: 'AWS Bedrock',
      authType: 'iam-aws',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'bedrock' }
      }
    })
    const model = makeModel({
      id: createUniqueModelId(provider.id, 'global.anthropic.claude-sonnet-4-6'),
      providerId: provider.id,
      apiModelId: 'global.anthropic.claude-sonnet-4-6',
      name: 'Claude Sonnet 4.6',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: pdfReadHistory(`${provider.id}:${model.apiModelId}`),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const sdkConfig = await providerToAiSdkConfig(provider, prepared.model, {
      resolvedEndpoint: prepared.endpoint,
      routeOnly: true
    })

    expect(sdkConfig.providerId).toBe('bedrock')
    const pdfParts = prepared.messages.flatMap((msg) =>
      msg.parts.filter((part) => part.type === 'file' && part.mediaType === 'application/pdf')
    )
    expect(pdfParts).toHaveLength(1)
    expect(JSON.stringify(prepared.messages)).not.toContain('omitted because this endpoint')

    const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
    let body: Record<string, unknown> | undefined
    const sdkModel = createAmazonBedrock({
      ...(sdkConfig.providerSettings as Parameters<typeof createAmazonBedrock>[0]),
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          output: { message: { role: 'assistant', content: [{ text: 'OK' }] } },
          stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
        })
      }
    })(prepared.modelId)

    await generateText({ model: sdkModel, messages: prompt, tools: prepared.callOverrides.tools, maxRetries: 0 })

    const messages = (body?.messages ?? []) as Array<{ content?: Array<Record<string, unknown>> }>
    const docBlock = messages
      .flatMap((msg) => msg.content ?? [])
      .find((part) => typeof part.document === 'object' && part.document !== null)?.document as
      | { format?: string; name?: string; source?: { bytes?: string } }
      | undefined
    expect(docBlock?.format).toBe('pdf')
    expect(docBlock?.name).toBe('document-1')
    expect(docBlock?.name).toMatch(/^[A-Za-z0-9\s\-()[\]]+$/)
    expect(docBlock?.source?.bytes).toBe(PDF_BASE64)
  })

  it.each(['amazon.nova-lite-v1:0', 'us.amazon.nova-lite-v1:0'] as const)(
    'preserves native PDF for AWS Bedrock multimodal Nova model %s matching providerToAiSdkConfig',
    async (apiModelId) => {
      mockGetAuthConfig.mockImplementation((providerId) =>
        providerId === 'aws-bedrock'
          ? { type: 'iam-aws', region: 'us-east-1', accessKeyId: 'AKIA', secretAccessKey: 'secret' }
          : null
      )
      const provider = makeProvider({
        id: 'aws-bedrock',
        name: 'AWS Bedrock',
        authType: 'iam-aws',
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'bedrock' }
        }
      })
      const model = makeModel({
        id: createUniqueModelId(provider.id, apiModelId),
        providerId: provider.id,
        apiModelId,
        name: apiModelId,
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
      })
      registerRoute(provider, model)

      const prepared = await prepareGatewayMessage({
        params: pdfReadHistory(`${provider.id}:${model.apiModelId}`),
        inputFormat: 'anthropic',
        outputFormat: 'anthropic',
        requestHeaders: new Headers()
      })
      const sdkConfig = await providerToAiSdkConfig(provider, prepared.model, {
        resolvedEndpoint: prepared.endpoint,
        routeOnly: true
      })

      expect(sdkConfig.providerId).toBe('bedrock')
      const pdfParts = prepared.messages.flatMap((msg) =>
        msg.parts.filter((part) => part.type === 'file' && part.mediaType === 'application/pdf')
      )
      expect(pdfParts).toHaveLength(1)
      expect(JSON.stringify(prepared.messages)).not.toContain('omitted because this endpoint')

      const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
      let body: Record<string, unknown> | undefined
      const sdkModel = createAmazonBedrock({
        ...(sdkConfig.providerSettings as Parameters<typeof createAmazonBedrock>[0]),
        fetch: async (_input, init) => {
          body = JSON.parse(String(init?.body)) as Record<string, unknown>
          return Response.json({
            output: { message: { role: 'assistant', content: [{ text: 'OK' }] } },
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
          })
        }
      })(prepared.modelId)

      await generateText({ model: sdkModel, messages: prompt, tools: prepared.callOverrides.tools, maxRetries: 0 })

      const messages = (body?.messages ?? []) as Array<{ content?: Array<Record<string, unknown>> }>
      const docBlock = messages
        .flatMap((msg) => msg.content ?? [])
        .find((part) => typeof part.document === 'object' && part.document !== null)?.document as
        | { format?: string; name?: string; source?: { bytes?: string } }
        | undefined
      expect(docBlock?.format).toBe('pdf')
      expect(docBlock?.name).toBe('document-1')
      expect(docBlock?.name).toMatch(/^[A-Za-z0-9\s\-()[\]]+$/)
      expect(docBlock?.source?.bytes).toBe(PDF_BASE64)
    }
  )

  it('downgrades PDF for AWS Bedrock text-only Nova Micro model', async () => {
    mockGetAuthConfig.mockImplementation((providerId) =>
      providerId === 'aws-bedrock'
        ? { type: 'iam-aws', region: 'us-east-1', accessKeyId: 'AKIA', secretAccessKey: 'secret' }
        : null
    )
    const provider = makeProvider({
      id: 'aws-bedrock',
      name: 'AWS Bedrock',
      authType: 'iam-aws',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'bedrock' }
      }
    })
    const model = makeModel({
      id: createUniqueModelId(provider.id, 'amazon.nova-micro-v1:0'),
      providerId: provider.id,
      apiModelId: 'amazon.nova-micro-v1:0',
      name: 'Amazon Nova Micro',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: pdfReadHistory(`${provider.id}:${model.apiModelId}`),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const sdkConfig = await providerToAiSdkConfig(provider, prepared.model, {
      resolvedEndpoint: prepared.endpoint,
      routeOnly: true
    })

    expect(sdkConfig.providerId).toBe('bedrock')
    const pdfParts = prepared.messages.flatMap((msg) =>
      msg.parts.filter((part) => part.type === 'file' && part.mediaType === 'application/pdf')
    )
    expect(pdfParts).toEqual([])
    expect(JSON.stringify(prepared.messages)).toContain('omitted')

    const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
    let body: Record<string, unknown> | undefined
    const sdkModel = createAmazonBedrock({
      ...(sdkConfig.providerSettings as Parameters<typeof createAmazonBedrock>[0]),
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          output: { message: { role: 'assistant', content: [{ text: 'OK' }] } },
          stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
        })
      }
    })(prepared.modelId)

    await generateText({ model: sdkModel, messages: prompt, tools: prepared.callOverrides.tools, maxRetries: 0 })

    expect(JSON.stringify(body)).not.toContain(PDF_BASE64)
  })

  it('preserves native PDF for Azure Anthropic custom deployment alias matching providerToAiSdkConfig', async () => {
    const provider = makeProvider({
      id: 'azure-openai',
      name: 'Azure OpenAI',
      authType: 'iam-azure',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          baseUrl: 'https://myres.openai.azure.com'
        }
      }
    })
    const model = makeModel({
      id: createUniqueModelId(provider.id, 'my-claude-deployment'),
      providerId: provider.id,
      apiModelId: 'my-claude-deployment',
      name: 'my-claude-deployment',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: pdfReadHistory(`${provider.id}:${model.apiModelId}`),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const sdkConfig = await providerToAiSdkConfig(provider, prepared.model, {
      resolvedEndpoint: prepared.endpoint,
      routeOnly: true
    })

    expect(sdkConfig.providerId).toBe('azure-anthropic')
    const pdfParts = prepared.messages.flatMap((msg) =>
      msg.parts.filter((part) => part.type === 'file' && part.mediaType === 'application/pdf')
    )
    expect(pdfParts).toHaveLength(1)
    expect(JSON.stringify(prepared.messages)).not.toContain('omitted because this endpoint')

    const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
    let body: Record<string, unknown> | undefined
    const sdkModel = createAnthropic({
      ...(sdkConfig.providerSettings as Parameters<typeof createAnthropic>[0]),
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          id: 'msg_azure_custom_pdf_ok',
          type: 'message',
          role: 'assistant',
          model: 'my-claude-deployment',
          content: [{ type: 'text', text: 'OK' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 }
        })
      }
    })(prepared.modelId)

    await generateText({ model: sdkModel, messages: prompt, tools: prepared.callOverrides.tools, maxRetries: 0 })

    expect(JSON.stringify(body)).toContain('"type":"document"')
    expect(JSON.stringify(body)).toContain('"media_type":"application/pdf"')
    expect(JSON.stringify(body)).toContain(PDF_BASE64)
  })

  it('preserves native PDF input_file serialization for Azure Responses deployment named gpt-4o-image-analysis', async () => {
    const provider = makeProvider({
      id: 'azure-openai',
      name: 'Azure OpenAI',
      authType: 'iam-azure',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
          baseUrl: 'https://myres.openai.azure.com',
          adapterFamily: 'azure-responses'
        }
      }
    })
    const model = makeModel({
      id: createUniqueModelId(provider.id, 'gpt-4o-image-analysis'),
      providerId: provider.id,
      apiModelId: 'gpt-4o-image-analysis',
      name: 'gpt-4o-image-analysis',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
    })
    registerRoute(provider, model)

    const prepared = await prepareGatewayMessage({
      params: pdfReadHistory(`${provider.id}:${model.apiModelId}`),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    const sdkConfig = await providerToAiSdkConfig(provider, prepared.model, {
      resolvedEndpoint: prepared.endpoint,
      routeOnly: true
    })

    expect(sdkConfig.providerId).toBe('azure-responses')
    expect(JSON.stringify(prepared.messages)).not.toContain('omitted because this endpoint')

    const prompt = await toModelMessages(prepared.messages, undefined, prepared.callOverrides.tools)
    let body: Record<string, unknown> | undefined
    const sdkModel = createAzure({
      ...(sdkConfig.providerSettings as Parameters<typeof createAzure>[0]),
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          id: 'resp_azure_gpt4o_img_alias_pdf_ok',
          object: 'response',
          created_at: 0,
          status: 'completed',
          model: 'gpt-4o-image-analysis',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'OK', annotations: [] }]
            }
          ],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
        })
      }
    }).responses(prepared.modelId)

    await generateText({ model: sdkModel, messages: prompt, tools: prepared.callOverrides.tools, maxRetries: 0 })

    expect(JSON.stringify(body)).toContain('"type":"input_file"')
    expect(JSON.stringify(body)).toContain(`"file_data":"data:application/pdf;base64,${PDF_BASE64}"`)
  })
})
