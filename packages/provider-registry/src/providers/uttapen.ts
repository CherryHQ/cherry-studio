import { defineProvider } from './types'

export default defineProvider({
  id: 'uttapen',
  name: 'Uttapen',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.uttapen.ir/v1',
      modelsApiUrls: { default: 'https://api.uttapen.ir/v1/models' }
    },
    'openai-embeddings': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.uttapen.ir/v1'
    },
    'openai-image-generation': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.uttapen.ir/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://uttapen.ir/en/dashboard/keys',
      docs: 'https://uttapen.ir/en/docs',
      models: 'https://uttapen.ir/en/models',
      official: 'https://uttapen.ir/en'
    }
  }
})
