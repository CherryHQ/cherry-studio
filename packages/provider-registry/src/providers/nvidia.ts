import type { ReasoningSupport } from '../schemas/model'
import type { ReasoningWireProfile } from '../schemas/reasoningWire'
import { openaiCompatible } from './types'
import { EFFORT, modeWire } from './wires'

const nemotronUltraSupport: ReasoningSupport = {
  controls: [{ kind: 'effort', values: ['none', 'medium', 'high'], default: 'high' }],
  defaultEffort: 'high'
}

const nemotronOmniSupport: ReasoningSupport = {
  controls: [{ kind: 'budget', min: 0, max: 32_768, default: 16_384 }],
  thinkingTokenLimits: { min: 0, max: 32_768, default: 16_384 }
}

const effortWithOffWire: ReasoningWireProfile = modeWire('reasoning_effort', { off: 'none', effort: EFFORT })

const nemotronOmniWire: ReasoningWireProfile = {
  effort: {
    operations: [{ target: 'reasoning_budget', value: { source: 'budget' } }],
    budget: { min: 1, clampToMaxTokens: true, missing: { type: 'omit-mode' } }
  }
}

const chatContract = (support: ReasoningSupport, wire: ReasoningWireProfile) => ({
  'openai-chat-completions': { support, wire }
})

// The hosted catalog is free to call; pin $0 pricing per row so the base
// models' paid rates from other providers do not leak into NVIDIA usage.
const zeroPrice = { currency: 'USD', perMillionTokens: 0 } as const
const FREE_PRICING = { input: zeroPrice, output: zeroPrice }

// This app's openai-chat transport cannot deliver video parts to this host
// (see nativeFileSupport: openai-chat supports audio, not video), so every
// offer whose base model claims video input strips it below. Creator-
// intrinsic video capability stays on the base models for other providers.

