import {
  resolveAiSdkProviderId as resolvePortableAiSdkProviderId,
  resolveEffectiveEndpoint,
  resolveEmbeddingEndpoint,
  type ResolveEndpointIntent,
  resolveEndpointProviderOptionsKey as resolvePortableEndpointProviderOptionsKey,
  type ResolvedEndpoint,
  resolveModalityEndpoint,
  resolveProviderOptionsKey,
  resolveProviderVariant as resolvePortableProviderVariant,
  resolveWireModelId
} from '@cherrystudio/model-runtime/route'
import type { EndpointType } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { type AppProviderId, appProviderIds } from '../types'

export {
  resolveEffectiveEndpoint,
  resolveEmbeddingEndpoint,
  type ResolveEndpointIntent,
  type ResolvedEndpoint,
  resolveModalityEndpoint,
  resolveProviderOptionsKey,
  resolveWireModelId
}

/** Maps base id → variant id (`openai` + `openai-chat-completions` → `openai-chat`). No-op when no variant exists. */
export function resolveProviderVariant(
  baseProviderId: AppProviderId,
  endpointType: EndpointType | undefined
): AppProviderId {
  return resolvePortableProviderVariant(baseProviderId, endpointType, appProviderIds)
}

export function resolveAiSdkProviderId(provider: Provider, endpointType: EndpointType | undefined): AppProviderId {
  return resolvePortableAiSdkProviderId(provider, endpointType, appProviderIds)
}

export function resolveEndpointProviderOptionsKey(provider: Provider, resolvedEndpoint: ResolvedEndpoint): string {
  return resolvePortableEndpointProviderOptionsKey(provider, resolvedEndpoint, appProviderIds)
}
