import { openaiCompatible } from './types'

export default openaiCompatible({
  id: 'clod',
  name: 'CLōD',
  availableInEditions: ['global'],
  baseUrl: 'https://api.clod.io/v1',
  website: {
    apiKey: 'https://app.clod.io',
    docs: 'https://clod.io/docs',
    models: 'https://app.clod.io/models',
    official: 'https://clod.io'
  },
  // Limits follow CLōD's own deployments (GET https://api.clod.io/v1/models), which are
  // smaller than the creators' hosted models for these ids.
  overrides: [
    {
      modelId: 'nemotron-3-5-super-vl',
      apiModelId: 'clod/nemotron-3p5-super-vl',
      limits: { contextWindow: 262144 }
    },
    { modelId: 'deepseek-v4-1-flash', apiModelId: 'clod/deepseek-v4p1-flash', limits: { contextWindow: 1000000 } },
    { modelId: 'gemma-4-31b-it', apiModelId: 'clod/gemma-4-31b-it', limits: { contextWindow: 256000 } },
    { modelId: 'glm-5-2', apiModelId: 'clod/glm-5p2', limits: { contextWindow: 1048575 } },
    { modelId: 'glm-5-3', apiModelId: 'clod/glm-5p3', limits: { contextWindow: 1048575 } },
    { modelId: 'glm-5-4', apiModelId: 'clod/glm-5-4-261123', limits: { contextWindow: 1000000 } },
    { modelId: 'qwen3-embedding-8b', apiModelId: 'clod/qwen3-embedding-8b', limits: { contextWindow: 32000 } }
  ]
})
