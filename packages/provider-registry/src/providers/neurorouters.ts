import { defineProvider } from './types'

export default defineProvider({
  id: 'neurorouters',
  name: 'NeuroRouters',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://neurorouters.com/api/v1',
      modelsApiUrls: { default: 'https://neurorouters.com/api/v1/models' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://neurorouters.com/billing?activeTab=api_keys',
      docs: 'https://neurorouters.com/docs',
      models: 'https://neurorouters.com/models',
      official: 'https://neurorouters.com'
    }
  }
})
