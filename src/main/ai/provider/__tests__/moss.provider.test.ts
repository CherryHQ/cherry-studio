import { describe, expect, it } from 'vitest'

import { createRegistry } from '@cherrystudio/provider-registry'
import { bundledCatalog } from '@cherrystudio/provider-registry/data'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { isSystemProviderId, SystemProviderIds } from '@shared/utils/systemProviderId'

import { OpenAIModelsResponseSchema } from '../listModelsSchemas'

describe('MOSS provider integration', () => {
  it('registers MOSS with OpenAI Chat Completions and Anthropic Messages only', () => {
    const registry = createRegistry(bundledCatalog)
    const provider = registry.findProvider('moss')

    expect(provider).not.toBeNull()
    expect(provider?.id).toBe('moss')
    expect(provider?.name).toBe('MOSS')
    expect(provider?.defaultChatEndpoint).toBe(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    expect(provider?.availableInEditions).toEqual(['global', 'cn'])
    expect(Object.keys(provider?.endpointConfigs ?? {}).sort()).toEqual([
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    ])
    expect(provider?.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]).toMatchObject({
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://www.moss.online/v1',
      modelsApiUrls: { default: 'https://www.moss.online/v1/models' }
    })
    expect(provider?.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]).toMatchObject({
      adapterFamily: 'anthropic',
      baseUrl: 'https://www.moss.online'
    })
    expect(provider?.metadata?.website).toEqual({
      apiKey: 'https://www.moss.online',
      billing: 'https://www.moss.online',
      docs: 'https://www.moss.online/docs',
      models: 'https://www.moss.online/v1/pricing',
      official: 'https://www.moss.online'
    })
  })

  it('exposes moss as a SystemProviderId', () => {
    expect(isSystemProviderId('moss')).toBe(true)
    expect(SystemProviderIds.moss).toBe('moss')
  })

  it('parses the MOSS /v1/models contract without skipping entries', () => {
    const fixture = {
      object: 'list',
      data: [
        { id: 'deepseek-v4.1-flash', object: 'model', owned_by: 'deepseek', healthy: true, legs: 4 },
        { id: 'minimax-m3.1-flash', object: 'model', owned_by: 'minimax', healthy: true, legs: 4 },
        { id: 'claude-haiku-5-5', object: 'model', owned_by: 'anthropic', healthy: true, legs: 3 }
      ]
    }
    const parsed = OpenAIModelsResponseSchema.parse(fixture)

    expect(parsed.skippedModelCount).toBe(0)
    expect(parsed.data.map((m) => m.id)).toEqual(['deepseek-v4.1-flash', 'minimax-m3.1-flash', 'claude-haiku-5-5'])
    expect(parsed.data.every((m) => m.object === 'model' && typeof m.owned_by === 'string')).toBe(true)
  })
})
