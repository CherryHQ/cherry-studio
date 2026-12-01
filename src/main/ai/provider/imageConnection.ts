import { createHash } from 'node:crypto'

import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { deriveImageBaseURL, resolveAiSdkProviderId, resolveEffectiveEndpoint, resolveWireModelId } from './endpoint'

/** Fingerprint only execution identity; credentials and display metadata are resolved afresh. */
export function imageConnectionKey(provider: Provider, model: Model): string {
  const endpoint = resolveEffectiveEndpoint(provider, model)
  const derivedImageBaseUrl =
    matchesPreset(provider, SystemProviderIds.qwencloud) || matchesPreset(provider, SystemProviderIds.dashscope)
      ? deriveImageBaseURL(provider)
      : null
  return createHash('sha256')
    .update(
      JSON.stringify([
        provider.id,
        provider.presetProviderId,
        provider.authType,
        resolveAiSdkProviderId(provider, endpoint.endpointType),
        resolveWireModelId(model, endpoint.endpointType),
        endpoint,
        derivedImageBaseUrl
      ])
    )
    .digest('hex')
}
