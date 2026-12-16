import { openaiCompatible } from './types'

const TOKEN_LAB_URL = 'https://notebooks.amd.com/tokenlab'

// Token Lab meters usage in points, not money, so no model may inherit a creator's rates.
const free = { currency: 'USD', perMillionTokens: 0 } as const
const pricing = { input: free, output: free, cacheRead: free, cacheWrite: free }

export default openaiCompatible({
  id: 'amd-tokenlab',
  name: 'AMD GPU Cloud (Global)',
  availableInEditions: ['global'],
  baseUrl: 'https://api.tokenlab.amd.com/v1',
  website: {
    apiKey: TOKEN_LAB_URL,
    docs: TOKEN_LAB_URL,
    models: TOKEN_LAB_URL,
    official: TOKEN_LAB_URL
  },
  overrides: [
    {
      modelId: 'deepseek-v4-1-flash',
      apiModelId: 'DeepSeek-V4.1-Flash',
      limits: { contextWindow: 1048576, maxOutputTokens: 384000 },
      pricing
    },
    {
      modelId: 'deepseek-v4-flash',
      apiModelId: 'DeepSeek-V4-Flash',
      limits: { contextWindow: 1048576, maxOutputTokens: 384000 },
      pricing
    },
    {
      modelId: 'qwen3-8-27b',
      apiModelId: 'Qwen3.8-27B',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing
    },
    {
      modelId: 'gemma-4-31b-it',
      apiModelId: 'Gemma-4-31B-IT',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing
    },
    {
      modelId: 'qwen4-35b-a3b',
      apiModelId: 'Qwen4-35B-A3B',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 262144 },
      pricing,
      // The creator entry declares no thinking levels; Qwen4 accepts off, low, high and xhigh.
      reasoningContracts: {
        'openai-chat-completions': {
          support: { controls: [{ kind: 'effort', values: ['none', 'low', 'high', 'xhigh'] }] }
        }
      }
    },
    {
      modelId: 'minicpm-v-4-7-35b-a3b',
      apiModelId: 'MiniCPM-V-4.7-35B-A3B',
      name: 'MiniCPM-V 4.7 35B A3B',
      family: 'minicpm',
      ownedBy: 'openbmb',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing
    },
    {
      modelId: 'minicpm5-2b',
      apiModelId: 'MiniCPM5-2B',
      name: 'MiniCPM5 2B',
      family: 'minicpm',
      ownedBy: 'openbmb',
      capabilities: { force: ['function-call', 'reasoning', 'structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 131072 },
      pricing
    },
    {
      modelId: 'minicpm-v-4-7-1b',
      apiModelId: 'MiniCPM-V-4.7-1B',
      name: 'MiniCPM-V 4.7 1B',
      family: 'minicpm',
      ownedBy: 'openbmb',
      capabilities: { force: ['reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      // Token Lab rejects max_tokens above 32768 for this model ("exceeds the maximum output tokens").
      limits: { contextWindow: 200000, maxOutputTokens: 32768 },
      pricing
    }
  ]
})
