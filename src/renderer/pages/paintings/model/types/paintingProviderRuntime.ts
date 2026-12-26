import { withoutTrailingSlash } from '@renderer/utils/api'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import type { ApiKeyEntry, EndpointConfig, Provider } from '@shared/data/types/provider'
import { hasNewApiAdapterFamily, isNewApiProvider } from '@shared/utils/provider'

export interface PaintingProviderRuntime {
  id: string
  name: string
  presetProviderId?: string
  defaultChatEndpoint?: Provider['defaultChatEndpoint']
  endpointConfigs?: Provider['endpointConfigs']
  isEnabled: boolean
  apiHost: string
  getApiKey: () => Promise<string>
}

/**
 * Providers whose painting pipeline speaks the OpenAI images HTTP shape (`/v1/images/generations` et al.)
 * via NewAPI relay routing, even when arriving without a populated `endpointConfigs` row.
 */
export function isPaintingNewApiProvider(provider: Pick<Provider, 'id' | 'presetProviderId' | 'endpointConfigs'>) {
  return isNewApiProvider(provider)
}

function baseUrlFromEndpointConfigs(
  endpointConfigs: Partial<Record<EndpointType, EndpointConfig>> | undefined,
  preferred: Provider['defaultChatEndpoint']
): string {
  if (!endpointConfigs) {
    return ''
  }

  const raw =
    endpointConfigs[ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]?.baseUrl ||
    (preferred ? endpointConfigs[preferred]?.baseUrl : undefined) ||
    endpointConfigs[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.baseUrl ||
    ''

  return raw ? withoutTrailingSlash(raw) : ''
}

export function resolvePaintingApiHost(
  provider?: Provider,
  presetEndpointConfigs?: Provider['endpointConfigs'] | null
): string {
  if (!provider) {
    return ''
  }

  const configured = baseUrlFromEndpointConfigs(provider.endpointConfigs, provider.defaultChatEndpoint)
  if (configured) {
    return configured
  }

  if (
    !isPaintingNewApiProvider(provider) &&
    !hasNewApiAdapterFamily({ endpointConfigs: presetEndpointConfigs ?? undefined })
  ) {
    return ''
  }

  return baseUrlFromEndpointConfigs(presetEndpointConfigs ?? undefined, provider.defaultChatEndpoint)
}

/** First enabled, trimmed, non-empty key — rotation is intentionally out of scope here. */
export function pickFirstEnabledApiKey(apiKeys: ApiKeyEntry[] | undefined): string {
  if (!apiKeys) {
    return ''
  }
  for (const entry of apiKeys) {
    if (!entry.isEnabled) continue
    const trimmed = entry.key.trim()
    if (trimmed) return trimmed
  }
  return ''
}

export function createPaintingProviderRuntime(
  provider: Provider | undefined,
  providerId: string,
  apiKey: string,
  presetEndpointConfigs?: Provider['endpointConfigs'] | null
): PaintingProviderRuntime {
  return {
    id: provider?.id || providerId,
    name: provider?.name || providerId,
    presetProviderId: provider?.presetProviderId,
    defaultChatEndpoint: provider?.defaultChatEndpoint,
    endpointConfigs: provider?.endpointConfigs,
    isEnabled: provider?.isEnabled ?? false,
    apiHost: resolvePaintingApiHost(provider, presetEndpointConfigs),
    getApiKey: async () => apiKey
  }
}
