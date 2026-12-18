import { defineProvider } from './types'

export default defineProvider({
  id: 'infer',
  name: 'Infer',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://infer.flow7.org/v1'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://infer.flow7.org/v1',
      modelsApiUrls: { default: 'https://infer.flow7.org/v1/models' }
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://infer.flow7.org/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://infer.flow7.org/app#keys',
      docs: 'https://infer.flow7.org/docs',
      models: 'https://infer.flow7.org/models',
      official: 'https://infer.flow7.org'
    }
  }
})
