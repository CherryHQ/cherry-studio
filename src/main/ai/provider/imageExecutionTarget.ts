import type { ImageCapabilityResolution } from '@cherrystudio/provider-registry'
import type { ImageOperation, Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { matchesPreset } from '@shared/utils/provider'

import type { AppProviderId } from '../types'
import {
  type AihubmixCustomImageBinding,
  type AihubmixSdkImageBinding,
  resolveAihubmixImageBinding
} from './custom/aihubmix/aihubmixImageBinding'
import { type DmxapiImageBinding, resolveDmxapiImageBinding } from './custom/dmxapi/dmxapiImageRouting'
import { imageTransportDescriptorFor } from './custom/imageTransport'
import { type NativeImageTarget, resolveNativeImageTarget } from './custom/imageTransportRegistry'
import { resolveAiSdkProviderId, type ResolvedEndpoint, resolveEffectiveEndpoint, resolveWireModelId } from './endpoint'
import { imageConnectionKey, imageProtocolDescriptorForTarget } from './imageConnection'

interface ImageExecutionIdentity {
  providerInstanceId: Provider['id']
  modelId: string
  endpoint: ResolvedEndpoint
  sdkProviderId: AppProviderId
  connectionKey: string
}

export type ImageExecutionTarget = ImageExecutionIdentity &
  (
    | { kind: 'custom'; scheduling: 'job'; protocol: NativeImageTarget }
    | { kind: 'custom'; scheduling: 'direct'; providerId: 'aihubmix'; binding: AihubmixCustomImageBinding }
    | { kind: 'sdk'; scheduling: 'direct'; providerId: 'aihubmix'; binding: AihubmixSdkImageBinding }
    | { kind: 'sdk'; scheduling: 'direct'; providerId: 'dmxapi'; binding: Extract<DmxapiImageBinding, { kind: 'sdk' }> }
    | { kind: 'custom'; scheduling: 'direct'; providerId: 'silicon' | 'ollama' | 'ovms' }
    | { kind: 'sdk'; scheduling: 'direct'; providerId: 'doubao' | 'minimax' | 'silicon' }
    | { kind: 'sdk'; scheduling: 'direct'; delegation: 'configured-provider' }
    | { kind: 'unavailable'; message: string }
  )

/** Bind custom protocols explicitly; standard SDK delegates retain their configured endpoint. */
export function resolveImageExecutionTarget(
  provider: Provider,
  model: Model,
  operation: ImageOperation,
  capability: Exclude<ImageCapabilityResolution, { kind: 'unsupported' }>
): ImageExecutionTarget {
  const endpoint = resolveEffectiveEndpoint(provider, model)
  const modelId = resolveWireModelId(model, endpoint.endpointType)
  const sdkProviderId = resolveAiSdkProviderId(provider, endpoint.endpointType)
  const baseIdentity = {
    providerInstanceId: provider.id,
    modelId,
    endpoint,
    sdkProviderId
  }
  const withConnectionKey = (
    resolved: Exclude<ImageExecutionTarget, { kind: 'unavailable' }> extends infer T
      ? T extends unknown
        ? Omit<T, keyof ImageExecutionIdentity>
        : never
      : never
  ): ImageExecutionTarget => {
    const partial = { ...baseIdentity, connectionKey: '', ...resolved }
    return {
      ...partial,
      connectionKey: imageConnectionKey(provider, model, imageProtocolDescriptorForTarget(partial))
    }
  }
  const unavailable = (resolution: { kind: 'unavailable'; message: string }): ImageExecutionTarget => ({
    ...baseIdentity,
    connectionKey: imageConnectionKey(provider, model),
    ...resolution
  })

  const descriptor = imageTransportDescriptorFor(modelId, capability)
  if (sdkProviderId === 'aihubmix' || (provider.presetProviderId ?? provider.id) === 'aihubmix') {
    const requiresImages = capability.kind === 'supported' && capability.capability.inputs.images.min > 0
    const resolution = resolveAihubmixImageBinding(modelId, operation, descriptor, requiresImages)
    if (resolution.kind === 'unavailable') return unavailable(resolution)
    return withConnectionKey({ ...resolution, scheduling: 'direct', providerId: 'aihubmix' })
  }
  for (const providerId of ['silicon', 'ollama', 'ovms'] as const) {
    if (sdkProviderId === providerId) return withConnectionKey({ kind: 'custom', scheduling: 'direct', providerId })
  }
  // Compatible Silicon connections keep their existing SDK-side input materialization.
  for (const providerId of ['doubao', 'minimax', 'silicon'] as const) {
    if (
      sdkProviderId === providerId ||
      (sdkProviderId === 'openai-compatible' && matchesPreset(provider, providerId))
    ) {
      return withConnectionKey({ kind: 'sdk', scheduling: 'direct', providerId })
    }
  }
  if (sdkProviderId === 'dmxapi' || (provider.presetProviderId ?? provider.id) === 'dmxapi') {
    const binding = resolveDmxapiImageBinding(modelId)
    if (binding.kind === 'sdk') {
      return withConnectionKey({ kind: 'sdk', scheduling: 'direct', providerId: 'dmxapi', binding })
    }
    return withConnectionKey({
      kind: 'custom',
      scheduling: 'job',
      protocol: {
        providerId: 'dmxapi',
        binding: binding.binding,
        modelDescriptor: descriptor
      }
    })
  }
  const resolution = resolveNativeImageTarget(provider.presetProviderId ?? provider.id, modelId, descriptor)
  switch (resolution.kind) {
    case 'custom':
      return withConnectionKey({ kind: 'custom', scheduling: 'job', protocol: resolution.target })
    case 'unavailable':
      return unavailable(resolution)
    case 'adapter':
      return withConnectionKey({ kind: 'sdk', scheduling: 'direct', delegation: 'configured-provider' })
  }
}
