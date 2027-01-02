import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { resolveEffectiveEndpoint } from './endpoint'

/**
 * Unregistered Chat Completions servers may reject `reasoning_effort: 'none'`,
 * so assistant-less callers should defer to the server default there.
 */
export function usesServerReasoningDefault(provider: Provider, model: Model): boolean {
  const { endpointType } = resolveEffectiveEndpoint(provider, model)
  return (
    (endpointType === undefined || endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) &&
    (provider.presetProviderId === undefined || !providerRegistryService.isRegistryProvider(provider.presetProviderId))
  )
}
