import { openaiCompatible } from './types'

// AMD records the sign-up channel from `source` on its sign-in page, not on Token Factory.
// The sign-in page returns to Token Factory and forwards signed-in visitors straight there.
const TOKEN_FACTORY_URL =
  'https://developer.amd.com.cn/login?source=pJDtMPfnY&returnUrl=https%3A%2F%2Fdeveloper.amd.com.cn%2Fradeon%2Ftokenfactory'

export default openaiCompatible({
  id: 'radeon-cloud',
  name: 'AMD GPU Cloud',
  availableInEditions: ['global', 'cn'],
  baseUrl: 'https://developer.amd.com.cn/radeon/v1',
  website: {
    apiKey: TOKEN_FACTORY_URL,
    docs: 'https://developer.amd.com.cn/radeon/',
    models: TOKEN_FACTORY_URL,
    official: 'https://developer.amd.com.cn/radeon/'
  },
  // Limits and modalities follow AMD's own deployments, which differ from the creators' hosted APIs.
  overrides: [
    { modelId: 'deepseek-v4-flash', apiModelId: 'DeepSeek-V4-Flash' },
    { modelId: 'deepseek-v4-1-flash', apiModelId: 'DeepSeek-V4.1-Flash' },
    {
      modelId: 'gemma-4-31b-it',
      apiModelId: 'Gemma-4-31B-IT',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image']
    },
    {
      modelId: 'glm-5-3-flash',
      apiModelId: 'GLM-5.3-Flash',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144 }
    },
    { modelId: 'hy4-flash', apiModelId: 'Hy4-flash', limits: { contextWindow: 1048320 } },
    {
      modelId: 'inkling-2-mini',
      apiModelId: 'Inkling-2-Mini',
      limits: { contextWindow: 131072, maxOutputTokens: 32768 }
    },
    {
      modelId: 'mimo-v2-6-flash',
      apiModelId: 'MiMo-V2.6-Flash',
      capabilities: { remove: ['audio-recognition', 'video-recognition'] },
      inputModalities: ['text', 'image']
    },
    {
      modelId: 'qwen3-8-27b',
      apiModelId: 'Qwen3.8-27B',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144 }
    },
    {
      modelId: 'qwen3-8-flash-next',
      apiModelId: 'Qwen3.8-Flash-Next',
      capabilities: { remove: ['image-recognition', 'video-recognition'] },
      inputModalities: ['text'],
      limits: { contextWindow: 262144, maxOutputTokens: 262144 }
    },
    // The models below are not in models.json, so each row carries its own metadata.
    {
      modelId: 'qwen4-35b-a3b',
      apiModelId: 'Qwen4-35B-A3B',
      name: 'Qwen4 35B-A3B',
      family: 'qwen',
      ownedBy: 'alibaba',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 1048576, maxOutputTokens: 1048576 }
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
      limits: { contextWindow: 262144, maxOutputTokens: 32768 }
    },
    {
      modelId: 'minicpm-v-4-7-1b',
      apiModelId: 'MiniCPM-V-4.7-1B',
      name: 'MiniCPM-V 4.7 1B',
      family: 'minicpm',
      ownedBy: 'openbmb',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 200000, maxOutputTokens: 32768 }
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
      limits: { contextWindow: 131072, maxOutputTokens: 131072 }
    }
  ]
})
