import { defineProvider } from './types'

export default defineProvider({
  id: 'malibu',
  name: 'Malibu',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://api.malibu.tech'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.malibu.tech/v1',
      modelsApiUrls: { default: 'https://api.malibu.tech/v1/models' }
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://api.malibu.tech/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://malibu.tech/console/keys',
      docs: 'https://malibu.tech/docs',
      models: 'https://malibu.tech/models',
      official: 'https://malibu.tech'
    }
  }
})
