import { defineProvider } from './types'

export default defineProvider({
  id: 'uncensoredlabs',
  name: 'UncensoredLabs',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://uncensoredlabs.dev/v1'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://uncensoredlabs.dev/v1',
      modelsApiUrls: { default: 'https://uncensoredlabs.dev/v1/models' }
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://uncensoredlabs.dev/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://uncensoredlabs.dev/dashboard/keys',
      docs: 'https://uncensoredlabs.dev/docs',
      models: 'https://uncensoredlabs.dev/models',
      official: 'https://uncensoredlabs.dev'
    }
  }
})
