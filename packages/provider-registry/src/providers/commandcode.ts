import { defineProvider } from './types'

export default defineProvider({
  id: 'commandcode',
  name: 'Command Code',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://api.commandcode.ai/provider/v1'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.commandcode.ai/provider/v1',
      modelsApiUrls: { default: 'https://api.commandcode.ai/provider/v1/models' }
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://api.commandcode.ai/provider/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://commandcode.ai/settings/keys',
      docs: 'https://commandcode.ai/docs/provider',
      models: 'https://commandcode.ai/models',
      official: 'https://commandcode.ai'
    }
  }
})
