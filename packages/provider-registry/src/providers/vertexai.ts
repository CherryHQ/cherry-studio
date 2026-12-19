import { defineProvider } from './types'

const claudeWebSearchModels = [
  'claude-opus-4',
  'claude-sonnet-4',
  'claude-haiku-4',
  'claude-3-5-haiku',
  'claude-3-5-sonnet',
  'claude-3-7-sonnet'
]
const geminiWebToolModels = [
  'gemini-2',
  'gemini-3',
  'gemini-4-argon',
  'gemini-flash-latest',
  'gemini-pro-latest',
  'gemini-flash-lite-latest',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon'
]

export default defineProvider({
  id: 'vertexai',
  name: 'VertexAI',
  // Publisher discovery excludes Claude models served through the Anthropic adapter.
  supplementModelsFromRegistry: true,
  availableInEditions: ['global'],
  defaultChatEndpoint: 'google-generate-content',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'google-vertex-anthropic'
    },
    'google-generate-content': {
      adapterFamily: 'google-vertex'
    }
  },
  overrides: [
    {
      apiModelId: 'gemini-helium',
      // Standard PayGo rates; the Helium offer is limited to the global endpoint.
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
      modelIdPrefixes: [...claudeWebSearchModels, ...geminiWebToolModels],
      modelIds: ['gemini-nano-banana-3'],
      imageModelIds: ['gemini-3-pro-image', 'gemini-3-pro-image-preview', 'gemini-nano-banana-3']
    },
    // Gemini-only: @ai-sdk/google-vertex/anthropic exposes no webFetch tool,
    // so Claude-on-Vertex cannot serve url-context.
    {
      id: 'url-context',
      modelScope: 'model-dependent',
      modelIdPrefixes: geminiWebToolModels,
      vendors: ['gemini']
    }
  ],
  metadata: {
    website: {
      apiKey: 'https://console.cloud.google.com/apis/credentials',
      docs: 'https://cloud.google.com/vertex-ai/generative-ai/docs',
      models: 'https://cloud.google.com/vertex-ai/generative-ai/docs/learn/models',
      official: 'https://cloud.google.com/vertex-ai'
    }
  },
  modelsDevProvider: 'google-vertex'
})
