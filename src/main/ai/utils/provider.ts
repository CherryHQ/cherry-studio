import { isEqual } from 'es-toolkit/compat'

import {
  buildDefaultHeaders,
  buildHeadersWithoutCredentials,
  getBaseUrl,
  getExtraHeaders as getPortableExtraHeaders,
  getProviderAppHeaders as getPortableProviderAppHeaders
} from '@cherrystudio/model-runtime/runtime'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import type { Provider } from '@shared/data/types/provider'
import { routeToEndpoint } from '@shared/utils/api'
import { isCredentialPlaceholder, isVaultRef } from '@shared/utils/vault'

export { getBaseUrl, routeToEndpoint }

export function resolveProviderHeaders(provider: Provider): Record<string, string> {
  const headers = { ...provider.settings?.extraHeaders }
  if (Object.values(headers).some((value) => typeof value === 'string' && isCredentialPlaceholder(value))) {
    const projected = providerService.getByProviderId(provider.id)
    if (!isEqual(provider.endpointConfigs, projected.endpointConfigs)) {
      throw new Error('Stored provider headers cannot be used with a different endpoint')
    }
    const saved = providerService.getByProviderIdForRuntime(provider.id).settings.extraHeaders
    for (const [name, value] of Object.entries(headers)) {
      if (typeof value !== 'string' || !isCredentialPlaceholder(value)) continue
      if (isVaultRef(value) || projected.settings.extraHeaders?.[name] !== value || saved?.[name] === undefined) {
        throw new Error('Stored provider header is unavailable')
      }
      headers[name] = saved[name]
    }
  }
  return headers
}

export function getExtraHeaders(provider: Provider): Record<string, string> {
  return getPortableExtraHeaders(provider, resolveProviderHeaders(provider))
}

export function getProviderAppHeaders(provider: Provider): Record<string, string> {
  return getPortableProviderAppHeaders(provider, (id) => providerRegistryService.isRegistryProvider(id))
}

export function defaultHeaders(provider: Provider): Record<string, string> {
  return buildDefaultHeaders(provider, {
    apiKey: providerService.getRotatedApiKey(provider.id),
    isCanonicalProvider: (id) => providerRegistryService.isRegistryProvider(id),
    extraHeaders: resolveProviderHeaders(provider)
  })
}

export function headersWithoutCredentials(provider: Provider): Record<string, string> {
  return buildHeadersWithoutCredentials(provider, {
    isCanonicalProvider: (id) => providerRegistryService.isRegistryProvider(id),
    extraHeaders: resolveProviderHeaders(provider)
  })
}
