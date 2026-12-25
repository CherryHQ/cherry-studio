import { defineProvider } from './types'

export default defineProvider({
  id: 'moss',
  name: 'MOSS',
  availableInEditions: ['global', 'cn'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://www.moss.online'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://www.moss.online/v1',
      modelsApiUrls: { default: 'https://www.moss.online/v1/models' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://www.moss.online',
      billing: 'https://www.moss.online',
      docs: 'https://www.moss.online/docs',
      models: 'https://www.moss.online/v1/pricing',
      official: 'https://www.moss.online'
    }
  }
})
