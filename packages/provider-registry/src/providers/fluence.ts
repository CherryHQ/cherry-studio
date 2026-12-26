import { defineProvider } from './types'

export default defineProvider({
  id: 'fluence',
  name: 'Fluence',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.fluence.cloud/v1',
      modelsApiUrls: { default: 'https://api.fluence.cloud/v1/models' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://inference.fluence.cloud/app/keys',
      docs: 'https://inference.fluence.cloud/docs',
      official: 'https://inference.fluence.cloud'
    }
  }
})
