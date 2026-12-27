import { defineProvider } from './types'

export default defineProvider({
  id: 'api429',
  name: 'API429',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://gateway.api429.com/v1',
      modelsApiUrls: { default: 'https://gateway.api429.com/v1/models' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://client.api429.com',
      docs: 'https://api429.com/en/integrations/cherry-studio',
      models: 'https://api429.com/en/models',
      official: 'https://api429.com'
    }
  }
})
