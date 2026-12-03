import type { ProviderModelOverride } from '../schemas/provider-models'
import { defineProvider } from './types'

// Uncached input and cache writes bill at the same rate; cacheWrite is set so a
// base model's first-party cache-write price does not show through.
const pricing = (input: number, cacheRead: number, output: number): ProviderModelOverride['pricing'] => ({
  input: { currency: 'USD', perMillionTokens: input },
  cacheRead: { currency: 'USD', perMillionTokens: cacheRead },
  cacheWrite: { currency: 'USD', perMillionTokens: input },
  output: { currency: 'USD', perMillionTokens: output }
})

export default defineProvider({
  id: 'openrelay',
  name: 'OpenRelay',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  // GET /v1/models is not served on the inference host, so the model list ships with the registry.
  modelListSource: 'registry',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://inference.openrelay.inc/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://app.openrelay.inc',
      docs: 'https://docs.openrelay.inc/docs/inference/quickstart',
      models: 'https://docs.openrelay.inc/docs/inference/models',
      official: 'https://openrelay.inc'
    }
  },
  overrides: [
    {
      modelId: 'kimi-k3-1-pro',
      apiModelId: 'openrelay/kimi-k3.1-pro',
      limits: { contextWindow: 262144, maxOutputTokens: 262144 },
      inputModalities: ['text', 'image'],
      capabilities: { remove: ['video-recognition'] },
      reasoningContracts: {
        'openai-chat-completions': {
          support: { controls: [{ kind: 'effort', values: ['none', 'low', 'high', 'max'] }] }
        }
      },
      pricing: pricing(0.24, 0.2, 7)
    },
    {
      modelId: 'deepseek-v4-1-flash',
      apiModelId: 'openrelay/deepseek-v4.1-flash',
      limits: { contextWindow: 393216, maxOutputTokens: 384000 },
      pricing: pricing(0.035, 0.01, 0.33)
    },
    {
      modelId: 'glm-5-3-flash',
      apiModelId: 'openrelay/glm-5.3-flash',
      limits: { contextWindow: 262144, maxOutputTokens: 131072 },
      inputModalities: ['text', 'image'],
      capabilities: { remove: ['video-recognition', 'file-input'] },
      // Always reasons on this host; reasoning_effort has no reliable effect.
      reasoningContracts: {
        'openai-chat-completions': { support: { controls: [] }, wire: { disabled: true } }
      },
      pricing: pricing(0.045, 0.009, 0.18)
    },
    {
      modelId: 'gemma-4-31b-it',
      apiModelId: 'openrelay/gemma-4-31b',
      limits: { contextWindow: 256000, maxOutputTokens: 32768 },
      inputModalities: ['text'],
      capabilities: { remove: ['image-recognition', 'video-recognition', 'file-input'] },
      pricing: pricing(0.07, 0.007, 0.3)
    }
  ]
})
