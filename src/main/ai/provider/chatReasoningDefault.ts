import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { resolveEffectiveEndpoint } from './endpoint'

/**
 * Unregistered Chat Completions servers may reject `reasoning_effort: 'none'`,
 * so the health probe defers to the server default there.
 */
export function usesServerReasoningDefault(provider: Provider, model: Model): boolean {
  const { endpointType } = resolveEffectiveEndpoint(provider, model)
  return (
    (endpointType === undefined || endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) &&
    (provider.presetProviderId === undefined || !providerRegistryService.isRegistryProvider(provider.presetProviderId))
  )
}

/**
 * Assistant-less callers should send explicit reasoning off unless an
 * unregistered Chat Completions server lacks catalog evidence that the model
 * supports `none`; those servers may reject `reasoning_effort: 'none'`.
 */
export function supportsExplicitReasoningOff(provider: Provider, model: Model): boolean {
  if (!usesServerReasoningDefault(provider, model)) return true
  return model.reasoning?.selectableEfforts?.includes('none') ?? false
}
