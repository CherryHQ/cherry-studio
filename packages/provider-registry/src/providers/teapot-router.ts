import type { ModelPricing } from '../schemas/model'
import { defineProvider } from './types'

const usd = (perMillionTokens: number) => ({ currency: 'USD' as const, perMillionTokens })

type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number }

// Prices are the standard-account rates published at https://teapotrouter.com/api/pricing, in USD per
// million tokens. Teapot Router lists no cache-write price for the Claude models (writes bill as regular
// input); the GPT models bill the default 30-minute cache write.
const priced = (rates: Rates): ModelPricing => ({
  input: usd(rates.input),
  output: usd(rates.output),
  cacheRead: usd(rates.cacheRead),
  cacheWrite: usd(rates.cacheWrite)
})

// Teapot Router serves every model over OpenAI Chat Completions, and the Claude models over an Anthropic
// Messages mirror as well. It has no Responses endpoint, so the GPT models are pinned to Chat Completions.
export default defineProvider({
  id: 'teapot-router',
  name: 'Teapot Router',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://api.teapotrouter.com'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.teapotrouter.com/v1',
      modelsApiUrls: { default: 'https://api.teapotrouter.com/v1/models' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://teapotrouter.com/en/dashboard/keys',
      docs: 'https://teapotrouter.com/en/docs',
      models: 'https://teapotrouter.com/en/pricing',
      official: 'https://teapotrouter.com'
    }
  },
  overrides: [
    {
      modelId: 'claude-haiku-4-5',
      apiModelId: 'claude-haiku-4-5',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages'],
      pricing: priced({ input: 0.34, output: 1.7, cacheRead: 0.034, cacheWrite: 0.34 })
    },
    {
      modelId: 'claude-sonnet-5',
      apiModelId: 'claude-sonnet-5',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages'],
      pricing: priced({ input: 0.68, output: 3.4, cacheRead: 0.068, cacheWrite: 0.68 })
    },
    {
      modelId: 'claude-sonnet-5-5',
      apiModelId: 'claude-sonnet-5-5',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages'],
      pricing: priced({ input: 0.68, output: 3.4, cacheRead: 0.034, cacheWrite: 0.68 })
    },
    {
      modelId: 'claude-opus-5',
      apiModelId: 'claude-opus-5',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages'],
      pricing: priced({ input: 1.7, output: 8.5, cacheRead: 0.17, cacheWrite: 1.7 })
    },
    {
      modelId: 'claude-opus-5-5',
      apiModelId: 'claude-opus-5-5',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages'],
      pricing: priced({ input: 1.36, output: 6.8, cacheRead: 0.068, cacheWrite: 1.36 })
    },
    {
      modelId: 'claude-fable-5',
      apiModelId: 'claude-fable-5',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages'],
      pricing: priced({ input: 3.4, output: 17, cacheRead: 0.34, cacheWrite: 3.4 })
    },
    {
      modelId: 'claude-fable-5-2',
      apiModelId: 'claude-fable-5-2',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages'],
      pricing: priced({ input: 2.72, output: 13.6, cacheRead: 0.068, cacheWrite: 2.72 })
    },
    {
      modelId: 'gpt-6-astra',
      apiModelId: 'gpt-6-astra',
      // OpenAI's hosted file search is not verified through Teapot Router, so it is not advertised.
      capabilities: { remove: ['file-search'] },
      endpointTypes: ['openai-chat-completions'],
      pricing: {
        ...priced({ input: 0.65, output: 3.25, cacheRead: 0.065, cacheWrite: 0.8125 }),
        // Above 272,000 input tokens Teapot Router bills input and cache at 2x and output at 1.5x.
        inputTokenTiers: [
          { minInputTokens: 272001, ...priced({ input: 1.3, output: 4.875, cacheRead: 0.13, cacheWrite: 1.625 }) }
        ]
      }
    },
    {
      modelId: 'gpt-6-1-sol',
      apiModelId: 'gpt-6.1-sol',
      // OpenAI's hosted file search is not verified through Teapot Router, so it is not advertised.
      capabilities: { remove: ['file-search'] },
      endpointTypes: ['openai-chat-completions'],
      pricing: {
        ...priced({ input: 0.13, output: 0.65, cacheRead: 0.0065, cacheWrite: 0.1625 }),
        inputTokenTiers: [
          { minInputTokens: 272001, ...priced({ input: 0.26, output: 0.975, cacheRead: 0.013, cacheWrite: 0.325 }) }
        ]
      }
    },
    {
      modelId: 'gpt-6-1-terra',
      apiModelId: 'gpt-6.1-terra',
      // OpenAI's hosted file search is not verified through Teapot Router, so it is not advertised.
      capabilities: { remove: ['file-search'] },
      endpointTypes: ['openai-chat-completions'],
      pricing: {
        ...priced({ input: 0.065, output: 0.325, cacheRead: 0.00325, cacheWrite: 0.08125 }),
        inputTokenTiers: [
          {
            minInputTokens: 272001,
            ...priced({ input: 0.13, output: 0.4875, cacheRead: 0.0065, cacheWrite: 0.1625 })
          }
        ]
      }
    },
    {
      modelId: 'gpt-6-2-sol',
      apiModelId: 'gpt-6.2-sol',
      // OpenAI's hosted file search is not verified through Teapot Router, so it is not advertised.
      capabilities: { remove: ['file-search'] },
      endpointTypes: ['openai-chat-completions'],
      pricing: {
        ...priced({ input: 0.13, output: 0.65, cacheRead: 0.0065, cacheWrite: 0.1625 }),
        inputTokenTiers: [
          { minInputTokens: 272001, ...priced({ input: 0.26, output: 0.975, cacheRead: 0.013, cacheWrite: 0.325 }) }
        ]
      }
    },
    {
      modelId: 'gpt-6-2-astra',
      apiModelId: 'gpt-6.2-astra',
      // OpenAI's hosted file search is not verified through Teapot Router, so it is not advertised.
      capabilities: { remove: ['file-search'] },
      endpointTypes: ['openai-chat-completions'],
      pricing: {
        ...priced({ input: 0.52, output: 2.6, cacheRead: 0.026, cacheWrite: 0.65 }),
        inputTokenTiers: [
          { minInputTokens: 272001, ...priced({ input: 1.04, output: 3.9, cacheRead: 0.052, cacheWrite: 1.3 }) }
        ]
      }
    },
    {
      modelId: 'gpt-6-3-astra',
      apiModelId: 'gpt-6.3-astra',
      // Teapot Router takes text and image input only for this model, and its hosted tools are unverified.
      capabilities: { remove: ['audio-recognition', 'video-recognition', 'file-search'] },
      inputModalities: ['text', 'image'],
      endpointTypes: ['openai-chat-completions'],
      pricing: {
        ...priced({ input: 0.52, output: 2.6, cacheRead: 0.026, cacheWrite: 0.65 }),
        inputTokenTiers: [
          { minInputTokens: 272001, ...priced({ input: 1.04, output: 3.9, cacheRead: 0.052, cacheWrite: 1.3 }) }
        ]
      }
    }
  ]
})
