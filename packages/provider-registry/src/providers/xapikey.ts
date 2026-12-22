import { defineProvider } from './types'

export default defineProvider({
  id: 'xapikey',
  name: 'X-APIKEY',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.x-apikey.com/v1'
    },
    // Secondary endpoints omit baseUrl so they inherit the effective default host; an API Host
    // override to a relay never leaks credentials or prompts to api.x-apikey.com.
    'anthropic-messages': {
      adapterFamily: 'anthropic'
    },
    'openai-responses': {
      adapterFamily: 'openai'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://x-apikey.com/console/token',
      docs: 'https://x-apikey.com/docs',
      models: 'https://x-apikey.com/pricing',
      official: 'https://x-apikey.com'
    }
  }
})
