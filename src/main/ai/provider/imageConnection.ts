import { createHash } from 'node:crypto'

import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import type { NativeImageTarget } from './custom/imageTransportRegistry'
import { deriveImageBaseURL, resolveAiSdkProviderId, resolveEffectiveEndpoint, resolveWireModelId } from './endpoint'
import type { ImageExecutionTarget } from './imageExecutionTarget'

/** Normalize the native protocol target so prepare and Job handlers compute the same digest. */
export function imageProtocolDescriptorForNativeTarget(target: NativeImageTarget) {
  return {
    kind: 'custom-job' as const,
    providerId: target.providerId,
    modelDescriptor: target.modelDescriptor ?? null,
    binding: 'binding' in target ? target.binding : null
  }
}

/** Normalize the resolved execution target for identity hashing across direct and Job paths. */
export function imageProtocolDescriptorForTarget(target: Exclude<ImageExecutionTarget, { kind: 'unavailable' }>) {
  if (target.kind === 'custom' && target.scheduling === 'job') {
    return imageProtocolDescriptorForNativeTarget(target.protocol)
  }
  if (target.kind === 'custom') {
    return {
      kind: 'custom-direct' as const,
      providerId: target.providerId,
      binding: 'binding' in target ? target.binding : null
    }
  }
  return {
    kind: 'sdk' as const,
    providerId: 'providerId' in target ? target.providerId : null,
    binding: 'binding' in target ? target.binding : null,
    delegation: 'delegation' in target ? target.delegation : null
  }
}

/** Fingerprint execution identity and resolved capability/protocol; credentials are resolved afresh. */
export function imageConnectionKey(provider: Provider, model: Model, protocolDescriptor?: unknown): string {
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
        derivedImageBaseUrl,
        model.imageGeneration ?? null,
        protocolDescriptor ?? null
      ])
    )
    .digest('hex')
}
