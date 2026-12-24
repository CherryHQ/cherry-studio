import { openaiCompatible } from './types'

const usd = (input: number, output: number) =>
  ({
    input: { currency: 'USD', perMillionTokens: input },
    output: { currency: 'USD', perMillionTokens: output }
  }) as const

// Sidehop serves open-weight and uncensored models; ids and prices follow https://api.sidehop.com/v1/models.
export default openaiCompatible({
  id: 'sidehop',
  name: 'Sidehop',
  availableInEditions: ['global'],
  baseUrl: 'https://api.sidehop.com/v1',
  website: {
    apiKey: 'https://sidehop.com/dashboard/keys/',
    docs: 'https://sidehop.com/docs/',
    models: 'https://sidehop.com/models/',
    official: 'https://sidehop.com'
  },
  overrides: [
    {
      modelId: 'deepseek-v4-1-flash',
      apiModelId: 'deepseek-v4.1-flash-1214',
      limits: { contextWindow: 1048576 },
      pricing: usd(0.15, 0.6)
    },
    {
      modelId: 'kimi-k3-1-pro',
      apiModelId: 'kimi-k3.1-pro',
      limits: { contextWindow: 1048576 },
      pricing: usd(0.81, 4.01)
    },
    {
      modelId: 'deepseek-v4-1-flash',
      apiModelId: 'deepseek-v4.1-flash',
      limits: { contextWindow: 1048576 },
      pricing: usd(0.12, 0.51)
    },
    {
      modelId: 'deepseek-v4-pro',
      apiModelId: 'deepseek-v4-pro',
      limits: { contextWindow: 1000000 },
      pricing: usd(1.07, 2.14)
    },
    {
      modelId: 'deepseek-v3-2',
      apiModelId: 'deepseek-v3.2',
      limits: { contextWindow: 163840 },
      pricing: usd(0.21, 0.3)
    },
    {
      modelId: 'deepseek-v4-1-flash',
      apiModelId: 'deepseek-v4.1-flash-1017',
      limits: { contextWindow: 1048576 },
      pricing: usd(0.1, 0.38)
    },
    { modelId: 'kimi-k3', apiModelId: 'kimi-k3', limits: { contextWindow: 1048576 }, pricing: usd(1.15, 6.01) },
    { modelId: 'glm-5-4', apiModelId: 'glm-5.4', limits: { contextWindow: 1000000 }, pricing: usd(0.69, 2.14) },
    { modelId: 'glm-5-3', apiModelId: 'glm-5.3', limits: { contextWindow: 1048576 }, pricing: usd(0.47, 1.57) },
    {
      modelId: 'glm-5-3-flash',
      apiModelId: 'glm-5.3-flash',
      limits: { contextWindow: 262144 },
      pricing: usd(0.12, 0.55)
    },
    {
      modelId: 'minimax-m3-1-flash',
      apiModelId: 'minimax-m3.1-flash',
      limits: { contextWindow: 1000000 },
      pricing: usd(0.15, 0.59)
    },
    {
      modelId: 'muse-ember-1-1',
      apiModelId: 'muse-ember-1.1',
      limits: { contextWindow: 1048576 },
      pricing: usd(0.07, 0.35)
    },
    {
      modelId: 'mistral-5-flash',
      apiModelId: 'mistral-5-flash',
      name: 'Mistral 5 Flash',
      family: 'mistral',
      ownedBy: 'mistral',
      capabilities: { force: ['function-call', 'structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 1048576 },
      pricing: usd(0.07, 0.19)
    },
    {
      modelId: 'muse-glimmer-1-5',
      apiModelId: 'muse-glimmer-1.5',
      name: 'Muse Glimmer 1.5',
      family: 'muse-glimmer',
      ownedBy: 'meta',
      capabilities: { force: ['function-call', 'structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 1048576 },
      pricing: usd(0.21, 0.81)
    },
    { modelId: 'gpt-oss-120b', apiModelId: 'gpt-oss-120b', limits: { contextWindow: 131072 }, pricing: usd(0.1, 0.4) },
    { modelId: 'gpt-oss-20b', apiModelId: 'gpt-oss-20b', limits: { contextWindow: 131072 }, pricing: usd(0.03, 0.15) },
    { modelId: 'qwen3-5-9b', apiModelId: 'qwen3.5-9b', limits: { contextWindow: 262144 }, pricing: usd(0.1, 0.15) },
    {
      modelId: 'qwen3-235b-a22b',
      apiModelId: 'qwen3-235b-a22b-2507',
      limits: { contextWindow: 131072 },
      pricing: usd(0.08, 0.48)
    },
    {
      modelId: 'qwen4-35b-a3b',
      apiModelId: 'qwen4-35b-a3b',
      limits: { contextWindow: 1048576 },
      pricing: usd(0.04, 0.3)
    },
    { modelId: 'gemma-4-31b', apiModelId: 'gemma-4-31b', limits: { contextWindow: 262144 }, pricing: usd(0.07, 0.21) },
    {
      modelId: 'gemma-4-26b-a4b',
      apiModelId: 'gemma-4-26b-a4b',
      limits: { contextWindow: 262144 },
      pricing: usd(0.08, 0.3)
    },
    {
      modelId: 'deepseek-v4-1-flash-uncensored',
      apiModelId: 'deepseek-v4.1-flash-uncensored',
      name: 'DeepSeek V4.1 Flash Uncensored',
      family: 'deepseek-flash',
      ownedBy: 'deepseek',
      capabilities: { force: ['function-call', 'structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 1048576 },
      pricing: usd(0.12, 0.51)
    },
    {
      modelId: 'glm-5-3-flash-uncensored',
      apiModelId: 'glm-5.3-flash-uncensored',
      name: 'GLM-5.3-Flash Uncensored',
      family: 'glm',
      ownedBy: 'zhipu',
      capabilities: { force: ['function-call', 'structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 262144 },
      pricing: usd(0.12, 0.4)
    },
    {
      modelId: 'abliterated-large-flash-v2',
      apiModelId: 'abliterated-large-flash-v2',
      name: 'Abliterated Large Flash v2',
      family: 'abliterated',
      ownedBy: 'abliteration-ai',
      capabilities: { force: ['function-call', 'structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 1000000 },
      pricing: usd(0.75, 1.5)
    },
    {
      modelId: 'abliterated-large-v2',
      apiModelId: 'abliterated-large-v2',
      name: 'Abliterated Large v2',
      family: 'abliterated',
      ownedBy: 'abliteration-ai',
      capabilities: { force: ['function-call', 'structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 1000000 },
      pricing: usd(1.85, 3.1)
    },
    {
      modelId: 'abliterated-large-flash',
      apiModelId: 'abliterated-large-flash',
      name: 'Abliterated Large Flash',
      family: 'abliterated',
      ownedBy: 'abliteration-ai',
      capabilities: { force: ['function-call', 'structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 1000000 },
      pricing: usd(0.75, 1.5)
    },
    {
      modelId: 'deepseek-v4-1-flash-1017-uncensored',
      apiModelId: 'deepseek-v4.1-flash-1017-uncensored',
      name: 'DeepSeek V4.1 Flash 1017 Uncensored',
      family: 'deepseek-flash',
      ownedBy: 'deepseek',
      capabilities: { force: ['function-call', 'structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 1000000 },
      pricing: usd(0.2, 0.82)
    },
    {
      modelId: 'deepseek-v4-1-flash-1214-uncensored',
      apiModelId: 'deepseek-v4.1-flash-1214-uncensored',
      name: 'DeepSeek V4.1 Flash 1214 Uncensored',
      family: 'deepseek-flash',
      ownedBy: 'deepseek',
      capabilities: { force: ['function-call', 'structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 1000000 },
      pricing: usd(0.12, 0.51)
    },
    {
      modelId: 'qwen3-6-plus-uncensored',
      apiModelId: 'qwen3.6-plus-uncensored',
      name: 'Qwen 3.6 Plus Uncensored',
      family: 'qwen',
      ownedBy: 'alibaba',
      capabilities: { force: ['function-call'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 1000000 },
      pricing: usd(0.39, 2.3)
    },
    {
      modelId: 'gemma-4-26b-a4b-uncensored',
      apiModelId: 'gemma-4-26b-a4b-uncensored',
      name: 'Gemma 4 26B A4B Uncensored',
      family: 'gemma',
      ownedBy: 'google',
      capabilities: { force: ['structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 262144 },
      pricing: usd(0.12, 0.55)
    },
    {
      modelId: 'glm-4-7-flash-heretic',
      apiModelId: 'glm-4.7-flash-heretic',
      name: 'GLM-4.7-Flash Heretic',
      family: 'glm-flash',
      ownedBy: 'zhipu',
      capabilities: { force: ['function-call', 'structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 200000 },
      pricing: usd(0.05, 0.25)
    },
    {
      modelId: 'venice-uncensored-1-2',
      apiModelId: 'venice-uncensored-1.2',
      name: 'Venice Uncensored 1.2',
      family: 'venice',
      ownedBy: 'venice',
      capabilities: { force: ['structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 128000 },
      pricing: usd(0.13, 0.56)
    },
    {
      modelId: 'venice-uncensored-role-play',
      apiModelId: 'venice-uncensored-role-play',
      name: 'Venice Uncensored Role Play',
      family: 'venice',
      ownedBy: 'venice',
      capabilities: { force: ['structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 128000 },
      pricing: usd(0.31, 1.24)
    },
    {
      modelId: 'kimi-k3-1-pro-abliterated',
      apiModelId: 'kimi-k3.1-pro-abliterated',
      name: 'Kimi K3.1 Pro Abliterated',
      family: 'kimi-k3.1',
      ownedBy: 'moonshot',
      capabilities: { force: ['function-call', 'structured-output'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 1048576 },
      pricing: usd(1.49, 7.44)
    }
  ]
})
