import type { ImageGenerationSupport } from '@cherrystudio/provider-registry'

export type PaintingModelSupport = ImageGenerationSupport & {
  inputCapabilities?: { files?: boolean }
}

export function supportsImageInputs(support: PaintingModelSupport | null | undefined, acceptsImages = false): boolean {
  return (
    support?.inputCapabilities?.files ??
    Boolean(acceptsImages || support?.modes.edit || (support?.modes.generate?.maxInputImages ?? 0) > 0)
  )
}

export function validateImageInputs(
  imageIds: readonly string[],
  support: PaintingModelSupport | null,
  acceptsImages?: boolean
): boolean {
  return !imageIds.length || supportsImageInputs(support, acceptsImages)
}
