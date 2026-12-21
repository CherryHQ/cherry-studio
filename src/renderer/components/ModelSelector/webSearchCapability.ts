import type { EndpointType, Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isFunctionCallingModel } from '@shared/utils/model'
import { isBuiltinWebSearchAvailable } from '@shared/utils/provider'

/**
 * Discoverable web-search capability state for one provider-model pair.
 * Keeps the two serving sides distinct: `native` is the provider's built-in
 * server tool, `external` means the model can call function tools so search
 * can be served by a configured external provider (e.g. Tavily in
 * Settings → Web Search), `unsupported` means neither side can serve it.
 *
 * Lives beside the model picker (its only consumer) rather than in
 * `@shared/utils/provider` — see docs/dev/references/architecture/shared-layer.md.
 * Reuses the shared eligibility primitives for the actual cross-process logic.
 */
export type WebSearchCapabilityState = 'native' | 'external' | 'unsupported'

export function resolveWebSearchCapabilityState(
  model: Model,
  provider: Pick<Provider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'serverTools'> | undefined,
  endpointType?: EndpointType
): WebSearchCapabilityState {
  if (provider && isBuiltinWebSearchAvailable(model, provider, endpointType)) return 'native'
  if (isFunctionCallingModel(model)) return 'external'
  return 'unsupported'
}
