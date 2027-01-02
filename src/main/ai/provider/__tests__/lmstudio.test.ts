import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createExecutor } from '@cherrystudio/ai-core'
import * as transport from '@main/ai/utils/customFetch'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'

const { resolveApiKeyMock, getAuthConfigMock, getByProviderIdMock } = vi.hoisted(() => ({
  resolveApiKeyMock: vi.fn(),
  getAuthConfigMock: vi.fn(),
  getByProviderIdMock: vi.fn()
}))

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    resolveApiKey: resolveApiKeyMock,
    getAuthConfigForRuntime: getAuthConfigMock,
    getByProviderId: getByProviderIdMock
  }
}))

const { providerToAiSdkConfig } = await import('../config')

afterEach(() => {
  vi.restoreAllMocks()
})

beforeEach(() => {
  vi.clearAllMocks()
  resolveApiKeyMock.mockReturnValue({ value: '', apiKeySelection: { attribution: 'unknown' } })
  getAuthConfigMock.mockReturnValue(null)
})

function createLmStudioProvider(id: string = SystemProviderIds.lmstudio) {
  return makeProvider({
    id,
    presetProviderId: SystemProviderIds.lmstudio,
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: 'http://localhost:1234/v1',
        adapterFamily: 'openai-compatible'
      }
    }
  })
}

// Real 1x1 PNG/JPEG payloads: the OpenAI-compatible wire guard magic-sniffs
// `data:` heads declared as a sniffable image type, so dummy bytes would be
// replaced with the omitted-image note before the LM Studio strip runs.
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAAhQGAhKmMIQAAAABJRU5ErkJggg=='
const JPEG_1X1 = '/9j/4AAQSkZJRgABAQAAAABkYkNONE9zAAo='

function fakeSuccessResponse() {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-fake',
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  )
}

