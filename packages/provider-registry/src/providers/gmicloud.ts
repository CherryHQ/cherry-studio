import { defineProvider } from './types'

export default defineProvider({
  id: 'gmicloud',
  name: 'GMI Cloud',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://api.gmi-serving.com/v1'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.gmi-serving.com/v1',
      modelsApiUrls: { default: 'https://api.gmi-serving.com/v1/models' }
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://api.gmi-serving.com/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://console.gmicloud.ai',
      docs: 'https://docs.gmicloud.ai',
      models: 'https://docs.gmicloud.ai/model-quickstarts/model-library',
      official: 'https://www.gmicloud.ai'
    }
  }
})
