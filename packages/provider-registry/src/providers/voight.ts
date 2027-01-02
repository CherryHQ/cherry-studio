import type { ModelCapability } from '../schemas/enums'
import type { ReasoningWireProfile } from '../schemas/reasoningWire'
import type { ProviderModelOffer } from './types'
import { openaiCompatible } from './types'
import { modeWire } from './wires'

// Input modalities as in Voight's public catalog (GET https://gateway.voight.xyz/v1/models): text everywhere, and
// images on the models marked `vision` below.
const textOnly = {
  capabilities: { remove: ['image-recognition', 'audio-recognition', 'video-recognition', 'file-input'] },
  inputModalities: ['text']
} satisfies Partial<ProviderModelOffer>

const vision = {
  capabilities: { remove: ['audio-recognition', 'video-recognition', 'file-input'] },
  inputModalities: ['text', 'image']
} satisfies Partial<ProviderModelOffer>

// Voight bills every prompt token at the input price, with no cache discount, so cache reads and writes carry
// the input price too. Without them a model would inherit its creator's cache rates.
const usd = (perMillionTokens: number) => ({ currency: 'USD', perMillionTokens }) as const
const price = (input: number, output: number) => ({
  input: usd(input),
  output: usd(output),
  cacheRead: usd(input),
  cacheWrite: usd(input)
})

// These models think on every request and the catalog offers no reasoning parameter for them.
const fixedReasoning: ProviderModelOffer['reasoningContracts'] = {
  'openai-chat-completions': { support: { controls: [] }, wire: { disabled: true } }
}

// Voight forwards GLM requests to Z.ai with the request fields unchanged, so the GLM models take Z.ai's own
// controls (as in zhipu.ts): GLM-4.7 only switches thinking on and off through `thinking.type`, and GLM-5.3 Flash
// and GLM-5.4 enable thinking and pass the effort as `reasoning_effort`.
const glm47Reasoning: ProviderModelOffer['reasoningContracts'] = {
  'openai-chat-completions': {
    support: { controls: [{ kind: 'toggle' }] },
    wire: modeWire('thinking.type', { off: 'disabled', auto: 'enabled' })
  }
}

const glm5Wire: ReasoningWireProfile = {
  effort: {
    operations: [
      { target: 'thinking.type', value: { source: 'literal', value: 'enabled' } },
      { target: 'reasoningEffort', value: { source: 'effort' } }
    ]
  }
}

const glm5Reasoning: ProviderModelOffer['reasoningContracts'] = {
  'openai-chat-completions': { support: { defaultEffort: 'max' }, wire: glm5Wire }
}

const model = (
  apiModelId: string,
  modelId: string,
  contextWindow: number,
  maxOutputTokens: number,
  pricing: ReturnType<typeof price>,
  extra: Partial<ProviderModelOffer> = {}
): ProviderModelOffer => ({
  modelId,
  apiModelId,
  ...textOnly,
  limits: { contextWindow, maxOutputTokens },
  pricing,
  ...extra
})

const standaloneCapabilities: ModelCapability[] = ['function-call', 'reasoning']

export default openaiCompatible({
  id: 'voight',
  name: 'Voight',
  availableInEditions: ['global'],
  baseUrl: 'https://gateway.voight.xyz/v1',
  website: {
    apiKey: 'https://dashboard.voight.xyz/keys',
    docs: 'https://docs.voight.xyz/gateway/introduction',
    models: 'https://voight.xyz/models',
    official: 'https://voight.xyz'
  },
  overrides: [
    // Free for verified accounts during the launch.
    model('qwen/qwen3.8-27b', 'qwen3-8-27b', 131072, 16384, price(0, 0), {
      ...vision,
      reasoningContracts: fixedReasoning
    }),
    model('qwen/qwen4-35b-a3b', 'qwen4-35b-a3b', 131072, 8192, price(0.056, 0.21), {
      ...vision,
      reasoningContracts: fixedReasoning
    }),
    // Z.ai documents a 1M-token window for GLM-5.4 and GLM-5.3 Flash.
    model('z-ai/glm-5.4', 'glm-5-4', 1000000, 32768, price(1.4, 4.4), {
      ...vision,
      reasoningContracts: glm5Reasoning
    }),
    model('z-ai/glm-5.3-flash', 'glm-5-3-flash', 1000000, 32768, price(0.12, 0.4), {
      ...vision,
      reasoningContracts: glm5Reasoning
    }),
    model('z-ai/glm-4.7', 'glm-4-7', 200000, 32768, price(0.6, 2.2), { reasoningContracts: glm47Reasoning }),
    model('google/gemini-4-carbon', 'gemini-4-carbon', 1048576, 32768, price(2.8, 14), vision),
    model('google/gemini-4-neon', 'gemini-4-neon', 1048576, 32768, price(2.1, 10.5), vision),
    model('google/gemini-helium', 'gemini-helium', 1048576, 32768, price(1.05, 5.25), vision),
    model('google/gemini-4-hydrogen', 'gemini-4-hydrogen', 1048576, 32768, price(1.2, 6), vision),
    model('google/gemini-3.8-flash', 'gemini-3-8-flash', 1048576, 32768, price(0.75, 3.75), vision),
    model('google/gemini-3.6-flash', 'gemini-3-6-flash', 1048576, 32768, price(0.75, 3.75), vision),
    model('google/gemini-3.1-pro-preview', 'gemini-3-1-pro-preview', 200000, 32768, price(2, 12), vision),
    model('google/gemini-3-flash-preview', 'gemini-3-flash-preview', 1048576, 32768, price(0.5, 3), vision),
    model('google/gemini-3.5-flash-lite', 'gemini-3-5-flash-lite', 1048576, 32768, price(0.3, 2.5), vision),
    model('google/gemini-3.1-flash-lite', 'gemini-3-1-flash-lite', 1048576, 32768, price(0.25, 1.5), vision),
    model('openai/gpt-oss-20b', 'gpt-oss-20b', 32768, 8192, price(0.025, 0.1)),
    model('meta/muse-glimmer-30b', 'muse-glimmer-30b', 32768, 8192, price(0.15, 0.6), {
      ...vision,
      reasoningContracts: fixedReasoning
    }),
    // Not in models.json: DeepReinforce's Ornith 1.0 9B, served from open weights.
    model('ornith/ornith-9b', 'ornith-9b', 32768, 8192, price(0.02, 0.075), {
      name: 'Ornith 9B',
      family: 'ornith',
      ownedBy: 'deepreinforce',
      capabilities: { force: standaloneCapabilities },
      outputModalities: ['text'],
      reasoningContracts: fixedReasoning
    }),
    // Not in models.json yet: Mistral 5 Nano (released 2026-12-17) and Muse Glimmer 1.5 (2026-12-18).
    model('mistralai/mistral-5-nano', 'mistral-5-nano', 200000, 16384, price(0.08, 0.24), {
      name: 'Mistral 5 Nano',
      family: 'mistral-nano',
      ownedBy: 'mistral',
      capabilities: { force: standaloneCapabilities },
      outputModalities: ['text'],
      reasoningContracts: fixedReasoning
    }),
    model('meta/muse-glimmer-1.5-30b', 'muse-glimmer-1-5-30b', 131072, 16384, price(0.3, 1.2), {
      name: 'Muse Glimmer 1.5 30B',
      family: 'muse-glimmer',
      ownedBy: 'meta',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      reasoningContracts: fixedReasoning
    })
  ]
})
