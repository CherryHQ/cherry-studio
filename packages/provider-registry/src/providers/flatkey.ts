import { defineProvider } from './types'

/**
 * Flatkey is a New API-style relay: `/v1/models` lists text, image and video models together and
 * declares each one's protocols in `supported_endpoint_types`. Every endpoint goes through the
 * `newapi` adapter, so a model listed only as `anthropic` or `gemini` reaches that wire format.
 */
export default defineProvider({
  id: 'flatkey',
  name: 'Flatkey',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'newapi'
    },
    'google-generate-content': {
      adapterFamily: 'newapi'
    },
    'openai-responses': {
      adapterFamily: 'newapi'
    },
    'openai-chat-completions': {
      adapterFamily: 'newapi',
      baseUrl: 'https://router.flatkey.ai',
      reasoningFormat: { type: 'openai-chat' }
    },
    'openai-image-generation': {
      adapterFamily: 'newapi'
    },
    'openai-image-edit': {
      adapterFamily: 'newapi'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://console.flatkey.ai/keys',
      docs: 'https://docs.flatkey.ai',
      models: 'https://flatkey.ai/models',
      official: 'https://flatkey.ai'
    }
  }
})
