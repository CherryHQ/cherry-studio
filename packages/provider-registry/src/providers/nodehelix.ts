import { openaiCompatible } from './types'

const usd = (input: number, output: number, cacheRead: number) => ({
  input: { currency: 'USD' as const, perMillionTokens: input },
  output: { currency: 'USD' as const, perMillionTokens: output },
  cacheRead: { currency: 'USD' as const, perMillionTokens: cacheRead }
})

export default openaiCompatible({
  id: 'nodehelix',
  name: 'NodeHelix',
  availableInEditions: ['global'],
  baseUrl: 'https://nodehelix.io/api/v1',
  anthropic: 'https://nodehelix.io',
  website: {
    apiKey: 'https://nodehelix.io/dashboard/ai',
    docs: 'https://nodehelix.io/docs',
    models: 'https://nodehelix.io/models',
    official: 'https://nodehelix.io'
  },
  overrides: [
    {
      apiModelId: 'deepseek-v4.1-flash',
      limits: { contextWindow: 1024000, maxOutputTokens: 32768 },
      pricing: usd(0.21, 0.84, 0.0042)
    },
    {
      apiModelId: 'deepseek-v4.1-flash-economy',
      name: 'DeepSeek V4.1 Flash Economy',
      family: 'deepseek-flash',
      ownedBy: 'deepseek',
      capabilities: { force: ['function-call', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 1024000, maxOutputTokens: 32768 },
      pricing: usd(0.168, 0.672, 0.00336)
    },
    {
      apiModelId: 'deepseek-v4-pro',
      limits: { contextWindow: 1024000, maxOutputTokens: 32768 },
      pricing: usd(0.792, 2.376, 0.0264)
    },
    {
      apiModelId: 'deepseek-v4-flash',
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(0.528, 1.584, 0.0168)
    },
    {
      apiModelId: 'glm-5.4',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1024000, maxOutputTokens: 32768 },
      pricing: usd(1.26, 3.96, 0.234)
    },
    {
      apiModelId: 'glm-5.3-flash',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1024000, maxOutputTokens: 32768 },
      pricing: usd(0.15, 0.5, 0.03)
    },
    {
      apiModelId: 'glm-5.2',
      limits: { contextWindow: 1024000, maxOutputTokens: 32768 },
      pricing: usd(0.84, 2.64, 0.156)
    },
    {
      apiModelId: 'seed-2.1-turbo',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 256000, maxOutputTokens: 32768 },
      pricing: usd(0.45, 2.25, 0.09)
    },
    {
      apiModelId: 'seed-2.0-pro',
      name: 'Seed 2.0 Pro',
      family: 'seed',
      capabilities: { force: ['function-call', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 256000, maxOutputTokens: 32768 },
      pricing: usd(0.45, 2.7, 0.09)
    },
    {
      apiModelId: 'seed-2.0-lite',
      name: 'Seed 2.0 Lite',
      family: 'seed',
      capabilities: { force: ['image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 256000, maxOutputTokens: 32768 },
      pricing: usd(0.225, 1.8, 0.045)
    },
    {
      apiModelId: 'seed-2.0-mini',
      name: 'Seed 2.0 Mini',
      family: 'seed',
      capabilities: { force: ['image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 256000, maxOutputTokens: 32768 },
      pricing: usd(0.09, 0.36, 0.018)
    },
    {
      apiModelId: 'seed-2.0-code',
      name: 'Seed 2.0 Code',
      family: 'seed',
      capabilities: { force: ['function-call', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: usd(0.6, 3.6, 0.12)
    }
  ]
})
