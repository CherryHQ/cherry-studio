/** App-specific Provider Extensions registered alongside `coreExtensions`. */

import type { AmazonBedrockProvider, AmazonBedrockProviderSettings } from '@ai-sdk/amazon-bedrock'
import type { ByteDanceProviderSettings } from '@ai-sdk/bytedance'
import type { CerebrasProviderSettings } from '@ai-sdk/cerebras'
import type { GoogleVertexAnthropicProvider } from '@ai-sdk/google-vertex/anthropic/edge'
import type { GoogleVertexProvider, GoogleVertexProviderSettings } from '@ai-sdk/google-vertex/edge'
import type { GoogleVertexMaasProvider, GoogleVertexMaasProviderSettings } from '@ai-sdk/google-vertex/maas/edge'
import type { GroqProviderSettings } from '@ai-sdk/groq'
import type { HuggingFaceProviderSettings } from '@ai-sdk/huggingface'
import type { MistralProviderSettings } from '@ai-sdk/mistral'
import type { PerplexityProviderSettings } from '@ai-sdk/perplexity'
import type { ProviderV3 } from '@ai-sdk/provider'
import type { TogetherAIProviderSettings } from '@ai-sdk/togetherai'
import type { GitHubCopilotProviderSettings } from '@opeoginni/github-copilot-openai-compatible'
import type { VoyageProviderSettings } from 'voyage-ai-provider'

import { ProviderExtension, type ProviderExtensionConfig } from '@cherrystudio/ai-core/provider'
import {
  DashScopeExtension,
  DmxapiExtension,
  GatewayExtension,
  MinimaxExtension,
  ModelscopeExtension,
  MoonshotExtension,
  NewApiExtension,
  OllamaExtension,
  OvmsExtension,
  PpioExtension,
  QwencloudExtension,
  SiliconExtension,
  TokenhubExtension,
  ZhipuExtension
} from '@cherrystudio/model-runtime/runtime'
import { LOCAL_EMBEDDING_PROVIDER_ID } from '@shared/data/presets/localEmbedding'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import type { AihubmixProviderSettings } from './custom/aihubmix/aihubmixProvider'
import type { ComfyuiProvider, ComfyuiProviderSettings } from './custom/comfyui/comfyuiProvider'
import type { LocalEmbeddingProviderSettings } from './custom/localEmbedding/localEmbeddingProvider'
import type { LocalLlmProviderSettings } from './custom/localLlm/localLlmProvider'

export {
  DashScopeExtension,
  DmxapiExtension,
  GatewayExtension,
  MinimaxExtension,
  ModelscopeExtension,
  MoonshotExtension,
  NewApiExtension,
  OllamaExtension,
  OvmsExtension,
  PpioExtension,
  QwencloudExtension,
  SiliconExtension,
  TokenhubExtension,
  ZhipuExtension
}

export const AiHubMixExtension = ProviderExtension.create({
  name: 'aihubmix',
  supportsImageGeneration: true,
  create: async (settings?: AihubmixProviderSettings) =>
    (await import('./custom/aihubmix/aihubmixProvider')).createAihubmix(settings)
} as const satisfies ProviderExtensionConfig<AihubmixProviderSettings, ProviderV3, 'aihubmix'>)

export const GoogleVertexExtension = ProviderExtension.create({
  name: 'google-vertex',
  aliases: ['vertexai'] as const,
  supportsImageGeneration: true,
  create: async (settings) => (await import('@ai-sdk/google-vertex/edge')).createVertex(settings),
  toolFactories: {
    webSearch:
      (provider: GoogleVertexProvider) =>
      (config: NonNullable<Parameters<GoogleVertexProvider['tools']['googleSearch']>[0]>) => ({
        tools: { webSearch: provider.tools.googleSearch(config) }
      }),
    urlContext:
      (provider: GoogleVertexProvider) =>
      (config: NonNullable<Parameters<GoogleVertexProvider['tools']['urlContext']>[0]>) => ({
        tools: { urlContext: provider.tools.urlContext(config) }
      })
  }
} as const satisfies ProviderExtensionConfig<GoogleVertexProviderSettings, GoogleVertexProvider, 'google-vertex'>)

export const GoogleVertexAnthropicExtension = ProviderExtension.create({
  name: 'google-vertex-anthropic',
  aliases: ['vertexai-anthropic'] as const,
  supportsImageGeneration: true,
  create: async (settings) => (await import('@ai-sdk/google-vertex/anthropic/edge')).createVertexAnthropic(settings),
  toolFactories: {
    webSearch:
      (provider: GoogleVertexAnthropicProvider) =>
      (config: NonNullable<Parameters<GoogleVertexAnthropicProvider['tools']['webSearch_20250305']>[0]>) => ({
        tools: { webSearch: provider.tools.webSearch_20250305(config) }
      })
  }
} as const satisfies ProviderExtensionConfig<
  GoogleVertexProviderSettings,
  GoogleVertexAnthropicProvider,
  'google-vertex-anthropic'
>)

