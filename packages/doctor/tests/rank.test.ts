import { describe, expect, it } from 'vitest'

import { buildCandidates, rankCandidates } from '../src/models/rank'
import type { Candidate, ModelRow, ProviderRow } from '../src/types'

function provider(overrides: Partial<ProviderRow> = {}): ProviderRow {
  return {
    providerId: 'openai',
    presetProviderId: null,
    name: 'OpenAI',
    endpointConfigs: null,
    apiKeys: [{ key: 'secret-key-123456', isEnabled: true }],
    isEnabled: true,
    orderKey: 'a0',
    ...overrides
  }
}

function model(overrides: Partial<ModelRow> = {}): ModelRow {
  return {
    id: 'openai::gpt-test',
    providerId: 'openai',
    modelId: 'gpt-test',
    name: 'GPT Test',
    capabilities: ['function-call', 'reasoning'],
    contextWindow: 200_000,
    pricing: { input: { price: 1 }, output: { price: 2 } },
    isUserAdded: false,
    orderKey: 'a0',
    ...overrides
  }
}

const registry = {
  providers: [
    {
      id: 'openai',
      name: 'OpenAI',
      endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://api.openai.com/v1' } }
    }
  ]
}

describe('candidate ranking', () => {
  it('builds candidates only for providers with an enabled key and a base URL', () => {
    const candidates = buildCandidates([provider()], [model()], { registry })
    expect(candidates).toHaveLength(1)
    expect(candidates[0].baseUrl).toBe('https://api.openai.com/v1')

    const disabledKey = buildCandidates(
      [provider({ apiKeys: [{ key: 'secret-key-123456', isEnabled: false }] })],
      [model()],
      { registry }
    )
    expect(disabledKey).toHaveLength(0)

    const noEndpoint = buildCandidates([provider()], [model()], { registry: null })
    expect(noEndpoint).toHaveLength(0)
  })

  it('prefers the user endpoint override over the bundled registry', () => {
    const candidates = buildCandidates(
      [provider({ endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://proxy.example/v1' } } })],
      [model()],
      { registry }
    )
    expect(candidates[0].baseUrl).toBe('https://proxy.example/v1')
  })

  it('ranks the user default first, then capabilities, price, and user-added status', () => {
    const base: Candidate = {
      providerId: 'p',
      presetProviderId: null,
      providerName: 'P',
      modelId: 'm',
      displayName: 'M',
      baseUrl: 'https://example.com',
      apiKey: 'secret-key-123456',
      capabilities: [],
      contextWindow: null,
      pricePerMillion: null,
      isUserAdded: false
    }
    const cheap = { ...base, modelId: 'cheap', pricePerMillion: 1 }
    const defaultModel = { ...base, modelId: 'default', capabilities: [] }
    const capable = { ...base, modelId: 'capable', capabilities: ['function-call'], pricePerMillion: 50 }
    const ranked = rankCandidates([cheap, capable, defaultModel], 'p::default')
    expect(ranked[0].modelId).toBe('default')
    expect(ranked[1].modelId).toBe('capable')
    expect(ranked[2].modelId).toBe('cheap')
  })
})
