import { openaiCompatible } from './types'

// https://ablitera.ai/en#models and https://ablitera.ai/en/docs (accessed 2026-12-29)
// Ablitera bills in CZK, which the pricing currency enum does not support, so prices are omitted.
const abliteraModels = [
  {
    apiModelId: 'deepseek-v4.1-flash-abliterated-fast',
    modelId: 'deepseek-v4.1-flash-abliterated-fast',
    name: 'DeepSeek V4.1 Flash 1214 (Fast)',
    family: 'deepseek',
    ownedBy: 'deepseek'
  },
  {
    apiModelId: 'deepseek-v4.1-flash-abliterated',
    modelId: 'deepseek-v4.1-flash-abliterated',
    name: 'DeepSeek V4.1 Flash 1214',
    family: 'deepseek',
    ownedBy: 'deepseek'
  },
  {
    apiModelId: 'glm-5.4-abliterated',
    modelId: 'glm-5.4-abliterated',
    name: 'GLM 5.4',
    family: 'glm',
    ownedBy: 'zhipu'
  },
  {
    apiModelId: 'kimi-k3.1-pro-abliterated',
    modelId: 'kimi-k3.1-pro-abliterated',
    name: 'Kimi K3.1 Pro',
    family: 'kimi',
    ownedBy: 'moonshot'
  },
  {
    apiModelId: 'qwen4-35b-abliterated',
    modelId: 'qwen4-35b-abliterated',
    name: 'Qwen4 35B',
    family: 'qwen',
    ownedBy: 'alibaba'
  }
].map((model) => ({
  ...model,
  capabilities: { force: ['function-call' as const, 'image-recognition' as const] },
  inputModalities: ['text' as const, 'image' as const],
  outputModalities: ['text' as const],
  limits: { contextWindow: 1_048_576, maxOutputTokens: 131_072 }
}))

export default openaiCompatible({
  id: 'ablitera',
  name: 'Ablitera',
  availableInEditions: ['global'],
  baseUrl: 'https://api.ablitera.ai/v1',
  anthropic: 'https://api.ablitera.ai',
  website: {
    apiKey: 'https://ablitera.ai/en/console',
    docs: 'https://ablitera.ai/en/docs',
    models: 'https://ablitera.ai/en#models',
    official: 'https://ablitera.ai'
  },
  overrides: abliteraModels
})