export const GoogleVertexMaaSExtension = ProviderExtension.create({
  name: 'google-vertex-maas',
  aliases: ['vertexai-maas'] as const,
  supportsImageGeneration: false,
  create: async (settings) => (await import('@ai-sdk/google-vertex/maas/edge')).createVertexMaas(settings)
} as const satisfies ProviderExtensionConfig<
  GoogleVertexMaasProviderSettings,
  GoogleVertexMaasProvider,
  'google-vertex-maas'
>)

export const GitHubCopilotExtension = ProviderExtension.create({
  name: 'github-copilot-openai-compatible',
  aliases: ['copilot', 'github-copilot'] as const,
  supportsImageGeneration: false,
  create: async (options?: GitHubCopilotProviderSettings) =>
    (await import('@opeoginni/github-copilot-openai-compatible')).createGitHubCopilotOpenAICompatible(
      options
    ) as unknown as ProviderV3
} as const satisfies ProviderExtensionConfig<
  GitHubCopilotProviderSettings,
  ProviderV3,
  'github-copilot-openai-compatible'
>)

export const BedrockExtension = ProviderExtension.create({
  name: 'bedrock',
  aliases: ['aws-bedrock'] as const,
  supportsImageGeneration: true,
  create: async (settings) => (await import('@ai-sdk/amazon-bedrock')).createAmazonBedrock(settings),
  toolFactories: {
    webSearch:
      (provider: AmazonBedrockProvider) =>
      (config: NonNullable<Parameters<AmazonBedrockProvider['tools']['webSearch_20260209']>[0]>) => ({
        tools: { webSearch: provider.tools.webSearch_20260209(config) }
      }),
    urlContext:
      (provider: AmazonBedrockProvider) =>
      (config: NonNullable<Parameters<AmazonBedrockProvider['tools']['webFetch_20260209']>[0]>) => ({
        tools: { urlContext: provider.tools.webFetch_20260209(config) }
      })
  }
} as const satisfies ProviderExtensionConfig<AmazonBedrockProviderSettings, AmazonBedrockProvider, 'bedrock'>)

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

export const ComfyuiExtension = ProviderExtension.create({
  name: 'comfyui',
  supportsImageGeneration: true,
  create: async (settings?: ComfyuiProviderSettings) =>
    (await import('./custom/comfyui/comfyuiProvider')).createComfyuiProvider(settings)
} as const satisfies ProviderExtensionConfig<ComfyuiProviderSettings, ComfyuiProvider, 'comfyui'>)

export const TogetherAIExtension = ProviderExtension.create({
  name: 'togetherai',
  aliases: [SystemProviderIds.together] as const,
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
  aliases: [SystemProviderIds.voyageai] as const,
  supportsImageGeneration: false,
  create: async (settings) => (await import('voyage-ai-provider')).createVoyage(settings)
} as const satisfies ProviderExtensionConfig<VoyageProviderSettings, ProviderV3, 'voyage'>)

export const LocalEmbeddingExtension = ProviderExtension.create({
  name: LOCAL_EMBEDDING_PROVIDER_ID,
  supportsImageGeneration: false,
  create: async (settings) =>
    (await import('./custom/localEmbedding/localEmbeddingProvider')).createLocalEmbeddingProvider(settings)
} as const satisfies ProviderExtensionConfig<
  LocalEmbeddingProviderSettings,
  ProviderV3,
  typeof LOCAL_EMBEDDING_PROVIDER_ID
>)

/** Local chat models managed by the local inference worker. Chat-only. */
export const LocalLlmExtension = ProviderExtension.create({
  name: LOCAL_LLM_PROVIDER_ID,
  supportsImageGeneration: false,
  create: async (settings) => (await import('./custom/localLlm/localLlmProvider')).createLocalLlmProvider(settings)
} as const satisfies ProviderExtensionConfig<LocalLlmProviderSettings, ProviderV3, typeof LOCAL_LLM_PROVIDER_ID>)

export const extensions = [
  GoogleVertexExtension,
  GoogleVertexAnthropicExtension,
  GoogleVertexMaaSExtension,
  GitHubCopilotExtension,
  BedrockExtension,
  PerplexityExtension,
  MistralExtension,
  OpenResponsesExtension,
  HuggingFaceExtension,
  GatewayExtension,
  CerebrasExtension,
  OllamaExtension,
  ComfyuiExtension,
  MinimaxExtension,
  MoonshotExtension,
  AiHubMixExtension,
  NewApiExtension,
  PpioExtension,
  DmxapiExtension,
  SiliconExtension,
  ZhipuExtension,
  DoubaoExtension,
  OvmsExtension,
  ModelscopeExtension,
  DashScopeExtension,
  QwencloudExtension,
  TokenhubExtension,
  VoyageExtension,
  TogetherAIExtension,
  GroqExtension,
  LocalEmbeddingExtension,
  LocalLlmExtension
] as const
