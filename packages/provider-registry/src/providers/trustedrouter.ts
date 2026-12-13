import { defineProvider } from './types'

export default defineProvider({
  id: 'trustedrouter',
  name: 'TrustedRouter',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.trustedrouter.com/v1',
      // The unfiltered catalog also lists video/embedding/speech/decision models
      // that this chat-only preset cannot serve; discovery asks for text-output
      // models only (see the TrustedRouter fetcher in `ai/provider/listModels.ts`).
      modelsApiUrls: { default: 'https://api.trustedrouter.com/v1/models?output_modalities=text' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://trustedrouter.com/console/api-keys',
      docs: 'https://trustedrouter.com/docs',
      models: 'https://trustedrouter.com/models',
      official: 'https://trustedrouter.com'
    }
  },
  modelsDevProvider: 'trustedrouter'
})
