import { defineProvider } from './types'

export default defineProvider({
  id: 'trueopen',
  name: 'TrueOpen.AI',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://llm.trueopen.ai/v1',
      modelsApiUrls: { default: 'https://llm.trueopen.ai/v1/models' },
      reasoningFormat: { type: 'openai-chat' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://platform.trueopen.ai/keys',
      docs: 'https://platform.trueopen.ai/guides',
      models: 'https://platform.trueopen.ai/pricing',
      official: 'https://platform.trueopen.ai'
    }
  },
  overrides: [
    {
      apiModelId: 'huihui-ai/huihui-qwen3.8-27b-abliterated',
      modelId: 'huihui-qwen3-8-27b-abliterated',
      name: 'Huihui Qwen3.8 27B Abliterated',
      description:
        'Uncensored abliterated Qwen3.8 27B (FP8) served on dedicated bare-metal GPUs with 128K context, reasoning, tool calling, structured outputs, and Zero Data Retention.',
      ownedBy: 'huihui-ai',
      capabilities: {
        force: ['reasoning', 'function-call', 'structured-output']
      },
      limits: {
        contextWindow: 131072,
        maxOutputTokens: 32768
      },
      pricing: {
        cacheRead: { currency: 'USD', perMillionTokens: 0.125 },
        input: { currency: 'USD', perMillionTokens: 0.25 },
        output: { currency: 'USD', perMillionTokens: 2 }
      }
    }
  ]
})
