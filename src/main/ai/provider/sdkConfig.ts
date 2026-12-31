import type { StringKeys } from '@cherrystudio/ai-core/provider'
import { assemblePortableSdkConfig, resolvePortableReplayRouteId } from '@cherrystudio/model-runtime/runtime'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { AppProviderSettingsMap } from '../types'
import type { PromptProgressSink } from '../utils/promptProgressFetch'
import { resolveProviderAiSdkConfig } from './config'
import type { ServingCredentialReceipt } from './credential'
import type { ResolvedEndpoint } from './endpoint'

export type AppProviderKey = StringKeys<AppProviderSettingsMap>

export interface SdkConfig<T extends AppProviderKey = AppProviderKey> {
  readonly providerId: T
  readonly providerOptionsKey: string
  readonly providerSettings: AppProviderSettingsMap[T]
  readonly modelId: string
  readonly conversationHeader?: string
}

export async function resolveSdkConfig(
  provider: Provider,
  model: Model,
  resolvedEndpoint: ResolvedEndpoint,
  apiKeyOverride?: string,
  utilityTask?: boolean,
  promptProgressSink?: PromptProgressSink
): Promise<{ sdkConfig: SdkConfig; credentialReceipt: ServingCredentialReceipt }> {
  const { config, credentialReceipt } = await resolveProviderAiSdkConfig(provider, model, {
    apiKeyOverride,
    utilityTask,
    resolvedEndpoint,
    ...(promptProgressSink ? { promptProgressSink } : {})
  })
  return {
    sdkConfig: assemblePortableSdkConfig({
      provider,
      model,
      resolvedEndpoint,
      config
    }) as SdkConfig,
    credentialReceipt
  }
}

export async function resolveReplayRouteId(provider: Provider, model: Model, resolvedEndpoint: ResolvedEndpoint) {
  const { config } = await resolveProviderAiSdkConfig(provider, model, { resolvedEndpoint, routeOnly: true })
  return resolvePortableReplayRouteId({
    provider,
    model,
    endpointType: resolvedEndpoint.endpointType,
    config
  })
}
