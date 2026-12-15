import { defineProvider } from './types'

// Cysuo's Chat gateway rejects reasoning_effort=none for these DeepSeek routes.
// The explicit off switch used by the model probe is accepted as thinking.type=disabled.
const deepSeekChatWire = {
  off: { operations: [{ target: 'thinking.type' as const, value: { source: 'literal' as const, value: 'disabled' } }] },
  effort: { operations: [{ target: 'reasoningEffort' as const, value: { source: 'effort' as const } }] }
}

export default defineProvider({
  id: 'cysuo',
  name: 'Cysuo',
  availableInEditions: ['global', 'cn'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://api.cysuo.com/v1'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.cysuo.com/v1',
      modelsApiUrls: { default: 'https://api.cysuo.com/v1/models' }
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://api.cysuo.com/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://cysuo.com/docs/userguide/apikey',
      docs: 'https://cysuo.com/docs/api-reference/guide',
      models: 'https://cysuo.com/model-market',
      official: 'https://cysuo.com'
    }
  },
  overrides: [
    {
      apiModelId: 'deepseek-v4-pro',
      reasoningContracts: {
        'openai-chat-completions': {
          support: {
            controls: [{ kind: 'effort', values: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] }],
            supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max']
          },
          wire: deepSeekChatWire
        }
      }
    },
    {
      apiModelId: 'deepseek-v4-flash-0731',
      modelId: 'deepseek-v4-flash',
      reasoningContracts: {
        'openai-chat-completions': {
          support: {
            controls: [{ kind: 'effort', values: ['none', 'high', 'max'] }],
            supportedEfforts: ['none', 'high', 'max']
          },
          wire: deepSeekChatWire
        }
      }
    }
  ]
})