describe('LM Studio multi-image request compatibility', () => {
  it('strips data URI prefixes from every image while preserving count and order', async () => {
    const provider = createLmStudioProvider('lmstudio-local')
    const model = makeModel({
      id: 'lmstudio-local::vision-model',
      providerId: 'lmstudio-local',
      apiModelId: 'vision-model',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    const config = await providerToAiSdkConfig(provider, model)
    const fetchSpy = vi.fn().mockResolvedValue(fakeSuccessResponse())
    const executor = await createExecutor(
      config.providerId as Parameters<typeof createExecutor>[0],
      { ...config.providerSettings, fetch: fetchSpy } as Parameters<typeof createExecutor>[1]
    )
    const languageModel = await executor.languageModel('vision-model')

    await languageModel.doGenerate({
      prompt: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Compare these images' },
            { type: 'file', mediaType: 'image/png', data: PNG_1X1 },
            { type: 'file', mediaType: 'image/jpeg', data: JPEG_1X1 }
          ]
        }
      ]
    })

    const body = JSON.parse(fetchSpy.mock.calls[0][1].body)
    expect(body.messages[0].content).toEqual([
      { type: 'text', text: 'Compare these images' },
      { type: 'image_url', image_url: { url: PNG_1X1 } },
      { type: 'image_url', image_url: { url: JPEG_1X1 } }
    ])
  })

  it('keeps the existing single-image wire format', async () => {
    const provider = createLmStudioProvider()
    const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })
    const config = await providerToAiSdkConfig(provider, model)
    const fetchSpy = vi.fn().mockResolvedValue(fakeSuccessResponse())
    const executor = await createExecutor(
      config.providerId as Parameters<typeof createExecutor>[0],
      { ...config.providerSettings, fetch: fetchSpy } as Parameters<typeof createExecutor>[1]
    )
    const languageModel = await executor.languageModel('vision-model')

    await languageModel.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'file', mediaType: 'image/png', data: PNG_1X1 }] }]
    })

    const body = JSON.parse(fetchSpy.mock.calls[0][1].body)
    expect(body.messages[0].content).toEqual([
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_1X1}` } }
    ])
  })

  it('does not transform multi-image requests for other OpenAI-compatible providers', async () => {
    const provider = makeProvider({
      id: 'some-relay',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://relay.example.com/v1',
          adapterFamily: 'openai-compatible'
        }
      }
    })
    const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })
    const config = await providerToAiSdkConfig(provider, model)
    const fetchSpy = vi.fn().mockResolvedValue(fakeSuccessResponse())
    const executor = await createExecutor(
      config.providerId as Parameters<typeof createExecutor>[0],
      { ...config.providerSettings, fetch: fetchSpy } as Parameters<typeof createExecutor>[1]
    )
    const languageModel = await executor.languageModel('vision-model')

    await languageModel.doGenerate({
      prompt: [
        {
          role: 'user',
          content: [
            { type: 'file', mediaType: 'image/png', data: PNG_1X1 },
            { type: 'file', mediaType: 'image/jpeg', data: JPEG_1X1 }
          ]
        }
      ]
    })

    const body = JSON.parse(fetchSpy.mock.calls[0][1].body)
    expect(body.messages[0].content).toEqual([
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_1X1}` } },
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${JPEG_1X1}` } }
    ])
  })
})

function fakeAnthropicSuccessResponse(model = 'qwen-instance') {
  return Response.json({
    id: 'msg_fake',
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 4, output_tokens: 1 }
  })
}

function createLmStudioAnthropicProvider(id: string = SystemProviderIds.lmstudio, presetProviderId?: string) {
  return makeProvider({
    id,
    presetProviderId: presetProviderId ?? SystemProviderIds.lmstudio,
    defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    endpointConfigs: {
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
        baseUrl: 'http://localhost:1234',
        adapterFamily: 'anthropic'
      }
    }
  })
}

describe('LM Studio Anthropic Messages max_tokens compatibility', () => {
  it('rejects a 32 MiB Messages body when injecting max_tokens puts it over the limit', async () => {
    const provider = createLmStudioAnthropicProvider()
    const model = makeModel({ providerId: provider.id, endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] })
    const send = vi.spyOn(transport, 'customFetch').mockResolvedValue(Response.json({ models: [] }))
    const config = await providerToAiSdkConfig(provider, model)
    const body = JSON.stringify({ model: 'qwen-instance', messages: [{ role: 'user', content: '' }] })
    const response = config.providerSettings.fetch!('http://localhost:1234/v1/messages', {
      method: 'POST',
      body: body.replace('""', `"${'a'.repeat(32 * 1024 * 1024 - body.length)}"`)
    })

    await expect(response).rejects.toMatchObject({ statusCode: 413 })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toBe('http://localhost:1234/api/v1/models')
  })

  it('resolves the active loaded context window via /api/v1/models when max_tokens is omitted', async () => {
    const provider = createLmStudioAnthropicProvider('lmstudio-local')
    const model = makeModel({
      id: 'lmstudio-local::qwen-instance',
      providerId: 'lmstudio-local',
      apiModelId: 'qwen-instance',
      contextWindow: 32768,
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = []
    vi.spyOn(transport, 'customFetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/v1/models')) {
        calls.push({ url })
        return Response.json({
          models: [
            {
              key: 'qwen-model',
              max_context_length: 32768,
              loaded_instances: [{ id: 'qwen-instance', config: { context_length: 4096 } }]
            }
          ]
        })
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push({ url, body })
      return fakeAnthropicSuccessResponse()
    })

    const config = await providerToAiSdkConfig(provider, model)
    const executor = await createExecutor(
      config.providerId as Parameters<typeof createExecutor>[0],
      config.providerSettings as Parameters<typeof createExecutor>[1]
    )
    const languageModel = await executor.languageModel('qwen-instance')

    await languageModel.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hi' }] }]
    })

    expect(calls).toHaveLength(2)
    expect(calls[0].url).toBe('http://localhost:1234/api/v1/models')
    expect(calls[1].url).toBe('http://localhost:1234/v1/messages')
    expect(calls[1].body?.max_tokens).toBe(3276)
  })

  it('skips /api/v1/models when an explicit maxOutputTokens is supplied', async () => {
    const provider = createLmStudioAnthropicProvider()
    const model = makeModel({
      apiModelId: 'qwen-instance',
      contextWindow: 32768,
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = []
    vi.spyOn(transport, 'customFetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
      calls.push({ url, body })
      return fakeAnthropicSuccessResponse()
    })

    const config = await providerToAiSdkConfig(provider, model)
    const executor = await createExecutor(
      config.providerId as Parameters<typeof createExecutor>[0],
      config.providerSettings as Parameters<typeof createExecutor>[1]
    )
    const languageModel = await executor.languageModel('qwen-instance')

    await languageModel.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hi' }] }],
      maxOutputTokens: 128
    })

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('http://localhost:1234/v1/messages')
    expect(calls[0].body?.max_tokens).toBe(128)
  })

  it('keeps max_tokens omitted for unknown non-Claude models on other Anthropic-compatible providers', async () => {
    const provider = makeProvider({
      id: 'some-anthropic-relay',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          baseUrl: 'https://relay.example.com',
          adapterFamily: 'anthropic'
        }
      }
    })
    const model = makeModel({
      apiModelId: 'qwen-instance',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = []
    vi.spyOn(transport, 'customFetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
      calls.push({ url, body })
      return fakeAnthropicSuccessResponse()
    })

    const config = await providerToAiSdkConfig(provider, model)
    const executor = await createExecutor(
      config.providerId as Parameters<typeof createExecutor>[0],
      config.providerSettings as Parameters<typeof createExecutor>[1]
    )
    const languageModel = await executor.languageModel('qwen-instance')

    await languageModel.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hi' }] }]
    })

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://relay.example.com/v1/messages')
    expect(calls[0].body).not.toHaveProperty('max_tokens')
  })
})
