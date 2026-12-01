import { IMAGE_PARAM_CATALOG_KEYS } from '../schemas/imageParamCatalog'
import type {
  ImageCapability,
  ImageCapabilityDelta,
  ImageGenerationSupport,
  ImageGenerationOverride
} from '../schemas/model'

export interface ImageGenerationVariant {
  supports: ImageCapability['supports']
  maxInputImages?: number
  vendorTransport?: Pick<Extract<ImageCapability['protocol'], { kind: 'custom' }>, 'endpoint'> & { isSync?: boolean }
  requirePrompt?: boolean
}

function capability(variant: ImageGenerationVariant, withImages: boolean): ImageCapability {
  return {
    supports: variant.supports,
    inputs: {
      images: {
        min: withImages ? 1 : 0,
        max: withImages
          ? variant.maxInputImages === undefined
            ? { kind: 'unknown' }
            : { kind: 'known', value: variant.maxInputImages }
          : { kind: 'known', value: 0 }
      },
      prompt: variant.requirePrompt === false ? 'optional' : 'required',
      mask: 'unknown',
      mediaTypes: { kind: 'unknown' }
    },
    protocol: variant.vendorTransport && {
      kind: 'custom',
      endpoint: variant.vendorTransport.endpoint,
      isSync: variant.vendorTransport.isSync === true
    }
  }
}

function replace(cap: ImageCapability, previous: ImageCapability['supports']): ImageCapabilityDelta {
  const supports: NonNullable<ImageCapabilityDelta['supports']> = { ...cap.supports }
  for (const key of IMAGE_PARAM_CATALOG_KEYS) {
    if (previous[key] && !cap.supports[key]) supports[key] = null
  }
  return { ...cap, supports, protocol: cap.protocol ?? null }
}

type Variants =
  | { generate: ImageGenerationVariant; edit?: ImageGenerationVariant }
  | { generate?: never; edit: ImageGenerationVariant }

export function defineImageGeneration(variants: Variants): ImageGenerationSupport {
  if (!variants.generate) return capability(variants.edit, true)
  const base = capability(variants.generate, false)
  return variants.edit ? { ...base, withImages: replace(capability(variants.edit, true), base.supports) } : base
}

export function replaceImageGeneration(variants: Variants): ImageGenerationOverride {
  const full = defineImageGeneration(variants)
  const replaceSupport = (delta: ImageCapabilityDelta) => ({
    ...delta,
    supports: Object.fromEntries(IMAGE_PARAM_CATALOG_KEYS.map((key) => [key, delta.supports?.[key] ?? null])),
    protocol: delta.protocol ?? null
  })
  return {
    ...replaceSupport(full),
    withImages: full.withImages ? replaceSupport(full.withImages) : null
  }
}
