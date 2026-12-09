import { defineProvider } from './types'

export default defineProvider({
  id: 'perplexity',
  name: 'Perplexity',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'perplexity',
      baseUrl: 'https://api.perplexity.ai/'
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://api.perplexity.ai/v1'
    }
  },
  serverTools: [{ id: 'web-search', modelScope: 'model-dependent', modelIdPrefixes: ['sonar'] }],
  metadata: {
    website: {
      apiKey: 'https://www.perplexity.ai/settings/api',
      docs: 'https://docs.perplexity.ai/home',
      models: 'https://docs.perplexity.ai/guides/model-cards',
      official: 'https://perplexity.ai/'
    }
  }
})
