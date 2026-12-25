import { defineProvider } from './types'

export default defineProvider({
  id: 'ainestra',
  name: 'Ainestra Cloud',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.ainestracloud.com/v1',
      modelsApiUrls: { default: 'https://api.ainestracloud.com/v1/models' }
    },
    'openai-responses': {
      adapterFamily: 'open-responses',
      baseUrl: 'https://api.ainestracloud.com/v1'
    },
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://api.ainestracloud.com'
    },
    'google-generate-content': {
      adapterFamily: 'google',
      baseUrl: 'https://api.ainestracloud.com'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://api.ainestracloud.com/keys',
      docs: 'https://ainestracloud.com/apps/cherry-studio/',
      models: 'https://ainestracloud.com/models/',
      official: 'https://ainestracloud.com/'
    }
  }
})
