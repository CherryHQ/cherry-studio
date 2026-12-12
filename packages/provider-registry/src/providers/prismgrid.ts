import { defineProvider } from './types'

/**
 * PrismGrid is a New API–based multi-protocol gateway: one host and one key
 * serve OpenAI Chat Completions / Responses, Anthropic Messages and Gemini
 * generateContent. Route every protocol through the `newapi` adapter, which
 * re-derives the version segment per route (/v1 for chat / responses /
 * messages, /v1beta for Gemini), so only the bare host is declared here.
 */
export default defineProvider({
  id: 'prismgrid',
  name: 'PrismGrid',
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
      baseUrl: 'https://prismgridapi.com',
      reasoningFormat: { type: 'openai-chat' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://prismgridapi.com/sign-up?aff=PcPv&ref=cherry-studio',
      docs: 'https://prismgridapi.com/docs',
      models: 'https://prismgridapi.com/pricing',
      official: 'https://prismgridapi.com'
    }
  }
})
