import {
  buildDefaultHeaders,
  buildHeadersWithoutCredentials,
  getBaseUrl,
  getExtraHeaders,
  getProviderAppHeaders as getPortableProviderAppHeaders,
  routeToEndpoint
} from '@cherrystudio/model-runtime/runtime'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import type { Provider } from '@shared/data/types/provider'

export { getBaseUrl, getExtraHeaders, routeToEndpoint }

export function getProviderAppHeaders(provider: Provider): Record<string, string> {
  return getPortableProviderAppHeaders(provider, (id) => providerRegistryService.isRegistryProvider(id))
}

export function defaultHeaders(provider: Provider): Record<string, string> {
  return buildDefaultHeaders(provider, {
    apiKey: providerService.getRotatedApiKey(provider.id),
    isCanonicalProvider: (id) => providerRegistryService.isRegistryProvider(id)
  })
}

export function headersWithoutCredentials(provider: Provider): Record<string, string> {
  return buildHeadersWithoutCredentials(provider, {
    isCanonicalProvider: (id) => providerRegistryService.isRegistryProvider(id)
  })
}
