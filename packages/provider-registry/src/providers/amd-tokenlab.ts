import { openaiCompatible } from './types'

const TOKEN_LAB_URL = 'https://notebooks.amd.com/tokenlab'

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
      limits: { contextWindow: 1048576, maxOutputTokens: 384000 }
    },
    {
      modelId: 'deepseek-v4-flash',
      apiModelId: 'DeepSeek-V4-Flash',
      limits: { contextWindow: 1048576, maxOutputTokens: 384000 }
    },
    {
      modelId: 'qwen3-8-27b',
      apiModelId: 'Qwen3.8-27B',
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 }
    },
    {
      modelId: 'gemma-4-31b-it',
      apiModelId: 'Gemma-4-31B-IT',
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 }
    },
    {
      modelId: 'minicpm-v-4-7-35b-a3b',
      apiModelId: 'MiniCPM-V-4.7-35B-A3B',
      name: 'MiniCPM-V 4.7 35B A3B',
      family: 'minicpm',
      ownedBy: 'openbmb',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 262144, maxOutputTokens: 262144 }
    },
    {
      modelId: 'minicpm5-2b',
      apiModelId: 'MiniCPM5-2B',
      name: 'MiniCPM5 2B',
      family: 'minicpm',
      ownedBy: 'openbmb',
      capabilities: { force: ['function-call', 'reasoning'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 131072 }
    },
    {
      modelId: 'minicpm-v-4-7-1b',
      apiModelId: 'MiniCPM-V-4.7-1B',
      name: 'MiniCPM-V 4.7 1B',
      family: 'minicpm',
      ownedBy: 'openbmb',
      capabilities: { force: ['reasoning', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 200000, maxOutputTokens: 200000 }
    }
  ]
})
