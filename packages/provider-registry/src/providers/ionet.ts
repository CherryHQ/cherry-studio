import { openaiCompatible } from './types'

// Deployment limits and tool support follow IO's public models list
// (GET https://api.intelligence.io.solutions/api/v1/models) where it differs from the canonical model.
// A template replaces the whole models.dev `limits` object, so each entry carries the output limit too.
const deploymentLimits: Record<string, { contextWindow: number; maxOutputTokens: number }> = {
  'deepseek-r1': { contextWindow: 128000, maxOutputTokens: 4096 },
  'glm-4-6': { contextWindow: 131072, maxOutputTokens: 4096 },
  'gpt-oss-20b': { contextWindow: 64000, maxOutputTokens: 4096 },
  'llama-3-3-70b-instruct': { contextWindow: 128000, maxOutputTokens: 128000 },
  // IO lists 262144, but the deployment rejects requests above 131072 tokens.
  'qwen3-next-80b-a3b-instruct': { contextWindow: 131072, maxOutputTokens: 4096 }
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
    ...Object.entries(deploymentLimits).map(([modelId, limits]) => ({ modelId, limits })),
    // IO lists supports_tools: false and a 430000 window for this deployment, but it rejects requests above 131072 tokens.
    {
      modelId: 'llama-4-maverick-17b-128e-instruct',
      capabilities: { remove: ['function-call'] },
      limits: { contextWindow: 131072, maxOutputTokens: 4096 }
    },
    // IO-only deployments with no canonical model: carry their metadata here.
    {
      modelId: 'mistral-nemo-instruct',
      name: 'Mistral Nemo Instruct 2407',
      ownedBy: 'mistral',
      capabilities: { force: ['function-call'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 4096 }
    },
    {
      modelId: 'qwen3-coder-480b-a35b-instruct-int4-mixed-ar',
      name: 'Qwen 3 Coder 480B',
      ownedBy: 'alibaba',
      capabilities: { force: ['function-call'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 106000, maxOutputTokens: 4096 }
    }
  ]
})
