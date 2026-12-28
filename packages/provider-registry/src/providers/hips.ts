import { defineProvider } from './types'

const usd = (perMillionTokens: number) => ({ currency: 'USD', perMillionTokens }) as const

// HIPS Certified list prices, USD per million tokens: https://hips.com/api/models
const price = (input: number, cacheRead: number, output: number) => ({
  input: usd(input),
  output: usd(output),
  cacheRead: usd(cacheRead)
})

export default defineProvider({
  id: 'hips',
  name: 'HIPS',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  // The open-weight chat models listed below, with the limits and prices HIPS serves them at.
  modelListSource: 'registry',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://ai.hips.com/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://console.hips.com/keys',
      docs: 'https://hips.com/docs',
      models: 'https://hips.com/inference/models',
      official: 'https://hips.com'
    }
  },
  overrides: [
    {
      modelId: 'deepseek-v4-1-flash',
      apiModelId: 'deepseek-v4.1-flash',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 393216 },
      pricing: price(0.14, 0.0042, 0.56)
    },
    {
      modelId: 'deepseek-v4-1-flash',
      apiModelId: 'deepseek-v4.1-flash-1017',
      name: 'DeepSeek V4.1 Flash (1017)',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 393216 },
      pricing: price(0.1372, 0.004116, 0.4116)
    },
    {
      modelId: 'deepseek-v4-1-flash',
      apiModelId: 'deepseek-v4.1-flash-1214',
      name: 'DeepSeek V4.1 Flash (1214)',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 393216 },
      pricing: price(0.1372, 0.004116, 0.4116)
    },
    {
      modelId: 'deepseek-v4-pro',
      apiModelId: 'deepseek-v4-pro',
      capabilities: { force: ['function-call', 'reasoning', 'structured-output'] },
      inputModalities: ['text'],
      limits: { contextWindow: 1048576, maxOutputTokens: 393216 },
      pricing: price(1.3, 0.100001, 2.8)
    },
    {
      modelId: 'deepseek-v4-pro',
      apiModelId: 'deepseek-v4-pro-0813',
      name: 'DeepSeek V4 Pro (0813)',
      capabilities: { force: ['function-call', 'reasoning', 'structured-output'] },
      inputModalities: ['text'],
      limits: { contextWindow: 1048576, maxOutputTokens: 393216 },
      pricing: price(1.82, 0.140002, 3.64)
    },
    {
      modelId: 'devstral-small-2-24b-instruct',
      apiModelId: 'devstral-small-2-24b-instruct-2512',
      name: 'Devstral Small 2 24B Instruct',
      family: 'devstral',
      ownedBy: 'mistral',
      capabilities: { force: ['function-call', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 393216, maxOutputTokens: 32768 },
      pricing: price(0.098, 0.0098, 0.294)
    },
    {
      modelId: 'gemma-4-31b-it',
      apiModelId: 'gemma-4-31b-it',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.1372, 0.01372, 0.392)
    },
    {
      modelId: 'gemma-4-e4b-it',
      apiModelId: 'gemma-4-e4b-it-8b',
      name: 'Gemma 4 E4B IT',
      family: 'gemma',
      ownedBy: 'google',
      capabilities: { force: ['function-call', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 32768 },
      pricing: price(0.03234, 0.003234, 0.09604)
    },
    {
      modelId: 'glm-5-3',
      apiModelId: 'glm-5.3',
      capabilities: { force: ['function-call', 'reasoning', 'structured-output'] },
      inputModalities: ['text'],
      limits: { contextWindow: 1048576, maxOutputTokens: 131072 },
      pricing: price(1.05, 0.125, 3.36)
    },
    {
      modelId: 'glm-5-4',
      apiModelId: 'glm-5.4',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1000000, maxOutputTokens: 131072 },
      pricing: price(1.666, 0.309402, 5.236)
    },
    {
      modelId: 'gpt-oss-120b',
      apiModelId: 'gpt-oss-120b',
      capabilities: { force: ['function-call', 'reasoning'] },
      inputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 32768 },
      pricing: price(0.0294, 0.00294, 0.147)
    },
    {
      modelId: 'gpt-oss-20b',
      apiModelId: 'gpt-oss-20b',
      capabilities: { force: ['function-call', 'reasoning'] },
      inputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 32768 },
      pricing: price(0.01764, 0.001764, 0.0882)
    },
    {
      modelId: 'granite-4-2-8b',
      apiModelId: 'granite-4.2-8b',
      name: 'Granite 4.2 8B',
      family: 'granite',
      ownedBy: 'ibm',
      capabilities: { force: ['function-call'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 32768 },
      pricing: price(0.0588, 0.00588, 0.147)
    },
    {
      modelId: 'kimi-k3-1-pro',
      apiModelId: 'kimi-k3.1-pro',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 1048576 },
      pricing: price(2.1, 0.21, 10.5)
    },
    {
      modelId: 'mimo-v2-6-pro',
      apiModelId: 'mimo-v2.6-pro',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 131072 },
      pricing: price(0.5418, 0.004536, 1.0962)
    },
    {
      modelId: 'ministral-3-14b-instruct',
      apiModelId: 'ministral-3-14b-instruct-2512',
      capabilities: { force: ['function-call', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.196, 0.0196, 0.196)
    },
    {
      modelId: 'ministral-3-8b-instruct',
      apiModelId: 'ministral-3-8b-instruct-2512',
      capabilities: { force: ['function-call', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.147, 0.0147, 0.147)
    },
    {
      modelId: 'muse-glimmer-30b',
      apiModelId: 'muse-glimmer-30b',
      capabilities: { force: ['function-call', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 131072, maxOutputTokens: 32768 },
      pricing: price(0.294, 0.0294, 1.176)
    },
    {
      modelId: 'north-mini-code-1-0',
      apiModelId: 'north-mini-code-1.0-30b',
      capabilities: { force: ['function-call'] },
      inputModalities: ['text'],
      limits: { contextWindow: 500000, maxOutputTokens: 32768 },
      pricing: price(0.147, 0.0147, 0.588)
    },
    {
      modelId: 'nemotron-3-nano-30b-a3b',
      apiModelId: 'nvidia-nemotron-3-nano-30b-a3b',
      capabilities: { force: ['function-call', 'reasoning'] },
      inputModalities: ['text'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.0588, 0.00588, 0.2352)
    },
    {
      modelId: 'nemotron-3-5-lightning-30b-a3b',
      apiModelId: 'nvidia-nemotron-3.5-lightning-30b-a3b',
      capabilities: { force: ['function-call', 'reasoning'] },
      inputModalities: ['text'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.0196, 0.00196, 0.09408)
    },
    {
      modelId: 'qwen3-30b-a3b-instruct',
      apiModelId: 'qwen3-30b-a3b-instruct-2507',
      capabilities: { force: ['function-call'] },
      inputModalities: ['text'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.0882, 0.00882, 0.294)
    },
    {
      modelId: 'qwen3-5-9b',
      apiModelId: 'qwen3.5-9b',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.0784, 0.00784, 0.1274)
    },
    {
      modelId: 'qwen3-6-35b-a3b',
      apiModelId: 'qwen3.6-35b-a3b',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.049, 0.0049, 0.686)
    },
    {
      modelId: 'qwen3-8-27b',
      apiModelId: 'qwen3.8-27b',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.03822, 0.003822, 1.225)
    }
  ]
})
