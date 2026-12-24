import { defineProvider } from './types'

export default defineProvider({
  id: 'hopscotch',
  name: 'Hopscotch',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.hopscotchlabs.ai/v1',
      modelsApiUrls: { default: 'https://api.hopscotchlabs.ai/v1/models' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://docs.hopscotchlabs.ai/get-started/authentication',
      docs: 'https://docs.hopscotchlabs.ai/integrations/overview',
      models: 'https://hopscotchlabs.ai/models',
      official: 'https://hopscotchlabs.ai'
    }
  }
})
