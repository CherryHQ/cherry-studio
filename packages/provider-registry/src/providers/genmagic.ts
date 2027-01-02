import { defineProvider } from './types'

export default defineProvider({
  id: 'genmagic',
  name: 'GenMagic',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://genmagic.co/api/v1',
      modelsApiUrls: { default: 'https://genmagic.co/api/v1/models?category=text' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://genmagic.co/get-api-key',
      docs: 'https://genmagic.co/developers',
      models: 'https://genmagic.co/models',
      official: 'https://genmagic.co'
    }
  }
})
