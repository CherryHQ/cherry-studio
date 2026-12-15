import { defineProvider } from './types'

export default defineProvider({
  id: 'lunomi',
  name: 'Lunomi',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://api.lunomi.io'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.lunomi.io/v1',
      modelsApiUrls: { default: 'https://api.lunomi.io/v1/models' }
    },
    'openai-responses': {
      adapterFamily: 'open-responses',
      baseUrl: 'https://api.lunomi.io/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://lunomi.io/keys',
      docs: 'https://lunomi.io/docs',
      models: 'https://lunomi.io/pricing',
      official: 'https://lunomi.io'
    }
  }
})
