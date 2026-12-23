import { fileURLToPath } from 'node:url'

import { generateText } from 'ai'
import { assert, beforeEach, describe, expect, it, vi } from 'vitest'

import { RegistryLoader } from '@cherrystudio/provider-registry/node'
import { mergePresetModel } from '@data/services/ProviderRegistryService'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { makeModel, makeProvider } from '../../__tests__/fixtures'
import { resolveCompressionModel } from '../resolveCompressionModel'

const { providerLookup, modelLookup, providerConfig } = vi.hoisted(() => ({
  providerLookup: vi.fn(),
  modelLookup: vi.fn(),
  providerConfig: vi.fn()
}))
vi.mock('@main/data/services/ProviderService', () => ({ providerService: { getByProviderId: providerLookup } }))
vi.mock('@main/data/services/ModelService', () => ({ modelService: { getByKey: modelLookup } }))
vi.mock('@main/ai/provider/config', () => ({
  resolveProviderAiSdkConfig: async (...args: unknown[]) => ({
    config: await providerConfig(...args),
    credentialReceipt: { attribution: 'unknown' }
  })
}))

const CONVERSATION = { id: 'conversation-1', topicId: 'topic-1' }

describe('resolveCompressionModel', () => {
  beforeEach(() => {
    providerLookup.mockReturnValue(makeProvider({ id: 'opencode' }))
    modelLookup.mockReturnValue(
      makeModel({ id: 'opencode::small', providerId: 'opencode', apiModelId: 'small', contextWindow: 8_000 })
    )
    providerConfig.mockResolvedValue({
      providerId: 'openai-compatible',
      providerSettings: { name: 'opencode', baseURL: 'https://provider.test/v1' }
    })
  })

  it('returns null for a non-UniqueModelId string', async () => {
    expect(await resolveCompressionModel('not-a-unique-id', CONVERSATION)).toBeNull()
  })

  it('returns null when provider/model lookup throws', async () => {
    providerLookup.mockImplementationOnce(() => {
      throw new Error('no such provider')
    })
    expect(await resolveCompressionModel('ghost::model-x', CONVERSATION)).toBeNull()
  })

  it('returns null when the compression model explicitly rejects chat', async () => {
    providerLookup.mockReturnValue(makeProvider({ id: 'openrouter' }))
    modelLookup.mockReturnValue(
      makeModel({
        id: 'openrouter::typesafe/jev-1.13',
        providerId: 'openrouter',
        apiModelId: 'typesafe/jev-1.13',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
        contextWindow: 8_000,
        supportsChat: false,
        isEnabled: false
      })
    )
    providerConfig.mockClear()

    expect(await resolveCompressionModel('openrouter::typesafe/jev-1.13', CONVERSATION)).toBeNull()
    expect(providerConfig).not.toHaveBeenCalled()

    modelLookup.mockReturnValue(
      makeModel({
        id: 'openrouter::typesafe/jev-router',
        providerId: 'openrouter',
        apiModelId: 'typesafe/jev-router',
        contextWindow: 8_000
      })
    )
    expect(await resolveCompressionModel('openrouter::typesafe/jev-router', CONVERSATION)).not.toBeNull()
  })

  it('budgets the summary against the compressor own window', async () => {
    expect((await resolveCompressionModel('opencode::small', CONVERSATION))?.contextWindow).toBe(8_000)
  })

  const catalog = new URL('../../../../../packages/provider-registry/data/', import.meta.url)
  const registry = new RegistryLoader({
    models: fileURLToPath(new URL('models.json', catalog)),
    providers: fileURLToPath(new URL('providers.json', catalog)),
    providerModels: fileURLToPath(new URL('provider-models.json', catalog))
  })

  it.each([
    ['qwencloud', 'qwen3-omni-flash', true],
    ['qwencloud', 'qwen-omni-turbo', true],
    ['openrouter', 'openai/gpt-audio', true],
    ['openrouter', 'google/lyria-3-pro-preview', false],
    ['gateway', 'google/gemini-3.8-live', false],
    ['gateway', 'openai/gpt-realtime-2', false]
  ] as const)('resolves %s %s for compression only when it supports chat', async (providerId, apiModelId, chat) => {
    const offer = registry.findOverride(providerId, apiModelId)
    assert.isNotNull(offer)
    const preset = registry.findModel(offer.modelId)
    assert.isNotNull(preset)
    const model = mergePresetModel(preset, offer, providerId)
    providerLookup.mockReturnValue(makeProvider({ id: providerId }))
    modelLookup.mockReturnValue(model)
    const descriptor = await resolveCompressionModel(model.id, CONVERSATION)
    if (chat) expect(descriptor?.languageModel.modelId).toBe(apiModelId)
    else expect(descriptor).toBeNull()
  })

  it.each([MODEL_CAPABILITY.EMBEDDING, MODEL_CAPABILITY.RERANK, MODEL_CAPABILITY.AUDIO_GENERATION])(
    'rejects a saved %s model even when its provider can construct a language model',
    async (capability) => {
      modelLookup.mockReturnValue(makeModel({ capabilities: [capability] }))
      expect(await resolveCompressionModel('opencode::small', CONVERSATION)).toBeNull()
    }
  )

  it('reports a null window when the compressor row declares none', async () => {
    modelLookup.mockReturnValue(makeModel({ contextWindow: undefined }))
    expect((await resolveCompressionModel('opencode::small', CONVERSATION))?.contextWindow).toBeNull()
  })

  it.each([
    [undefined, 'small'],
    ['', 'small'],
    ['wire-small', 'wire-small']
  ])(
    'addresses the summary model using the configured wire id or unique-id fallback (%j)',
    async (apiModelId, expectedModelId) => {
      modelLookup.mockReturnValue(makeModel({ id: 'opencode::small', providerId: 'opencode', apiModelId }))
      const outgoing: unknown[] = []
      providerConfig.mockResolvedValue({
        providerId: 'openai-compatible',
        providerSettings: {
          name: 'opencode',
          baseURL: 'https://provider.test/v1',
          fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
            outgoing.push(JSON.parse(String(init?.body)).model)
            return Response.json({
              id: 'summary-1',
              created: 0,
              model: 'small',
              choices: [{ index: 0, message: { role: 'assistant', content: 'SUMMARY' }, finish_reason: 'stop' }]
            })
          }
        }
      })
      const descriptor = await resolveCompressionModel('opencode::small', CONVERSATION)
      expect(descriptor).not.toBeNull()
      const summary = await generateText({ model: descriptor!.languageModel, prompt: 'Summarize.' })
      expect(summary.text).toBe('SUMMARY')
      expect(outgoing).toEqual([expectedModelId])
    }
  )

  it('normalizes a Gemini listing id before handing the compressor to the SDK', async () => {
    providerLookup.mockReturnValue(
      makeProvider({ id: 'google', defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT })
    )
    modelLookup.mockReturnValue(
      makeModel({
        id: 'google::models/gemini-flash-latest',
        providerId: 'google',
        apiModelId: 'models/gemini-flash-latest'
      })
    )
    providerConfig.mockResolvedValue({ providerId: 'google', providerSettings: { apiKey: 'test' } })
    const descriptor = await resolveCompressionModel('google::models/gemini-flash-latest', CONVERSATION)
    expect(descriptor?.languageModel.modelId).toBe('gemini-flash-latest')
  })

  it.each([
    ['x-opencode-session', undefined],
    ['x-opencode-session', 'configured-session'],
    ['CommandCode-Session-Id', undefined],
    ['CommandCode-Session-Id', 'configured-session']
  ] as const)('sends a summary with %s and explicit provider session %j', async (header, explicitSession) => {
    const providerId = header === 'CommandCode-Session-Id' ? 'commandcode' : 'opencode'
    const id = providerId === 'commandcode' ? '会话' : CONVERSATION.id
    const modelId = `${providerId}::small` as const
    providerLookup.mockReturnValue(makeProvider({ id: providerId }))
    modelLookup.mockReturnValue(makeModel({ id: modelId, providerId, apiModelId: 'small' }))
    const outgoing: Headers[] = []
    providerConfig.mockResolvedValue({
      providerId: 'openai-compatible',
      conversationHeader: explicitSession ? undefined : header,
      providerSettings: {
        name: providerId,
        baseURL: 'https://provider.test/v1',
        headers: explicitSession ? { [header]: explicitSession } : {},
        fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
          outgoing.push(new Headers(init?.headers))
          return Response.json({
            id: 'summary-1',
            created: 0,
            model: 'small',
            choices: [{ index: 0, message: { role: 'assistant', content: 'SUMMARY' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
          })
        }
      }
    })
    const descriptor = await resolveCompressionModel(modelId, { ...CONVERSATION, id })
    expect(descriptor).not.toBeNull()
    const summary = await generateText({ model: descriptor!.languageModel, prompt: 'Summarize this conversation.' })
    expect(summary.text).toBe('SUMMARY')
    expect(outgoing).toHaveLength(1)
    if (!explicitSession && header === 'CommandCode-Session-Id')
      expect(outgoing[0].get(header)).toMatch(/^session-[a-f0-9]{64}$/)
    else expect(outgoing[0].get(header)).toBe(explicitSession ?? id)
  })
})
