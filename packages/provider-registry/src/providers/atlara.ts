import { defineProvider } from './types'

/**
 * Atlara serves open-weight models through an OpenAI-compatible API. Each workspace enables its own models,
 * so `/v1/models` fills the list at runtime. That list also includes the workspace's image, audio and
 * embedding models.
 */
export default defineProvider({
  id: 'atlara',
  name: 'Atlara',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.atlara.ai',
      reasoningFormat: { type: 'openai-chat' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://cloud.atlara.ai',
      docs: 'https://cloud.atlara.ai/docs',
      models: 'https://api.atlara.ai/v1/model-catalogue',
      official: 'https://atlara.ai'
    }
  }
})
