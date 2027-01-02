import { defineProvider } from './types'

export default defineProvider({
  id: 'uttapen',
  name: 'Uttapen',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.uttapen.com/v1',
      modelsApiUrls: { default: 'https://api.uttapen.com/v1/models' }
    },
    'openai-embeddings': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.uttapen.com/v1'
    },
    'openai-image-generation': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.uttapen.com/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://uttapen.com/en/dashboard/keys',
      docs: 'https://uttapen.com/en/docs',
      models: 'https://uttapen.com/en/models',
      official: 'https://uttapen.com/en'
    }
  }
})
