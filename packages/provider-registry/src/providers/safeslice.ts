import { defineProvider } from './types'

export default defineProvider({
  id: 'safeslice',
  name: 'SafeSlice',
  availableInEditions: ['global'],
  defaultChatEndpoint: null,
  modelListSource: 'registry',
  endpointConfigs: {
    'jina-rerank': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.vitalfew.dev'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://vitalfew.dev/',
      docs: 'https://api.vitalfew.dev/llms.txt',
      models: 'https://api.vitalfew.dev/v1/models',
      official: 'https://vitalfew.dev'
    }
  },
  overrides: [
    {
      apiModelId: 'safeslice/safeslice-v2',
      modelId: 'safeslice-v2',
      endpointTypes: ['jina-rerank']
    }
  ]
})
