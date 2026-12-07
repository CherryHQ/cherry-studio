import { NoSuchModelError } from '@ai-sdk/provider'

import type { StringKeys } from '@cherrystudio/ai-core/provider'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { getReplayRouteId } from '../replay/routePolicy'
import type { AppProviderSettingsMap } from '../types'
import { resolveProviderAiSdkConfig } from './config'
import type { ServingCredentialReceipt } from './credential'
import {
  isRejectedDeepSeekModelId,
  type ResolvedEndpoint,
  resolveProviderOptionsKey,
  resolveWireModelId
} from './endpoint'

export type AppProviderKey = StringKeys<AppProviderSettingsMap>

/** Provider config plus the wire model id and providerOptions namespace a call needs. */
export interface SdkConfig<T extends AppProviderKey = AppProviderKey> {
  readonly providerId: T
  readonly providerOptionsKey: string
  readonly providerSettings: AppProviderSettingsMap[T]
  readonly modelId: string
  /** See `ProviderConfig.conversationHeader`. */
  readonly conversationHeader?: string
}

/**
 * Resolve everything the AI SDK needs to address one (provider, model) pair.
 * Modality-agnostic: chat, embedding, rerank and image calls all start here;
 * the chat pipeline (`buildAgentParams`) layers tools, prompt and context on top.
 */
export async function resolveSdkConfig(
  provider: Provider,
  model: Model,
  resolvedEndpoint: ResolvedEndpoint,
  apiKeyOverride?: string,
  utilityTask?: boolean
): Promise<{ sdkConfig: SdkConfig; credentialReceipt: ServingCredentialReceipt }> {
  const modelId = resolveWireModelId(model, resolvedEndpoint.endpointType)
  if (isRejectedDeepSeekModelId(modelId, resolvedEndpoint.baseUrl)) {
    throw new NoSuchModelError({ modelId, modelType: 'languageModel' })
  }
  const { config, credentialReceipt } = await resolveProviderAiSdkConfig(provider, model, {
    apiKeyOverride,
    utilityTask,
    resolvedEndpoint
  })
  return {
    sdkConfig: {
      ...config,
      providerOptionsKey: resolveProviderOptionsKey(config.providerId, {
        actualProviderId: provider.id,
        endpointType: resolvedEndpoint.endpointType,
        gatewayProviderOptionsKey: resolvedEndpoint.providerOptionsKey
      }),
      modelId
    },
    credentialReceipt
  }
}

export async function resolveReplayRouteId(provider: Provider, model: Model, resolvedEndpoint: ResolvedEndpoint) {
  const { config } = await resolveProviderAiSdkConfig(provider, model, { resolvedEndpoint, routeOnly: true })
  return getReplayRouteId(provider.id, resolvedEndpoint.endpointType, {
    ...config,
    modelId: resolveWireModelId(model, resolvedEndpoint.endpointType)
  })
}
