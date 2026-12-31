import { defineProvider } from './types'

const webToolModels = [
  'gemini-2',
  'gemini-3',
  'gemini-4-argon',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-helium',
  'gemini-flash-latest',
  'gemini-pro-latest',
  'gemini-flash-lite-latest'
]
const webSearchImageModels = ['gemini-3-pro-image', 'gemini-3-pro-image-preview', 'gemini-nano-banana-3']

export default defineProvider({
  id: 'gemini',
  name: 'Gemini',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'google-generate-content',
  endpointConfigs: {
    'google-generate-content': {
      adapterFamily: 'google',
      baseUrl: 'https://generativelanguage.googleapis.com'
    }
  },
  overrides: [
    {
      apiModelId: 'gemini-helium',
      pricing: {
        input: { currency: 'USD', perMillionTokens: 1.5 },
        output: { currency: 'USD', perMillionTokens: 7.5 },
        cacheRead: { currency: 'USD', perMillionTokens: 0.075 }
      }
    }
  ],
  serverTools: [
    {
      id: 'web-search',
      modelScope: 'model-dependent',
      modelIdPrefixes: webToolModels,
      modelIds: ['gemini-nano-banana-3'],
      imageModelIds: webSearchImageModels
    },
    { id: 'url-context', modelScope: 'model-dependent', modelIdPrefixes: webToolModels }
  ],
  metadata: {
    website: {
      apiKey: 'https://aistudio.google.com/app/apikey',
      docs: 'https://ai.google.dev/gemini-api/docs',
      models: 'https://ai.google.dev/gemini-api/docs/models/gemini',
      official: 'https://gemini.google.com/'
    }
  }
})
