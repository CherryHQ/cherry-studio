import { openaiCompatible } from './types'

const deepSeekV41FlashReasoningSupport = {
  controls: [
    {
      kind: 'effort' as const,
      values: ['none' as const, 'low' as const, 'medium' as const, 'high' as const, 'xhigh' as const, 'max' as const],
      default: 'none' as const
    }
  ]
}

// Live catalog verified against https://api.aesoteric.ai/v1/models and
// https://api.aesoteric.ai/v1/models/DeepSeek-V4.1-Flash (accessed 2026-12-31).
const deepSeekV41FlashOffer = {
  modelId: 'deepseek-v4-1-flash',
  endpointTypes: ['openai-chat-completions' as const, 'anthropic-messages' as const],
  limits: { contextWindow: 1_048_576, maxOutputTokens: 1_048_576 },
  pricing: {
    input: { currency: 'USD' as const, perMillionTokens: 0.32 },
    cacheRead: { currency: 'USD' as const, perMillionTokens: 0.008 },
    output: { currency: 'USD' as const, perMillionTokens: 1.31 }
  },
  reasoningContracts: {
    'openai-chat-completions': { support: deepSeekV41FlashReasoningSupport },
    'anthropic-messages': { support: deepSeekV41FlashReasoningSupport }
  }
}

export default openaiCompatible({
  id: 'aesoteric',
  name: 'Aesoteric',
  availableInEditions: ['global'],
  baseUrl: 'https://api.aesoteric.ai/v1',
  anthropic: 'https://api.aesoteric.ai',
  website: {
    apiKey: 'https://app.aesoteric.ai/keys',
    docs: 'https://docs.aesoteric.ai',
    models: 'https://app.aesoteric.ai/models',
    official: 'https://aesoteric.ai'
  },
  overrides: [
    { ...deepSeekV41FlashOffer, apiModelId: 'DeepSeek-V4.1-Flash' },
    { ...deepSeekV41FlashOffer, apiModelId: 'DeepSeek-V4.1-Flash-1214-aeso' }
  ]
})
