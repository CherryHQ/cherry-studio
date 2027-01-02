// Keep painting reference inputs on broadly accepted image formats instead of widening to HEIC/TIFF/ICO.
export const PAINTING_IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp']

const PAINTING_IMAGE_EXT_SET: ReadonlySet<string> = new Set(PAINTING_IMAGE_EXTS)

/** True when a file extension (with or without leading dot) is accepted as a painting input image. */
export function isPaintingImageExt(ext: string | null | undefined): boolean {
  if (!ext) return false
  const normalized = ext.trim().toLowerCase()
  if (!normalized || normalized === '.') return false
  return PAINTING_IMAGE_EXT_SET.has(normalized.startsWith('.') ? normalized : `.${normalized}`)
}
