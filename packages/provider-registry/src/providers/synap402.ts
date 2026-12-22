import { openaiCompatible } from './types'

/**
 * Synap402 serves these models on GPUs it operates. Prices and context windows mirror the public
 * feed at https://synap402.com/v1/models. Both offers set `limits.contextWindow` explicitly because
 * the serving window can be smaller than the creator's model window. `cacheRead` mirrors the feed's
 * `pricing.cached_prompt_per_million` for each offer.
 */
export default openaiCompatible({
  id: 'synap402',
  name: 'Synap402',
  availableInEditions: ['global'],
  baseUrl: 'https://synap402.com/v1',
  website: {
    apiKey: 'https://synap402.com/account',
    docs: 'https://synap402.com/docs',
    models: 'https://synap402.com/models',
    official: 'https://synap402.com'
  },
  overrides: [
    {
      modelId: 'gpt-oss-20b',
      apiModelId: 'gpt-oss-20b',
      limits: { contextWindow: 131072 },
      pricing: {
        input: { currency: 'USD', perMillionTokens: 0.017 },
        output: { currency: 'USD', perMillionTokens: 0.085 },
        cacheRead: { currency: 'USD', perMillionTokens: 0.008 }
      }
    },
    {
      modelId: 'qwen3-coder-30b-a3b-instruct',
      apiModelId: 'qwen3-coder-30b',
      limits: { contextWindow: 131072 },
      pricing: {
        input: { currency: 'USD', perMillionTokens: 0.0675 },
        output: { currency: 'USD', perMillionTokens: 0.27 },
        cacheRead: { currency: 'USD', perMillionTokens: 0.03375 }
      }
    }
  ]
})
