import { describe, expect, it } from 'vitest'

import { bundledCatalog } from '../bundled-catalog'
import { createRegistry } from '../registry'

describe('Aesoteric provider catalog', () => {
  const registry = createRegistry(bundledCatalog)

  it('registers OpenAI-compatible and Anthropic-compatible endpoints', () => {
    const provider = registry.findProvider('aesoteric')
    expect(provider).toMatchObject({
      id: 'aesoteric',
      name: 'Aesoteric',
      availableInEditions: ['global'],
      defaultChatEndpoint: 'openai-chat-completions',
      endpointConfigs: {
        'openai-chat-completions': {
          adapterFamily: 'openai-compatible',
          baseUrl: 'https://api.aesoteric.ai/v1'
        },
        'anthropic-messages': {
          adapterFamily: 'anthropic',
          baseUrl: 'https://api.aesoteric.ai'
        }
      },
      metadata: {
        website: {
          apiKey: 'https://app.aesoteric.ai/keys',
          docs: 'https://docs.aesoteric.ai',
          models: 'https://app.aesoteric.ai/models',
          official: 'https://aesoteric.ai'
        }
      }
    })
  })

  it.each(['DeepSeek-V4.1-Flash', 'DeepSeek-V4.1-Flash-1214-aeso'])(
    'resolves %s with dual endpoints, live pricing, limits, and 6-level reasoning effort controls',
    (apiModelId) => {
      const expectedSupport = {
        controls: [
          {
            kind: 'effort',
            values: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
            default: 'none'
          }
        ]
      }
      const override = registry.findOverride('aesoteric', apiModelId)
      expect(override).toMatchObject({
        providerId: 'aesoteric',
        modelId: 'deepseek-v4-1-flash',
        apiModelId,
        endpointTypes: ['openai-chat-completions', 'anthropic-messages'],
        limits: {
          contextWindow: 1_048_576,
          maxOutputTokens: 1_048_576
        },
        pricing: {
          input: { currency: 'USD', perMillionTokens: 0.32 },
          cacheRead: { currency: 'USD', perMillionTokens: 0.008 },
          output: { currency: 'USD', perMillionTokens: 1.31 }
        },
        reasoningContracts: {
          'openai-chat-completions': { support: expectedSupport },
          'anthropic-messages': { support: expectedSupport }
        }
      })

      const base = registry.findModel(override!.modelId)
      expect(base).toMatchObject({
        id: 'deepseek-v4-1-flash',
        inputModalities: ['text', 'image'],
        outputModalities: ['text']
      })
      expect(base?.capabilities).toEqual(
        expect.arrayContaining(['function-call', 'image-recognition', 'reasoning', 'structured-output'])
      )
    }
  )
})
