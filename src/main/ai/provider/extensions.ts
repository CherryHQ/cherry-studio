/** App-specific Provider Extensions registered alongside `coreExtensions`. */

import type { ProviderV3 } from '@ai-sdk/provider'

import {
  BedrockExtension,
  cloudExtensions,
  GitHubCopilotExtension,
  GoogleVertexAnthropicExtension,
  GoogleVertexExtension,
  GoogleVertexMaaSExtension
} from '@cherrystudio/model-runtime/providers-cloud'
import {
  CerebrasExtension,
  DashScopeExtension,
  DmxapiExtension,
  DoubaoExtension,
  GatewayExtension,
  GroqExtension,
  HuggingFaceExtension,
  MinimaxExtension,
  MistralExtension,
  ModelscopeExtension,
  MoonshotExtension,
  NewApiExtension,
  OllamaExtension,
  OpenResponsesExtension,
  type OpenResponsesProviderSettings,
  OvmsExtension,
  PerplexityExtension,
  portableCloudExtensions,
  PpioExtension,
  ProviderExtension,
  type ProviderExtensionConfig,
  QwencloudExtension,
  SiliconExtension,
  TogetherAIExtension,
  TokenhubExtension,
  VoyageExtension,
  ZhipuExtension
} from '@cherrystudio/model-runtime/runtime'
import { LOCAL_EMBEDDING_PROVIDER_ID } from '@shared/data/presets/localEmbedding'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'

import type { AihubmixProviderSettings } from './custom/aihubmix/aihubmixProvider'
import type { ComfyuiProvider, ComfyuiProviderSettings } from './custom/comfyui/comfyuiProvider'
import type { LocalEmbeddingProviderSettings } from './custom/localEmbedding/localEmbeddingProvider'
import type { LocalLlmProviderSettings } from './custom/localLlm/localLlmProvider'

export {
  BedrockExtension,
  CerebrasExtension,
  DashScopeExtension,
  DmxapiExtension,
  DoubaoExtension,
  GatewayExtension,
  GitHubCopilotExtension,
  GoogleVertexAnthropicExtension,
  GoogleVertexExtension,
  GoogleVertexMaaSExtension,
  GroqExtension,
  HuggingFaceExtension,
  MinimaxExtension,
  MistralExtension,
  ModelscopeExtension,
  MoonshotExtension,
  NewApiExtension,
  OllamaExtension,
  OpenResponsesExtension,
  type OpenResponsesProviderSettings,
  OvmsExtension,
  PerplexityExtension,
  PpioExtension,
  QwencloudExtension,
  SiliconExtension,
  TogetherAIExtension,
  TokenhubExtension,
  VoyageExtension,
  ZhipuExtension
}

export const AiHubMixExtension = ProviderExtension.create({
  name: 'aihubmix',
  supportsImageGeneration: true,
  create: async (settings?: AihubmixProviderSettings) =>
    (await import('./custom/aihubmix/aihubmixProvider')).createAihubmix(settings)
} as const satisfies ProviderExtensionConfig<AihubmixProviderSettings, ProviderV3, 'aihubmix'>)

export const ComfyuiExtension = ProviderExtension.create({
  name: 'comfyui',
  supportsImageGeneration: true,
  create: async (settings?: ComfyuiProviderSettings) =>
    (await import('./custom/comfyui/comfyuiProvider')).createComfyuiProvider(settings)
} as const satisfies ProviderExtensionConfig<ComfyuiProviderSettings, ComfyuiProvider, 'comfyui'>)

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
  ...cloudExtensions,
  ...portableCloudExtensions,
  GatewayExtension,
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
  OvmsExtension,
  ModelscopeExtension,
  DashScopeExtension,
  QwencloudExtension,
  TokenhubExtension,
  LocalEmbeddingExtension,
  LocalLlmExtension
] as const
