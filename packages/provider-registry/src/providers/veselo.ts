import { defineProvider } from './types'

export default defineProvider({
  id: 'veselo',
  name: 'Veselo AI',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://veselo.ai'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://veselo.ai/v1',
      modelsApiUrls: { default: 'https://veselo.ai/v1/models' }
    },
    'openai-embeddings': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://veselo.ai/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://veselo.ai/developer',
      docs: 'https://veselo.ai/docs',
      models: 'https://veselo.ai/models',
      official: 'https://veselo.ai'
    }
  }
})
