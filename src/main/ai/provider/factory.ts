import { extensionRegistry } from '@cherrystudio/ai-core/provider'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { AppProviderId } from '../types'
import { resolveAiSdkProviderId, resolveEffectiveEndpoint } from './endpoint'
import { extensions } from './extensions'

for (const extension of extensions) {
  if (!extensionRegistry.has(extension.config.name)) {
    extensionRegistry.register(extension)
  }
}

/**
 * Resolve the `@ai-sdk` provider id (adapter family) for the model's **active** endpoint
 * (`provider.defaultChatEndpoint` when supported, otherwise `model.endpointTypes[0]`, then
 * `OPENAI_CHAT_COMPLETIONS`), so per-model routing matches the endpoint the request uses.
 */
export function getAiSdkProviderId(provider: Provider, model: Model): AppProviderId {
  const endpointType = resolveEffectiveEndpoint(provider, model).endpointType ?? ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  /**
   * @quirk anthropic-optional-usage-patch: Rely on patches/@ai-sdk__anthropic@3.0.150.patch to make usage/counts optional and preserve TypeValidationError on first SSE event
   * @why Upstream @ai-sdk/anthropic rejects compatible proxies that omit usage counts and wraps first-event schema validation failures as HTTP 500
   * @revisit Drop patch when upstream @ai-sdk/anthropic tolerates missing/null usage fields and preserves TypeValidationError
   */
  return resolveAiSdkProviderId(provider, endpointType)
}
