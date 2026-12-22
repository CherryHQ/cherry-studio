import type { ReasoningEffort } from '../schemas/enums'
import type { ProviderModelOffer } from './types'
import { defineProvider } from './types'

const usd = (perMillionTokens: number | null) => ({ currency: 'USD' as const, perMillionTokens })

// UncensoredLabs bills uncached input at `input` and cached hits at `cached` with no separate
// cache-write surcharge; explicit `cacheWrite: null` prevents inheriting creator cacheWrite rates
// (such as Moonshot's Kimi K3.1 Pro cache-write price) during registry merge.
const tokenPricing = (input: number, output: number, cacheRead: number) => ({
  input: usd(input),
  output: usd(output),
  cacheRead: usd(cacheRead),
  cacheWrite: usd(null)
})

const effortContracts = (values: ReasoningEffort[]) => {
  const support = { controls: [{ kind: 'effort' as const, values }] }
  return {
    'openai-chat-completions': { support },
    'openai-responses': { support },
    'anthropic-messages': { support }
  }
}

const VISION_CHAT_CAPABILITIES = {
  force: ['function-call', 'image-recognition', 'reasoning'] as const
}

const TEXT_CHAT_CAPABILITIES = {
  force: ['function-call', 'reasoning'] as const
}

const VISION_MODALITIES = {
  inputModalities: ['text', 'image'] as const,
  outputModalities: ['text'] as const
}

const TEXT_MODALITIES = {
  inputModalities: ['text'] as const,
  outputModalities: ['text'] as const
}

