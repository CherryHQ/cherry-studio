import { defineProvider } from './types'

export default defineProvider({
  id: 'iteracompute',
  name: 'IteraCompute',
  availableInEditions: ['global', 'cn'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://api.iteracompute.com/v1'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.iteracompute.com/v1',
      modelsApiUrls: { default: 'https://api.iteracompute.com/v1/models' }
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://api.iteracompute.com/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://iteracompute.com/',
      docs: 'https://iteracompute.com/models/',
      models: 'https://iteracompute.com/models/',
      official: 'https://iteracompute.com'
    }
  }
})
