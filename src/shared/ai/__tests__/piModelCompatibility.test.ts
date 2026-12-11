import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { isPiCompatibleModel } from '../piModelCompatibility'

function makeProvider(overrides: Partial<Provider>): Provider {
  return {
    id: 'p',
    name: 'P',
    ...overrides
  } as Provider
}

function makeModel(overrides: Partial<Model>): Model {
  return {
    id: 'p::m',
    providerId: 'p',
    name: 'M',
    capabilities: [],
    contextWindow: 128_000,
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false,
    ...overrides
  }
}

describe('isPiCompatibleModel', () => {
  it.each(['grok-cli', 'openai-codex'])('allows app-managed OAuth through the gateway: %s', (providerId) => {
    const provider = makeProvider({ id: providerId, authMethods: ['oauth'] })
    expect(isPiCompatibleModel(provider, makeModel({ id: `${providerId}::m`, providerId }))).toBe(true)
  })

  it.each([
    ['bedrock', 'bedrock', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
    ['azure', 'azure', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
    ['azure-responses', 'azure-responses', ENDPOINT_TYPE.OPENAI_RESPONSES],
    ['google-vertex', 'google-vertex', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT],
    ['google-vertex-anthropic', 'google-vertex-anthropic', ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
    ['ollama', 'ollama', ENDPOINT_TYPE.OLLAMA_CHAT]
  ])('accepts all AI SDK model-runtime protocols including %s', (_label, adapterFamily, endpointType) => {
    const provider = makeProvider({
      id: adapterFamily,
      defaultChatEndpoint: endpointType,
      endpointConfigs: { [endpointType]: { baseUrl: 'https://example.test', adapterFamily } }
    })
    expect(
      isPiCompatibleModel(
        provider,
        makeModel({
          id: `${adapterFamily}::m`,
          providerId: adapterFamily,
          endpointTypes: [endpointType],
          contextWindow: undefined
        })
      )
    ).toBe(true)
  })

  it('rejects external CLI providers', () => {
    const provider = makeProvider({
      id: 'claude-code',
      authMethods: ['external-cli'],
      defaultChatEndpoint: 'anthropic-messages'
    })
    expect(isPiCompatibleModel(provider, makeModel({ id: 'claude-code::claude', providerId: provider.id }))).toBe(false)
  })

  it('rejects models without a routable provider id even when Pi supports their protocol', () => {
    const provider = makeProvider({ id: 'custom:anthropic', defaultChatEndpoint: 'anthropic-messages' })
    expect(isPiCompatibleModel(provider, makeModel({ id: 'custom:anthropic::m', providerId: provider.id }))).toBe(false)
  })
})
