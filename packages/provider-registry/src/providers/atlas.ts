import { defineProvider } from './types'

export default defineProvider({
  id: 'atlas',
  name: 'Atlas',
  availableInEditions: ['global', 'cn'],
  authOptional: true,
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'http://localhost:8888'
    },
    'openai-responses': {
      adapterFamily: 'open-responses',
      baseUrl: 'http://localhost:8888'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'http://localhost:8888',
      reasoningFormat: { type: 'openai-chat' }
    }
  },
  metadata: {
    website: {
      docs: 'https://github.com/Atlas-Inf/atlas',
      official: 'https://atlasinference.dev'
    }
  }
})
