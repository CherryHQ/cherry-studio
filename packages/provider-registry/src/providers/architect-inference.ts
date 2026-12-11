import { defineProvider } from './types'

/**
 * The model list changes with the offers on the exchange, so the public `/v1/models?kind=text` (no key
 * needed) fills it at runtime. `architect.auto` lets the exchange choose the model for each request.
 */
export default defineProvider({
  id: 'architect-inference',
  name: 'Architect Inference',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://router.inference.ai.exchange/v1',
      modelsApiUrls: { default: 'https://router.inference.ai.exchange/v1/models?kind=text' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://liquidinference.ai/docs/keys?utm_source=cherry-studio&utm_medium=registry',
      docs: 'https://liquidinference.ai/docs/connect-cherry-studio?utm_source=cherry-studio&utm_medium=registry',
      models: 'https://liquidinference.ai/models?utm_source=cherry-studio&utm_medium=registry',
      official: 'https://architect.co/inference/?utm_source=cherry-studio&utm_medium=registry'
    }
  }
})
