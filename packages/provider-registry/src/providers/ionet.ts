import { openaiCompatible } from './types'

// Deployment limits and tool support follow IO's public models list
// (GET https://api.intelligence.io.solutions/api/v1/models) where it differs from the canonical model.
const contextWindows: Record<string, number> = {
  'deepseek-r1': 128000,
  'glm-4-6': 131072,
  'gpt-oss-20b': 64000,
  'llama-3-3-70b-instruct': 128000
}

export default openaiCompatible({
  id: 'ionet',
  name: 'IO Intelligence',
  availableInEditions: ['global', 'cn'],
  baseUrl: 'https://api.intelligence.io.solutions/api/v1',
  website: {
    apiKey: 'https://ai.io.net/ai/api-keys',
    docs: 'https://io.net/docs/guides/intelligence/api-keys-and-secrets',
    models: 'https://io.net/intelligence',
    official: 'https://io.net/'
  },
  modelsDevProvider: 'io-net',
  modelTemplates: [
    ...Object.entries(contextWindows).map(([modelId, contextWindow]) => ({ modelId, limits: { contextWindow } })),
    // IO lists supports_tools: false for this deployment.
    { modelId: 'llama-4-maverick-17b-128e-instruct', capabilities: { remove: ['function-call'] } },
    // IO-only deployments with no canonical model: carry their metadata here.
    {
      modelId: 'mistral-nemo-instruct',
      name: 'Mistral Nemo Instruct 2407',
      ownedBy: 'mistral',
      capabilities: { force: ['function-call'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 131072 }
    },
    {
      modelId: 'qwen3-coder-480b-a35b-instruct-int4-mixed-ar',
      name: 'Qwen 3 Coder 480B',
      ownedBy: 'alibaba',
      capabilities: { force: ['function-call'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 106000 }
    }
  ]
})
