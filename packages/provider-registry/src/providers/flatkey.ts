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
  // Flatkey takes Seedream's input pictures as JSON on `/v1/images/generations`. The New API adapter
  // sends them as multipart to `/v1/images/edits`, so these models only take text here.
  overrides: [
    { apiModelId: 'seedream-4-5', modelId: 'seedream-4-5', inputModalities: ['text'] },
    {
      apiModelId: 'seedream-5-0',
      modelId: 'seedream-5-0',
      name: 'Seedream 5.0',
      ownedBy: 'bytedance',
      capabilities: { force: ['image-generation'] },
      inputModalities: ['text'],
      outputModalities: ['image']
    },
    { apiModelId: 'seedream-5-0-flash', modelId: 'seedream-5-0-flash', inputModalities: ['text'] },
    { apiModelId: 'seedream-5-0-pro', modelId: 'seedream-5-0-pro', inputModalities: ['text'] }
  ],
  metadata: {
    website: {
      apiKey: 'https://console.flatkey.ai/keys',
      docs: 'https://docs.flatkey.ai',
      models: 'https://flatkey.ai/models',
      official: 'https://flatkey.ai'
    }
  }
})
