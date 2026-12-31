import { ENDPOINT_TYPE, type EndpointType } from '@cherrystudio/provider-registry'

import { registeredProviderIds } from '../runtime/extensions/coreExtensions'
import { getBaseUrl } from '../runtime/providerHeaders'
import type { RuntimeModel } from '../types/model'
import { getRawModelId } from '../types/modelPredicates'
import type { RuntimeProvider } from '../types/provider'
import { SystemProviderIds } from '../types/systemProviderId'
import { type GatewayModelRoute, resolveAihubmixChatRoute, resolveGatewayChatRoute } from './gatewayChatRouting'

export interface ResolvedEndpoint {
  endpointType: EndpointType | undefined
  baseUrl: string
  providerOptionsKey?: string
}

export function resolveGatewayRoute(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId'>
): GatewayModelRoute | undefined {
  return resolveGatewayChatRoute(provider, model)
}

export function resolveWireModelId(
  model: Pick<RuntimeModel, 'id' | 'apiModelId'>,
  endpointType: EndpointType | undefined
): string {
  const rawId = getRawModelId(model)
  return endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT ? rawId.replace(/^models\//, '') : rawId
}

export function resolveEffectiveEndpoint(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'endpointTypes'>,
  preferredEndpointType?: EndpointType
): ResolvedEndpoint {
  const gatewayRoute = resolveGatewayRoute(provider, model)
  const preferred =
    preferredEndpointType &&
    model.endpointTypes?.includes(preferredEndpointType) &&
    provider.endpointConfigs?.[preferredEndpointType]?.baseUrl
      ? preferredEndpointType
      : undefined
  const endpointType =
    preferred ?? model.endpointTypes?.[0] ?? gatewayRoute?.endpointType ?? provider.defaultChatEndpoint
  let providerOptionsKey =
    gatewayRoute && endpointType === gatewayRoute.endpointType ? gatewayRoute.providerOptionsKey : undefined
  // An older AiHubMix row may only have a chat URL. Its adapter still sends GPT
  // models through the Responses SDK, which reads options from the OpenAI namespace.
  if (
    !providerOptionsKey &&
    endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS &&
    provider.endpointConfigs?.[endpointType]?.adapterFamily === 'aihubmix'
  ) {
    const route = resolveAihubmixChatRoute(model.apiModelId ?? model.id)
    if (route.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) providerOptionsKey = route.providerOptionsKey
  }
  return { endpointType, baseUrl: getBaseUrl(provider, endpointType), providerOptionsKey }
}

/** A declared modality uses its own URL or the provider default, even if a different endpoint comes first. */
export function resolveModalityEndpoint(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'endpointTypes'>,
  endpointType?: EndpointType
): ResolvedEndpoint {
  if (endpointType && model.endpointTypes?.includes(endpointType)) {
    return { endpointType, baseUrl: getBaseUrl(provider, endpointType) }
  }
  return resolveEffectiveEndpoint(provider, model)
}

export function resolveEmbeddingEndpoint(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'endpointTypes'>
): ResolvedEndpoint {
  return resolveModalityEndpoint(provider, model, ENDPOINT_TYPE.OPENAI_EMBEDDINGS)
}

export type ResolvedProviderVariantId<
  TProviderId extends string,
  TKnown extends Readonly<Record<string, string>> = typeof registeredProviderIds
> = TProviderId | Extract<`${TProviderId}-chat` | `${TProviderId}-responses`, keyof TKnown>

export function resolveProviderVariant<
  TProviderId extends string = string,
  TKnown extends Readonly<Record<string, string>> = typeof registeredProviderIds
>(
  baseProviderId: TProviderId,
  endpointType: EndpointType | undefined,
  knownProviderIds: TKnown = registeredProviderIds as unknown as TKnown
): ResolvedProviderVariantId<TProviderId, TKnown> {
  if (!endpointType) return baseProviderId

  if (endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS || endpointType === ENDPOINT_TYPE.OLLAMA_CHAT) {
    const chatVariant = `${baseProviderId}-chat`
    if (chatVariant in knownProviderIds) return chatVariant as ResolvedProviderVariantId<TProviderId, TKnown>
  }

  if (endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) {
    const responsesVariant = `${baseProviderId}-responses`
    if (responsesVariant in knownProviderIds) return responsesVariant as ResolvedProviderVariantId<TProviderId, TKnown>
  }

  return baseProviderId
}

export function resolveAiSdkProviderId<TKnown extends Readonly<Record<string, string>> = typeof registeredProviderIds>(
  provider: Pick<RuntimeProvider, 'endpointConfigs'>,
  endpointType: EndpointType | undefined,
  knownProviderIds: TKnown = registeredProviderIds as unknown as TKnown
): ResolvedProviderVariantId<TKnown[keyof TKnown] & string, TKnown> | 'openai' | 'openai-compatible' {
  const adapterFamily = endpointType ? provider.endpointConfigs?.[endpointType]?.adapterFamily : undefined
  if (adapterFamily && Object.hasOwn(knownProviderIds, adapterFamily)) {
    return resolveProviderVariant(
      knownProviderIds[adapterFamily] as TKnown[keyof TKnown] & string,
      endpointType,
      knownProviderIds
    )
  }
  if (endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) {
    return (knownProviderIds['open-responses'] ?? 'openai') as
      | ResolvedProviderVariantId<TKnown[keyof TKnown] & string, TKnown>
      | 'openai'
      | 'openai-compatible'
  }
  return (knownProviderIds['openai-compatible'] ?? 'openai-compatible') as
    | ResolvedProviderVariantId<TKnown[keyof TKnown] & string, TKnown>
    | 'openai'
    | 'openai-compatible'
}

export function resolveProviderOptionsKey(
  providerId: string,
  context?: {
    actualProviderId?: string
    endpointType?: EndpointType
    gatewayProviderOptionsKey?: string
  }
): string {
  if (context?.gatewayProviderOptionsKey) return context.gatewayProviderOptionsKey

  switch (providerId) {
    case 'openai':
    case 'openai-chat':
    case 'azure':
    case 'azure-responses':
    case 'huggingface':
    case 'open-responses':
      return 'openai'
    case 'anthropic':
    case 'azure-anthropic':
      return 'anthropic'
    case 'google':
      return 'google'
    case 'google-vertex':
    case 'google-vertex-anthropic':
    case 'google-vertex-maas':
      return 'vertex'
    case 'xai':
    case 'xai-responses':
      return 'xai'
    case 'bedrock':
      return 'bedrock'
    case SystemProviderIds.ollama:
      return 'ollama'
    case 'github-copilot-openai-compatible':
    case 'openai-compatible':
      return context?.actualProviderId ?? providerId
    case 'cherryin':
    case 'cherryin-chat':
    case 'newapi':
    case 'aihubmix':
    case SystemProviderIds.dmxapi:
    case SystemProviderIds.gateway:
      if (context?.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) return 'anthropic'
      if (context?.endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) return 'google'
      if (context?.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) return 'openai'
      return providerId === 'cherryin-chat' ? SystemProviderIds.cherryin : providerId
    default:
      return providerId
  }
}

export function resolveEndpointProviderOptionsKey(
  provider: Pick<RuntimeProvider, 'id' | 'endpointConfigs'>,
  resolvedEndpoint: ResolvedEndpoint,
  knownProviderIds: Readonly<Record<string, string>> = registeredProviderIds
): string {
  return resolveProviderOptionsKey(resolveAiSdkProviderId(provider, resolvedEndpoint.endpointType, knownProviderIds), {
    actualProviderId: provider.id,
    endpointType: resolvedEndpoint.endpointType,
    gatewayProviderOptionsKey: resolvedEndpoint.providerOptionsKey
  })
}
