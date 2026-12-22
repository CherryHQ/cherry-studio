import { defineProvider } from './types'

export default defineProvider({
  id: 'malibu',
  name: 'Malibu',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://api.malibu.tech'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.malibu.tech/v1',
      modelsApiUrls: { default: 'https://api.malibu.tech/v1/models' }
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://api.malibu.tech/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://malibu.tech/console/keys',
      docs: 'https://malibu.tech/docs',
      models: 'https://malibu.tech/models',
      official: 'https://malibu.tech'
    }
  },
  // Limits and input types follow Malibu's live catalog, which differs from the creators' hosted APIs.
  overrides: [
    {
      modelId: 'deepseek-v4-flash',
      apiModelId: 'deepseek-v4-flash',
      limits: { contextWindow: 131072, maxOutputTokens: 32768 }
    },
    { modelId: 'llama-3-2-3b-instruct', apiModelId: 'llama-3.2-3b-instruct', limits: { contextWindow: 20000 } },
    {
      modelId: 'qwen3-8-27b',
      apiModelId: 'qwen3.8-27b',
      capabilities: { remove: ['image-recognition', 'video-recognition'] },
      inputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 32768 }
    },
    {
      modelId: 'inkling-2-mini',
      apiModelId: 'inkling-2-mini',
      capabilities: { remove: ['image-recognition'] },
      inputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 32768 }
    },
    {
      modelId: 'glm-5-3-flash',
      apiModelId: 'glm-5.3-flash',
      capabilities: { remove: ['image-recognition', 'video-recognition'] },
      inputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 65536 }
    },
    { modelId: 'gpt-6-2-astra', apiModelId: 'gpt-6.2-astra', limits: { contextWindow: 400000 } },
    {
      modelId: 'claude-opus-5-5',
      apiModelId: 'claude-opus-5.5',
      limits: { contextWindow: 200000, maxOutputTokens: 64000 }
    },
    {
      modelId: 'claude-sonnet-5-5',
      apiModelId: 'claude-sonnet-5.5',
      limits: { contextWindow: 200000, maxOutputTokens: 64000 }
    },
    {
      modelId: 'claude-fable-5-2',
      apiModelId: 'claude-fable-5.2',
      limits: { contextWindow: 200000, maxOutputTokens: 64000 }
    },
    {
      modelId: 'gemini-4-neon',
      apiModelId: 'gemini-4-neon',
      capabilities: { remove: ['audio-recognition', 'video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1000000, maxOutputTokens: 65536 }
    },
    {
      modelId: 'kimi-k3',
      apiModelId: 'kimi-k3',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image']
    },
    { modelId: 'deepseek-v4-1-flash', apiModelId: 'deepseek-v4.1-flash', limits: { maxOutputTokens: 131072 } },
    { modelId: 'deepseek-v4-pro', apiModelId: 'deepseek-v4-pro-0813', limits: { maxOutputTokens: 131072 } },
    { modelId: 'deepseek-v4-1-flash', apiModelId: 'deepseek-v4.1-flash-1214', limits: { maxOutputTokens: 131072 } },
    {
      modelId: 'kimi-k3-1-pro',
      apiModelId: 'kimi-k3.1-pro',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { maxOutputTokens: 131072 }
    },
    {
      modelId: 'gemini-4-carbon',
      apiModelId: 'gemini-4-carbon',
      capabilities: { remove: ['audio-recognition', 'video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1000000, maxOutputTokens: 65536 }
    },
    {
      modelId: 'gemini-4-argon',
      apiModelId: 'gemini-4-argon',
      capabilities: { remove: ['audio-recognition', 'video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1000000, maxOutputTokens: 65536 }
    },
    { modelId: 'grok-4-7', apiModelId: 'grok-4.7', limits: { maxOutputTokens: 131072 } },
    {
      modelId: 'mimo-v2-6-pro',
      apiModelId: 'mimo-v2.6-pro',
      capabilities: { remove: ['audio-recognition', 'video-recognition'] },
      inputModalities: ['text', 'image']
    },
    {
      modelId: 'kimi-k3-1-pro-highspeed',
      apiModelId: 'kimi-k3.1-pro-highspeed',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { maxOutputTokens: 131072 }
    },
    { modelId: 'deepseek-v4-pro', apiModelId: 'deepseek-v4-pro', limits: { maxOutputTokens: 131072 } }
  ]
})
