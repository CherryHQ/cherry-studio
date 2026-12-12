import { defineProvider } from './types'

export default defineProvider({
  id: 'vuto',
  name: 'Vuto',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://vuto.ai/v2'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://vuto.ai/v2',
      modelsApiUrls: { default: 'https://vuto.ai/v2/models' }
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://vuto.ai/v2'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://vuto.ai/console/keys',
      docs: 'https://vuto.ai/developers',
      models: 'https://vuto.ai/developers',
      official: 'https://vuto.ai'
    }
  }
})
