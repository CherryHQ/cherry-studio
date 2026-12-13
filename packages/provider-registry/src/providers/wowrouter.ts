import { defineProvider } from './types'

export default defineProvider({
  id: 'wowrouter',
  name: 'WowRouter',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://api.wowrouter.org/v1'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.wowrouter.org/v1',
      modelsApiUrls: { default: 'https://api.wowrouter.org/v1/models' }
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://api.wowrouter.org/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://wowrouter.org',
      docs: 'https://wowrouter.org/docs',
      models: 'https://wowrouter.org',
      official: 'https://wowrouter.org'
    }
  }
})
