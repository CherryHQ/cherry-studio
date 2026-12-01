import type { ImageGenerationSupport } from '../schemas/model'
import { resolveImageCapability } from '../utils/imageCapabilities'

type Variant = 'generate' | 'edit'

export function imageVariant(support: ImageGenerationSupport | null | undefined, variant: Variant) {
  const withImages = variant === 'edit'
  const resolution = resolveImageCapability(support ?? undefined, 'generate', withImages)
  if (resolution.kind !== 'supported') return undefined
  const { inputs, protocol, supports } = resolution.capability
  const { min, max } = inputs.images
  if (withImages ? max.kind === 'known' && max.value === 0 : min > 0) return undefined
  const vendorTransport =
    protocol?.kind === 'custom' ? { endpoint: protocol.endpoint, isSync: protocol.isSync } : undefined
  return {
    supports,
    ...(vendorTransport && { vendorTransport }),
    maxInputImages: max.kind === 'known' ? max.value : undefined
  }
}

export function imageVariants(support: ImageGenerationSupport | null | undefined) {
  return (['generate', 'edit'] as const).filter((variant) => imageVariant(support, variant))
}
