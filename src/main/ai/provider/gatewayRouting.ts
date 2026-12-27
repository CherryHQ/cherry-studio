/**
 * Multi-backend gateway endpoint routing.
 *
 * A gateway (AiHubMix, …) is one registered provider whose runtime factory dispatches a model to a
 * wire endpoint by its id. That same rule is surfaced here so `resolveEffectiveEndpoint` can fill in
 * the per-model endpoint at request time for models that carry no explicit `endpointTypes` — the API
 * list has no `supported_endpoint_types` and user-added ids never pass through it. Downstream this
 * drives the reasoning-options namespace/dialect and the endpoint-keyed feature gates.
 *
 * The pure dispatch table lives in the shared data preset so renderer compatibility and main
 * materialization consume the same route. This module keeps the main provider API stable.
 */
import { type GatewayModelRoute, resolveGatewayChatRoute } from '@shared/data/presets/gatewayChatRouting'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { getRawModelId } from '@shared/utils/model'

export type { GatewayModelRoute }

/**
 * The wire endpoint a gateway serves this model on, or `undefined` when the provider isn't a routed
 * gateway (the caller falls back to `provider.defaultChatEndpoint`). Keyed by the runtime provider id
 * and its preset origin, so a user-cloned gateway provider still routes.
 *
 * Only routes to an endpoint the provider row ACTUALLY declares. Runtime resolution must not
 * fabricate connection config for incomplete custom rows; doing so would drop `aiSdkProviderId`
 * off the gateway family and break both builder selection and the reasoning namespace.
 */
export function resolveGatewayRoute(provider: Provider, model: Model): GatewayModelRoute | undefined {
  const route = resolveGatewayChatRoute(provider, model)
  if (route) return route

  // Vercel's gateway namespace controls routing. Keep the endpoint selected by
  // the model or provider and send SubQ reasoning to the upstream namespace.
  const endpointType = model.endpointTypes?.[0] ?? provider.defaultChatEndpoint
  if (
    endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS &&
    provider.endpointConfigs?.[endpointType]?.adapterFamily === 'gateway' &&
    getRawModelId(model).startsWith('subquadratic/')
  ) {
    return { endpointType, providerOptionsKey: 'subquadratic' }
  }
  return undefined
}
