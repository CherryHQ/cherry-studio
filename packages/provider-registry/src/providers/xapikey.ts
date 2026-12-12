import { defineProvider } from './types'

export default defineProvider({
  id: 'xapikey',
  name: 'X-APIKEY',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://api.x-apikey.com/v1'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.x-apikey.com/v1'
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://api.x-apikey.com/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://x-apikey.com/console/token',
      docs: 'https://x-apikey.com/docs',
      models: 'https://x-apikey.com/pricing',
      official: 'https://x-apikey.com'
    }
  }
})
