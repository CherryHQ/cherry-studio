import { openaiCompatible, type ProviderModelOffer } from './types'

const usd = (input: number, output: number, cacheRead?: number) => ({
  input: { currency: 'USD' as const, perMillionTokens: input },
  output: { currency: 'USD' as const, perMillionTokens: output },
  ...(cacheRead === undefined ? {} : { cacheRead: { currency: 'USD' as const, perMillionTokens: cacheRead } })
})

// These models think on their own terms and ignore the requested effort, so no level is offered.
const ignoresEffort: ProviderModelOffer['reasoningContracts'] = {
  'openai-chat-completions': { support: { controls: [] }, wire: { disabled: true } }
}

// Kimi and MiniMax lock sampling on their own APIs; Sidehop accepts both parameters for them.
const samplingParameterSupport = {
  temperature: { supported: true, range: { min: 0, max: 2 } },
  topP: { supported: true, range: { min: 0, max: 1 } },
  topK: { supported: false },
  frequencyPenalty: false,
  presencePenalty: false
} satisfies ProviderModelOffer['parameterSupport']

// Sidehop serves open-weight and uncensored models; ids and prices follow https://api.sidehop.com/v1/models.
// Sidehop caps a reply at 16K or 32K tokens, below what most creators publish.
// The OpenAI-compatible adapter sends no video, so models that inherit it from their creator drop it.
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
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(0.075, 0.3, 0.003)
    },
    {
      modelId: 'kimi-k3-1-pro',
      apiModelId: 'kimi-k3.1-pro',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      parameterSupport: samplingParameterSupport,
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(0.81, 4.01, 0.081)
    },
    {
      modelId: 'kimi-k3-2-flash',
      apiModelId: 'kimi-k3.2-flash',
      name: 'Kimi K3.2 Flash',
      family: 'kimi-k3.2',
      ownedBy: 'moonshot',
      capabilities: { force: ['function-call', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 1048576 },
      pricing: usd(0.29, 1.16, 0.0059)
    },
    {
      modelId: 'deepseek-v4-1-flash',
      apiModelId: 'deepseek-v4.1-flash',
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(0.075, 0.26, 0.003)
    },
    {
      modelId: 'deepseek-v4-pro',
      apiModelId: 'deepseek-v4-pro-0813',
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(0.75, 2.27, 0.034)
    },
    {
      modelId: 'deepseek-v4-pro',
      apiModelId: 'deepseek-v4-pro',
      limits: { contextWindow: 1000000, maxOutputTokens: 32768 },
      pricing: usd(1.07, 2.14, 0.099)
    },
    {
      modelId: 'deepseek-v3-2',
      apiModelId: 'deepseek-v3.2',
      limits: { contextWindow: 163840, maxOutputTokens: 32768 },
      pricing: usd(0.21, 0.3, 0.081)
    },
    {
      modelId: 'deepseek-v4-flash',
      apiModelId: 'deepseek-v4-flash-0731',
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(0.1, 0.19, 0.025)
    },
    {
      modelId: 'deepseek-v4-flash',
      apiModelId: 'deepseek-v4-flash',
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(0.08, 0.17, 0.0025)
    },
    {
      modelId: 'deepseek-v4-1-flash',
      apiModelId: 'deepseek-v4.1-flash-1017',
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(0.1, 0.38, 0.0028)
    },
    {
      modelId: 'kimi-k3',
      apiModelId: 'kimi-k3',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      parameterSupport: samplingParameterSupport,
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(1.15, 6.01, 0.115)
    },
    {
      modelId: 'glm-5-4',
      apiModelId: 'glm-5.4',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1000000, maxOutputTokens: 32768 },
      pricing: usd(0.69, 2.14, 0.129)
    },
    {
      modelId: 'glm-5-3',
      apiModelId: 'glm-5.3',
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(0.47, 1.57, 0.094)
    },
    {
      modelId: 'glm-5-3-flash',
      apiModelId: 'glm-5.3-flash',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: usd(0.12, 0.55, 0.045)
    },
    {
      modelId: 'glm-5-2',
      apiModelId: 'glm-5.2',
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(0.49, 2.21, 0.092)
    },
    {
      modelId: 'minimax-m4',
      apiModelId: 'minimax-m4',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1000000, maxOutputTokens: 32768 },
      pricing: usd(0.29, 1.12, 0.023)
    },
    {
      modelId: 'minimax-m3-1-flash',
      apiModelId: 'minimax-m3.1-flash',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      parameterSupport: samplingParameterSupport,
      limits: { contextWindow: 1000000, maxOutputTokens: 32768 },
      pricing: usd(0.15, 0.59, 0.015)
    },
    {
      modelId: 'muse-ember-1-1',
      apiModelId: 'muse-ember-1.1',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image', 'audio'],
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(0.07, 0.35, 0.0021)
    },
    {
      modelId: 'ergo-1-0',
      apiModelId: 'ergo-1.0',
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(0.6, 1.8, 0.018)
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
      pricing: usd(0.07, 0.19, 0.0084)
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
      pricing: usd(0.21, 0.81, 0.029)
    },
    {
      modelId: 'gpt-oss-120b',
      apiModelId: 'gpt-oss-120b',
      limits: { contextWindow: 131072, maxOutputTokens: 16384 },
      pricing: usd(0.1, 0.4, 0.055),
      reasoningContracts: ignoresEffort
    },
    {
      modelId: 'gpt-oss-20b',
      apiModelId: 'gpt-oss-20b',
      limits: { contextWindow: 131072, maxOutputTokens: 16000 },
      pricing: usd(0.03, 0.15, 0.018),
      reasoningContracts: ignoresEffort
    },
    {
      modelId: 'qwen3-5-9b',
      apiModelId: 'qwen3.5-9b',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144 },
      pricing: usd(0.1, 0.15, 0.09)
    },
    {
      modelId: 'qwen3-235b-a22b',
      apiModelId: 'qwen3-235b-a22b-2507',
      limits: { contextWindow: 131072, maxOutputTokens: 16384 },
      pricing: usd(0.08, 0.48, 0.029)
    },
    {
      modelId: 'qwen4-35b-a3b',
      apiModelId: 'qwen4-35b-a3b',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: usd(0.04, 0.3, 0.002)
    },
    {
      modelId: 'qwen3-8-27b',
      apiModelId: 'qwen3.8-27b',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: usd(0.12, 1.12, 0.029)
    },
    {
      modelId: 'qwen3-8-flash',
      apiModelId: 'qwen3.8-flash',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1000000, maxOutputTokens: 32768 },
      pricing: usd(0.1, 0.34, 0.011)
    },
    {
      modelId: 'gemma-4-31b',
      apiModelId: 'gemma-4-31b',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144 },
      pricing: usd(0.1, 0.3, 0.058),
      reasoningContracts: ignoresEffort
    },
    {
      modelId: 'gemma-4-26b-a4b',
      apiModelId: 'gemma-4-26b-a4b',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144 },
      pricing: usd(0.08, 0.3, 0.043),
      reasoningContracts: ignoresEffort
    },
    {
      modelId: 'deepseek-v4-1-flash-1214-uncensored',
      apiModelId: 'deepseek-v4.1-flash-1214-uncensored',
      name: 'DeepSeek V4.1 Flash 1214 Uncensored',
      family: 'deepseek-flash',
      ownedBy: 'deepseek',
      capabilities: { force: ['function-call', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 1000000 },
      pricing: usd(0.12, 0.51, 0.009)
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
      pricing: usd(0.12, 0.4, 0.024)
    },
    {
      modelId: 'glm-5-3-uncensored',
      apiModelId: 'glm-5.3-uncensored',
      name: 'GLM-5.3 Uncensored',
      family: 'glm',
      ownedBy: 'zhipu',
      capabilities: { force: ['function-call'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 500000 },
      pricing: usd(0.82, 2.1, 0.45)
    },
    {
      modelId: 'glm-5-4-uncensored',
      apiModelId: 'glm-5.4-uncensored',
      name: 'GLM-5.4 Uncensored',
      family: 'glm',
      ownedBy: 'zhipu',
      capabilities: { force: ['function-call', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 1000000 },
      pricing: usd(1.08, 3.58, 0.342)
    },
    {
      modelId: 'abliterated-large-flash-v2',
      apiModelId: 'abliterated-large-flash-v2',
      name: 'Abliterated Large Flash v2',
      family: 'abliterated',
      ownedBy: 'abliteration-ai',
      capabilities: { force: ['function-call', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 1000000 },
      pricing: usd(0.75, 1.5, 0.075)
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
      pricing: usd(1.85, 3.1, 0.185)
    },
    {
      modelId: 'abliterated-large-flash',
      apiModelId: 'abliterated-large-flash',
      name: 'Abliterated Large Flash',
      family: 'abliterated',
      ownedBy: 'abliteration-ai',
      capabilities: { force: ['function-call', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 1000000 },
      pricing: usd(0.75, 1.5, 0.075)
    },
    {
      modelId: 'deepseek-v4-1-flash-1017-uncensored',
      apiModelId: 'deepseek-v4.1-flash-1017-uncensored',
      name: 'DeepSeek V4.1 Flash 1017 Uncensored',
      family: 'deepseek-flash',
      ownedBy: 'deepseek',
      capabilities: { force: ['function-call', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 1000000 },
      pricing: usd(0.2, 0.82, 0.005)
    },
    {
      modelId: 'qwen4-35b-a3b-uncensored',
      apiModelId: 'qwen4-35b-a3b-uncensored',
      name: 'Qwen4 35B A3B Uncensored',
      family: 'qwen',
      ownedBy: 'alibaba',
      capabilities: { force: ['function-call', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 1048576 },
      pricing: usd(0.06, 0.22, 0.0075)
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
      pricing: usd(0.12, 0.55, 0.018)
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
      pricing: usd(0.05, 0.25, 0.025)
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
      pricing: usd(1.49, 7.44, 0.149)
    },
    {
      modelId: 'arlen-1',
      apiModelId: 'arlen-1',
      name: 'Arlen-1',
      family: 'arlen',
      ownedBy: 'abliteration-ai',
      capabilities: { force: ['function-call', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 1000000 },
      pricing: usd(2.75, 9.15, 0.275)
    }
  ]
})
