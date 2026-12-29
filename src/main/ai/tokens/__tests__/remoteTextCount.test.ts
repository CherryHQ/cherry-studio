import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

const mocks = vi.hoisted(() => ({
  tryRemoteAnthropicCount: vi.fn(),
  providerToAiSdkConfig: vi.fn()
}))

vi.mock('../remoteAnthropicCount', () => ({
  tryRemoteAnthropicCount: mocks.tryRemoteAnthropicCount
}))

vi.mock('@main/ai/provider/config', () => ({
  providerToAiSdkConfig: mocks.providerToAiSdkConfig
}))

import { createTextTokenCounter, tryRemoteTextTokenCount } from '../remoteTextCount'

const anthropicProvider = {
  providerId: 'anthropic',
  name: 'Anthropic',
  defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
} as unknown as Provider
const anthropicModel = {
  id: 'anthropic::claude-sonnet',
  providerId: 'anthropic',
  modelId: 'claude-sonnet',
  name: 'Claude Sonnet',
  endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
} as unknown as Model

const geminiProvider = {
  providerId: 'gemini',
  name: 'Gemini',
  defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
} as unknown as Provider
const geminiModel = {
  id: 'gemini::models/gemini-2.5-pro',
  providerId: 'gemini',
  modelId: 'models/gemini-2.5-pro',
  name: 'Gemini 2.5 Pro',
  endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]
} as unknown as Model

const openaiResponsesProvider = {
  providerId: 'openai',
  name: 'OpenAI',
  defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES
} as unknown as Provider
const openaiResponsesModel = {
  id: 'openai::gpt-5',
  providerId: 'openai',
  modelId: 'gpt-5',
  name: 'GPT-5',
  endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
} as unknown as Model

const openaiChatProvider = {
  providerId: 'deepseek',
  name: 'DeepSeek',
  defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
} as unknown as Provider
const openaiChatModel = {
  id: 'deepseek::deepseek-chat',
  providerId: 'deepseek',
  modelId: 'deepseek-chat',
  name: 'DeepSeek Chat',
  endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
} as unknown as Model

describe('remoteTextCount', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('delegates anthropic dialect to tryRemoteAnthropicCount', async () => {
    mocks.tryRemoteAnthropicCount.mockResolvedValue(321)
    const count = await tryRemoteTextTokenCount('hello world', anthropicProvider, anthropicModel)
    expect(count).toBe(321)
    expect(mocks.tryRemoteAnthropicCount).toHaveBeenCalledWith(
      { messages: [{ role: 'user', content: 'hello world' }] },
      anthropicProvider,
      anthropicModel,
      'claude-sonnet',
      undefined,
      expect.objectContaining({ endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES })
    )
  })

  it('calls Gemini :countTokens using proxy-aware fetch and strips models/ prefix', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ totalTokens: 654 })
    })
    mocks.providerToAiSdkConfig.mockResolvedValue({
      providerSettings: {
        baseURL: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'gem-key',
        headers: { 'x-custom': '1' },
        fetch: fetchMock
      }
    })

    const count = await tryRemoteTextTokenCount('你好世界', geminiProvider, geminiModel)
    expect(count).toBe(654)
    expect(fetchMock).toHaveBeenCalledWith(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:countTokens',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-goog-api-key': 'gem-key',
          'x-custom': '1'
        })
      })
    )
  })

  it('returns undefined on Gemini remote failure so callers fall back to local BPE', async () => {
    mocks.providerToAiSdkConfig.mockResolvedValue({
      providerSettings: {
        baseURL: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'gem-key',
        fetch: vi.fn().mockRejectedValue(new Error('network error'))
      }
    })
    expect(await tryRemoteTextTokenCount('hello', geminiProvider, geminiModel)).toBeUndefined()
  })

  it('calls OpenAI Responses /responses/input_tokens and falls back cleanly on error', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ object: 'response.input_tokens', input_tokens: 432 })
    })
    mocks.providerToAiSdkConfig.mockResolvedValue({
      providerSettings: {
        baseURL: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        headers: { 'x-org': 'org-1' },
        fetch: fetchMock
      }
    })

    const count = await tryRemoteTextTokenCount('hello responses', openaiResponsesProvider, openaiResponsesModel)
    expect(count).toBe(432)
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.openai.com/v1/responses/input_tokens',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          authorization: 'Bearer sk-test',
          'x-org': 'org-1'
        }),
        body: JSON.stringify({ model: 'gpt-5', input: 'hello responses' })
      })
    )

    const counter = await createTextTokenCounter({ provider: openaiResponsesProvider, model: openaiResponsesModel })
    expect(counter.remoteCount).toBeDefined()
    expect(counter.fallbackScale).toBe(1)

    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 })
    expect(await tryRemoteTextTokenCount('hello', openaiResponsesProvider, openaiResponsesModel)).toBeUndefined()
  })

  it('skips remote counting for OpenAI Chat Completions and uses 1.0 local BPE scale', async () => {
    expect(await tryRemoteTextTokenCount('hello', openaiChatProvider, openaiChatModel)).toBeUndefined()
    const counter = await createTextTokenCounter({ provider: openaiChatProvider, model: openaiChatModel })
    expect(counter.remoteCount).toBeUndefined()
    expect(counter.fallbackScale).toBe(1)
    expect(counter.localCount('hello world')).toBeGreaterThan(0)
  })

  it('attaches remoteCount and conservative 1.25x fallback scale for anthropic dialect', async () => {
    const counter = await createTextTokenCounter({ provider: anthropicProvider, model: anthropicModel })
    expect(counter.remoteCount).toBeDefined()
    expect(counter.fallbackScale).toBe(1.25)
  })

  it('respects runtime-selected endpointType on multi-endpoint models and allowRemoteCount=false for offline seeding', async () => {
    const multiProvider = {
      ...anthropicProvider,
      id: 'deepseek',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://api.deepseek.com/v1' },
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.deepseek.com/v1' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.deepseek.com/anthropic' }
      }
    } as unknown as Provider
    const multiModel = {
      ...anthropicModel,
      id: 'deepseek::deepseek-chat',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      endpointTypes: [
        ENDPOINT_TYPE.OPENAI_RESPONSES,
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      ]
    } as unknown as Model

    mocks.tryRemoteAnthropicCount.mockResolvedValueOnce(777)
    const piCounter = await createTextTokenCounter({
      provider: multiProvider,
      model: multiModel,
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    })
    expect(piCounter.dialect).toBe('anthropic')
    expect(piCounter.fallbackScale).toBe(1.25)
    expect(await piCounter.remoteCount?.('hello')).toBe(777)
    expect(mocks.tryRemoteAnthropicCount).toHaveBeenCalledWith(
      { messages: [{ role: 'user', content: 'hello' }] },
      multiProvider,
      multiModel,
      'deepseek-chat',
      undefined,
      expect.objectContaining({ endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES })
    )

    // Offline local commands keep dialect/window awareness without enabling outbound remote counting.
    const offlineCounter = await createTextTokenCounter({
      provider: multiProvider,
      model: multiModel,
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      allowRemoteCount: false
    })
    expect(offlineCounter.remoteCount).toBeUndefined()
    expect(offlineCounter.fallbackScale).toBe(1.25)
  })
})
