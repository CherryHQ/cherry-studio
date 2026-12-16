import { defineProvider } from './types'

/**
 * Aniron is an OpenAI-compatible gateway. Only chat completions is served (no Responses API),
 * and `/v1/models` fills the model list at runtime (it requires an API key).
 */
export default defineProvider({
  id: 'aniron',
  name: 'Aniron',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.aniron.ai/v1',
      modelsApiUrls: { default: 'https://api.aniron.ai/v1/models' },
      reasoningFormat: { type: 'openai-chat' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://portal.aniron.ai',
      docs: 'https://aniron.ai/docs/quickstart/',
      models: 'https://aniron.ai/models/',
      official: 'https://aniron.ai'
    }
  }
})
