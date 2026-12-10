import type { ParamValues } from '@cherrystudio/provider-registry'

import { nativeBindingFor } from '../../wire/imageSize'

/** The structured fields + leftover vendor bag split out of a canonical `paramValues` bag. */
export interface SplitImageParams {
  /** Binding-mapped structured fields typed from the catalog (`ParamValues`) plus `n`. */
  readonly structured: ParamValues & { n?: number }
  /** Non-binding canonical keys (`cfg`, `addWatermark`, `modelDescriptor`, ...). */
  readonly vendorBag: Record<string, unknown>
}

/**
 * Partition a canonical `paramValues` bag into the structured fields the AI SDK
 * call consumes (`AI_SDK_NATIVE_BINDINGS`) vs the leftover vendor bag the
 * WireProfile engine (`buildVendorProviderOptions`) forwards.
 */
export function splitParamValues(paramValues: Record<string, unknown>): SplitImageParams {
  const structured: Record<string, unknown> = {}
  const vendorBag: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(paramValues)) {
    if (value === undefined || value === '' || value === null) continue
    const binding = nativeBindingFor(key)
    if (binding) {
      const mapped = binding.map ? binding.map(value) : value
      if (mapped !== undefined && mapped !== null && mapped !== '') structured[binding.option] = mapped
    } else {
      vendorBag[key] = value
    }
  }
  return { structured, vendorBag }
}

export function buildGeminiGenerateImageParams(): Record<string, any> {
  return {
    responseModalities: ['TEXT', 'IMAGE']
  }
}
