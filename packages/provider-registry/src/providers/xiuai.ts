import { defineProvider } from './types'

export default defineProvider({
  id: 'xiuai',
  name: 'XiuAI',
  availableInEditions: ['global', 'cn'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://router-api.xiu.ai'
    },
    'google-generate-content': {
      adapterFamily: 'google',
      baseUrl: 'https://router-api.xiu.ai'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://router-api.xiu.ai/v1',
      modelsApiUrls: { default: 'https://router-api.xiu.ai/v1/models' }
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://router-api.xiu.ai/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://router.xiu.ai/console/api-keys',
      docs: 'https://docs.xiu.ai/en/router/integrations/',
      models: 'https://xiu.ai/pricing',
      official: 'https://xiu.ai'
    }
  }
})