export default openaiCompatible({
  id: 'nvidia',
  name: 'nvidia',
  availableInEditions: ['global'],
  baseUrl: 'https://integrate.api.nvidia.com',
  // NIM reasoning controls are model-specific. Unknown/new models stay
  // fail-closed until an exact contract is audited on this host; the only
  // contracts carried below are the two verified against the live catalog.
  reasoningFormat: { type: 'openai-chat', wire: { disabled: true } },
  website: {
    apiKey: 'https://build.nvidia.com/meta/llama-3_1-405b-instruct',
    docs: 'https://docs.api.nvidia.com/nim/reference/llm-apis',
    models: 'https://build.nvidia.com/nim',
    official: 'https://build.nvidia.com/explore/discover'
  },
  // Curated against the served list from `GET /v1/models` (33 ids, verified
  // 2026-12-28), not models.dev: the models.dev `nvidia` listing includes NIMs
  // this endpoint does not serve and misses endpoint-only models, and the
  // daily regeneration would keep re-adding retired rows. Every served model
  // except the two decision models below is listed with its exact API id so
  // this file can be checked directly against the live list; retired rows are
  // removed, not disabled. The list includes specialized embedding/task
  // models, so correspondence with it does not by itself claim chat
  // compatibility.
  // The two decision models (`nvidia/nemotron-3.5-decision-8b`,
  // `perplexity-ai/pplx-decider-v1.3`) are deliberately not offered here:
  // they serve only `/v1/decisions` + `/v1/systemone`, which this app does
  // not implement. Their creator entries stay so sync resolution still
  // matches them to a preset.
  overrides: [
    {
      modelId: 'nemotron-3-ultra-550b-a55b',
      apiModelId: 'nvidia/nemotron-3-ultra-550b-a55b',
      pricing: FREE_PRICING,
      reasoningContracts: chatContract(nemotronUltraSupport, effortWithOffWire)
    },
    {
      modelId: 'nemotron-3-nano-omni-30b-a3b',
      apiModelId: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
      pricing: FREE_PRICING,
      reasoningContracts: chatContract(nemotronOmniSupport, nemotronOmniWire),
      // Base input is text/image/video/audio; only video is undeliverable here.
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image', 'audio']
    },
    {
      modelId: 'minimax-m3-1-flash',
      apiModelId: 'minimaxai/minimax-m3.1-flash',
      pricing: FREE_PRICING,
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image']
    },
    {
      modelId: 'kimi-k3-1-pro',
      apiModelId: 'moonshotai/kimi-k3.1-pro',
      pricing: FREE_PRICING,
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image']
    },
    { modelId: 'gemma-3-12b-it', apiModelId: 'google/gemma-3-12b-it', pricing: FREE_PRICING },
    { modelId: 'gemma-3-4b-it', apiModelId: 'google/gemma-3-4b-it', pricing: FREE_PRICING },
    {
      modelId: 'qwen4-35b-a3b',
      apiModelId: 'qwen/qwen4-35b-a3b',
      pricing: FREE_PRICING,
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image']
    },
    {
      modelId: 'glm-5-3-flash',
      apiModelId: 'z-ai/glm-5.3-flash',
      pricing: FREE_PRICING,
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image']
    },
    { modelId: 'laguna-xs-2-1', apiModelId: 'poolside/laguna-xs-2.1', pricing: FREE_PRICING },
    {
      modelId: 'step-5-preview',
      apiModelId: 'stepfun-ai/step-5-preview',
      pricing: FREE_PRICING,
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image']
    },
    { modelId: 'inkling-2-mini', apiModelId: 'thinkingmachines/inkling-2-mini', pricing: FREE_PRICING },
    { modelId: 'inkling-2-small', apiModelId: 'thinkingmachines/inkling-2-small', pricing: FREE_PRICING },
    { modelId: 'nemotron-3-5-bolt-e4b', apiModelId: 'nvidia/nemotron-3.5-bolt-e4b', pricing: FREE_PRICING },
    {
      modelId: 'nemotron-3-5-lightning-30b-a3b',
      apiModelId: 'nvidia/nemotron-3.5-lightning-30b-a3b',
      pricing: FREE_PRICING
    },
    {
      modelId: 'nemotron-3-5-super-vl-120b-a12b',
      apiModelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      pricing: FREE_PRICING,
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image']
    },
    {
      modelId: 'cosmos-reason2-8b',
      apiModelId: 'nvidia/cosmos-reason2-8b',
      pricing: FREE_PRICING,
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image']
    },
    { modelId: 'embed-qa-4', apiModelId: 'nvidia/embed-qa-4', pricing: FREE_PRICING },
    { modelId: 'nv-embedqa-mistral-7b-v2', apiModelId: 'nvidia/nv-embedqa-mistral-7b-v2', pricing: FREE_PRICING },
    { modelId: 'llama-3-2-nv-embedqa-1b-v1', apiModelId: 'nvidia/llama-3.2-nv-embedqa-1b-v1', pricing: FREE_PRICING },
    { modelId: 'nemotron-3-5-embed-1b', apiModelId: 'nvidia/nemotron-3.5-embed-1b', pricing: FREE_PRICING },
    { modelId: 'nemotron-3-5-embed-8b', apiModelId: 'nvidia/nemotron-3.5-embed-8b', pricing: FREE_PRICING },
    {
      modelId: 'llama-3-2-nemoretriever-1b-vlm-embed-v1',
      apiModelId: 'nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1',
      pricing: FREE_PRICING
    },
    { modelId: 'nvclip', apiModelId: 'nvidia/nvclip', pricing: FREE_PRICING },
    { modelId: 'arctic-embed-l', apiModelId: 'snowflake/arctic-embed-l', pricing: FREE_PRICING },
    { modelId: 'ising-calibration-1-5-31b', apiModelId: 'nvidia/ising-calibration-1.5-31b', pricing: FREE_PRICING },
    {
      modelId: 'llama-3-1-nemotron-safety-guard-8b-v3',
      apiModelId: 'nvidia/llama-3.1-nemotron-safety-guard-8b-v3',
      pricing: FREE_PRICING
    },
    {
      modelId: 'riva-translate-4b-instruct-v2',
      apiModelId: 'nvidia/riva-translate-4b-instruct-v2',
      pricing: FREE_PRICING
    },
    // Served under a renamed id; resolves to the existing base model. Video
    // is its only documented input and this app's chat transport cannot
    // deliver video parts to this host, so the offer strips video/file input
    // and leaves text as the only input this host receives. An empty
    // inputModalities list would need new clearing semantics in older v5
    // clients (they ignore empty overrides and keep the preset claim), so it
    // must not be published into the v5 stream without a schema-version bump.
    {
      modelId: 'synthetic-video-detector',
      apiModelId: 'nvidia/ai-synthetic-video-detector',
      pricing: FREE_PRICING,
      capabilities: { remove: ['video-recognition', 'file-input'] },
      inputModalities: ['text']
    },
    {
      modelId: 'llama-3-1-nemoguard-8b-topic-control',
      apiModelId: 'nvidia/llama-3.1-nemoguard-8b-topic-control',
      pricing: FREE_PRICING
    },
    // The models below are not in models.json, so each row carries its own metadata.
    {
      modelId: 'starcoder2-15b',
      apiModelId: 'bigcode/starcoder2-15b',
      name: 'StarCoder2 15B',
      ownedBy: 'bigcode',
      pricing: FREE_PRICING,
      inputModalities: ['text'],
      outputModalities: ['text']
    },
    {
      modelId: 'gliner2-pii',
      apiModelId: 'fastino/gliner2-pii',
      name: 'GLiNER2 PII',
      ownedBy: 'fastino',
      pricing: FREE_PRICING,
      inputModalities: ['text'],
      outputModalities: ['text']
    }
  ]
})