// Curated snapshot of the verified https://uncensoredlabs.dev/v1/models catalog.
// `uncensoredLabsFetcher` also parses live pricing, capabilities, and reasoning_efforts
// directly from `/v1/models` so future host updates and custom relays stay authoritative.
const uncensoredLabsOffers: ProviderModelOffer[] = [
  {
    modelId: 'deepseek-v4-1-flash',
    apiModelId: 'deepseek-v4.1-flash-1214',
    capabilities: { force: [...VISION_CHAT_CAPABILITIES.force] },
    inputModalities: [...VISION_MODALITIES.inputModalities],
    outputModalities: [...VISION_MODALITIES.outputModalities],
    limits: { contextWindow: 1048576, maxOutputTokens: 131072 },
    pricing: tokenPricing(0.04, 0.12, 0.003),
    reasoningContracts: effortContracts(['none', 'low', 'high', 'max'])
  },
  {
    modelId: 'deepseek-v4-1-flash-1214-abliterated',
    apiModelId: 'deepseek-v4.1-flash-1214-abliterated',
    name: 'DeepSeek V4.1 Flash 1214 Abliterated',
    description: 'Abliterated model weights.',
    family: 'deepseek-flash',
    ownedBy: 'deepseek',
    capabilities: { force: [...VISION_CHAT_CAPABILITIES.force] },
    inputModalities: [...VISION_MODALITIES.inputModalities],
    outputModalities: [...VISION_MODALITIES.outputModalities],
    limits: { contextWindow: 1048576, maxOutputTokens: 131072 },
    pricing: tokenPricing(0.12, 0.45, 0.019),
    reasoningContracts: effortContracts(['none', 'low', 'high', 'max'])
  },
  {
    modelId: 'minimax-m3-1-flash',
    apiModelId: 'minimax-m3.1-flash',
    capabilities: { force: [...VISION_CHAT_CAPABILITIES.force] },
    inputModalities: [...VISION_MODALITIES.inputModalities],
    outputModalities: [...VISION_MODALITIES.outputModalities],
    limits: { contextWindow: 1048576, maxOutputTokens: 512000 },
    pricing: tokenPricing(0.02, 0.08, 0.002),
    reasoningContracts: effortContracts(['low', 'high', 'max'])
  },
  {
    modelId: 'mistral-5-nano-abliterated',
    apiModelId: 'mistral-5-nano-abliterated',
    name: 'Mistral 5 Nano Abliterated',
    description: 'Abliterated model weights.',
    family: 'mistral',
    ownedBy: 'mistral',
    capabilities: { force: [...VISION_CHAT_CAPABILITIES.force] },
    inputModalities: [...VISION_MODALITIES.inputModalities],
    outputModalities: [...VISION_MODALITIES.outputModalities],
    limits: { contextWindow: 1048576, maxOutputTokens: 131072 },
    pricing: tokenPricing(0.06, 0.24, 0.006),
    reasoningContracts: effortContracts(['low', 'high', 'max'])
  },
  {
    modelId: 'kimi-k3-1-pro',
    apiModelId: 'kimi-k3.1-pro',
    capabilities: { force: [...VISION_CHAT_CAPABILITIES.force] },
    inputModalities: [...VISION_MODALITIES.inputModalities],
    outputModalities: [...VISION_MODALITIES.outputModalities],
    limits: { contextWindow: 1048576, maxOutputTokens: 131072 },
    pricing: tokenPricing(0.25, 2.5, 0.15),
    reasoningContracts: effortContracts(['low', 'high', 'max'])
  },
  {
    modelId: 'kimi-k3-1-pro-abliterated',
    apiModelId: 'kimi-k3.1-pro-abliterated',
    name: 'Kimi K3.1 Pro Abliterated',
    description: 'Abliterated model weights.',
    family: 'kimi-k3.1',
    ownedBy: 'moonshot',
    capabilities: { force: [...VISION_CHAT_CAPABILITIES.force] },
    inputModalities: [...VISION_MODALITIES.inputModalities],
    outputModalities: [...VISION_MODALITIES.outputModalities],
    limits: { contextWindow: 1048576, maxOutputTokens: 131072 },
    pricing: tokenPricing(1.5, 3, 0.15),
    reasoningContracts: effortContracts(['low', 'high', 'max'])
  },
  {
    modelId: 'qwen4-35b-a3b-abliterated',
    apiModelId: 'qwen4-35b-a3b-abliterated',
    name: 'Qwen4 35B A3B Abliterated',
    description: 'Abliterated model weights.',
    family: 'qwen',
    ownedBy: 'alibaba',
    capabilities: { force: [...VISION_CHAT_CAPABILITIES.force] },
    inputModalities: [...VISION_MODALITIES.inputModalities],
    outputModalities: [...VISION_MODALITIES.outputModalities],
    limits: { contextWindow: 1048576, maxOutputTokens: 131072 },
    pricing: tokenPricing(0.03, 0.12, 0.003),
    reasoningContracts: effortContracts(['none', 'low', 'high', 'max'])
  },
  {
    modelId: 'glm-5-3-abliterated',
    apiModelId: 'glm-5.3-abliterated',
    name: 'GLM-5.3 Abliterated',
    description: 'Abliterated model weights.',
    family: 'glm',
    ownedBy: 'zhipu',
    capabilities: { force: [...TEXT_CHAT_CAPABILITIES.force] },
    inputModalities: [...TEXT_MODALITIES.inputModalities],
    outputModalities: [...TEXT_MODALITIES.outputModalities],
    limits: { contextWindow: 1048576, maxOutputTokens: 131072 },
    pricing: tokenPricing(1, 2, 0.15),
    reasoningContracts: effortContracts(['low', 'high', 'max'])
  },
  {
    modelId: 'glm-5-3-flash-abliterated',
    apiModelId: 'glm-5.3-flash-abliterated',
    name: 'GLM-5.3 Flash Abliterated',
    description: 'Abliterated model weights.',
    family: 'glm',
    ownedBy: 'zhipu',
    capabilities: { force: [...VISION_CHAT_CAPABILITIES.force] },
    inputModalities: [...VISION_MODALITIES.inputModalities],
    outputModalities: [...VISION_MODALITIES.outputModalities],
    limits: { contextWindow: 1048576, maxOutputTokens: 131072 },
    pricing: tokenPricing(0.12, 0.5, 0.025),
    reasoningContracts: effortContracts(['low', 'high', 'max'])
  }
]

export default defineProvider({
  id: 'uncensoredlabs',
  name: 'UncensoredLabs',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://uncensoredlabs.dev/v1'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://uncensoredlabs.dev/v1',
      modelsApiUrls: { default: 'https://uncensoredlabs.dev/v1/models' }
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://uncensoredlabs.dev/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://uncensoredlabs.dev/dashboard/keys',
      docs: 'https://uncensoredlabs.dev/docs',
      models: 'https://uncensoredlabs.dev/models',
      official: 'https://uncensoredlabs.dev'
    }
  },
  overrides: uncensoredLabsOffers
})
