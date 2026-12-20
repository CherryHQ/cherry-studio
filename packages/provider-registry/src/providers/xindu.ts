import { defineProvider } from './types'

/**
 * Xindu (星渡) is a multi-protocol New API–compatible model gateway whose `/v1/models`
 * responses advertise per-model `supported_endpoint_types` across OpenAI Chat Completions,
 * OpenAI Responses, Anthropic Messages, Google Gemini (`v1beta`), and OpenAI Image endpoints.
 * Connection-only preset (no hardcoded model rows) so discovered models match each key's group.
 */
export default defineProvider({
  id: 'xindu',
  name: 'Xindu',
  availableInEditions: ['global', 'cn'],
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
      baseUrl: 'https://xindu.xyz/v1',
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
      apiKey: 'https://xindu.xyz',
      docs: 'https://xindu.xyz',
      models: 'https://xindu.xyz',
      official: 'https://xindu.xyz'
    }
  }
})
