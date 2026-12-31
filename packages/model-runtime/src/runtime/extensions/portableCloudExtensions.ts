import type { ByteDanceProviderSettings } from '@ai-sdk/bytedance'
import type { CerebrasProviderSettings } from '@ai-sdk/cerebras'
import type { GroqProviderSettings } from '@ai-sdk/groq'
import type { HuggingFaceProviderSettings } from '@ai-sdk/huggingface'
import type { MistralProviderSettings } from '@ai-sdk/mistral'
import type { PerplexityProviderSettings } from '@ai-sdk/perplexity'
import type { ProviderV3 } from '@ai-sdk/provider'
import type { TogetherAIProviderSettings } from '@ai-sdk/togetherai'
import type { VoyageProviderSettings } from 'voyage-ai-provider'

import { ProviderExtension, type ProviderExtensionConfig } from './ProviderExtension'

export const PerplexityExtension = ProviderExtension.create({
  name: 'perplexity',
  supportsImageGeneration: false,
  create: async (settings) => (await import('@ai-sdk/perplexity')).createPerplexity(settings)
} as const satisfies ProviderExtensionConfig<PerplexityProviderSettings, ProviderV3, 'perplexity'>)

/**
 * @quirk mistral-streaming-tool-call-id: Rely on patches/@ai-sdk__mistral@3.0.86.patch to tolerate missing tool_calls[].id and empty function.name skeleton deltas
 * @why Upstream @ai-sdk/mistral chat chunk schema requires tool_calls[].id and non-empty function.name on the first delta, failing streams with TypeValidationError
 * @revisit Drop patch when upstream @ai-sdk/mistral tolerates missing first-delta tool call IDs and passes mistralToolCallIdOptionalPatch.test.ts
 */
export const MistralExtension = ProviderExtension.create({
  name: 'mistral',
  supportsImageGeneration: false,
  create: async (settings) => (await import('@ai-sdk/mistral')).createMistral(settings)
} as const satisfies ProviderExtensionConfig<MistralProviderSettings, ProviderV3, 'mistral'>)

export interface OpenResponsesProviderSettings {
  url: string
  name: string
  apiKey?: string
  headers?: Record<string, string>
  fetch?: typeof globalThis.fetch
}

export const OpenResponsesExtension = ProviderExtension.create({
  name: 'open-responses',
  supportsImageGeneration: false,
  create: async (options?: OpenResponsesProviderSettings): Promise<ProviderV3> =>
    (await import('@ai-sdk/open-responses')).createOpenResponses(options!)
} as const satisfies ProviderExtensionConfig<OpenResponsesProviderSettings, ProviderV3, 'open-responses'>)

export const HuggingFaceExtension = ProviderExtension.create({
  name: 'huggingface',
  aliases: ['hf', 'hugging-face'] as const,
  supportsImageGeneration: true,
  create: async (settings) => (await import('@ai-sdk/huggingface')).createHuggingFace(settings)
} as const satisfies ProviderExtensionConfig<HuggingFaceProviderSettings, ProviderV3, 'huggingface'>)

export const CerebrasExtension = ProviderExtension.create({
  name: 'cerebras',
  supportsImageGeneration: false,
  create: async (settings) => (await import('@ai-sdk/cerebras')).createCerebras(settings)
} as const satisfies ProviderExtensionConfig<CerebrasProviderSettings, ProviderV3, 'cerebras'>)

export const GroqExtension = ProviderExtension.create({
  name: 'groq',
  supportsImageGeneration: false,
  create: async (settings) => (await import('@ai-sdk/groq')).createGroq(settings)
} as const satisfies ProviderExtensionConfig<GroqProviderSettings, ProviderV3, 'groq'>)

export const TogetherAIExtension = ProviderExtension.create({
  name: 'togetherai',
  aliases: ['together'] as const,
  supportsImageGeneration: true,
  create: async (settings) => (await import('@ai-sdk/togetherai')).createTogetherAI(settings)
} as const satisfies ProviderExtensionConfig<TogetherAIProviderSettings, ProviderV3, 'togetherai'>)

export const DoubaoExtension = ProviderExtension.create({
  name: 'doubao',
  supportsImageGeneration: true,
  create: async (settings) => (await import('@ai-sdk/bytedance')).createByteDance(settings)
} as const satisfies ProviderExtensionConfig<ByteDanceProviderSettings, ProviderV3, 'doubao'>)

export const VoyageExtension = ProviderExtension.create({
  name: 'voyage',
  aliases: ['voyageai'] as const,
  supportsImageGeneration: false,
  create: async (settings) => (await import('voyage-ai-provider')).createVoyage(settings)
} as const satisfies ProviderExtensionConfig<VoyageProviderSettings, ProviderV3, 'voyage'>)

export const portableCloudExtensions = [
  PerplexityExtension,
  MistralExtension,
  OpenResponsesExtension,
  HuggingFaceExtension,
  CerebrasExtension,
  GroqExtension,
  TogetherAIExtension,
  DoubaoExtension,
  VoyageExtension
] as const
