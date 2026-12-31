/**
 * Optional heavy cloud provider extensions (AWS Bedrock, Google Vertex AI, GitHub Copilot).
 * Imported explicitly via `@cherrystudio/model-runtime/providers-cloud` so lightweight
 * mobile/web hosts do not need to bundle cloud SDK peer dependencies.
 */

import type { AmazonBedrockProvider, AmazonBedrockProviderSettings } from '@ai-sdk/amazon-bedrock'
import type { GoogleVertexAnthropicProvider } from '@ai-sdk/google-vertex/anthropic/edge'
import type { GoogleVertexProvider, GoogleVertexProviderSettings } from '@ai-sdk/google-vertex/edge'
import type { GoogleVertexMaasProvider, GoogleVertexMaasProviderSettings } from '@ai-sdk/google-vertex/maas/edge'
import type { ProviderV3 } from '@ai-sdk/provider'
import type { GitHubCopilotProviderSettings } from '@opeoginni/github-copilot-openai-compatible'

import { ProviderExtension, type ProviderExtensionConfig } from './runtime/extensions/ProviderExtension'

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

export const cloudExtensions = [
  GoogleVertexExtension,
  GoogleVertexAnthropicExtension,
  GoogleVertexMaaSExtension,
  GitHubCopilotExtension,
  BedrockExtension
] as const
