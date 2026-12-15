import { fileTypeFromBuffer } from 'file-type'

/** Target square dimension for normalized entity images (avatar / logo). */
const ENTITY_IMAGE_DIMENSION = 128
/** Decode-work bound: a small file can still declare huge dimensions (bomb). */
const MAX_ENTITY_INPUT_PIXELS = 100_000_000
/** Longest edge for model-bound images. Every vision provider downscales below this on its own
 *  (Anthropic 1568, DeepSeek ~1300-equivalent), but an 8192+ edge is a hard provider reject.
 *  ponytail: one constant for all providers; make it a `Model` field if one ever needs more. */
export const MODEL_IMAGE_MAX_EDGE = 2000
/** Single-image byte cap. Providers reject a turn when one image exceeds it
 *  (observed: `Image at index N exceeds the single image size limit of 10485760 bytes`).
 *  ponytail: one constant for all providers; make it a `Model` field if one ever needs more. */
export const MODEL_IMAGE_MAX_BYTES = 10_485_760
/** Decode-work bound for model-bound resizes: a small file can still declare huge dimensions (bomb). */
const MAX_MODEL_INPUT_PIXELS = 100_000_000
/** Floor for byte-budget downscales. 256² random pixels cannot approach the byte cap,
 *  so reaching it still over-budget means the input is pathological. */
const MIN_BYTE_BUDGET_EDGE = 256

/**
 * Normalize arbitrary image bytes to a 128×128 cover-cropped WebP buffer — the
 * canonical on-disk form for entity images (user avatar, provider / mini-app
 * logo). Shared by the live set-image IpcApi commands and the v1→v2 migration so
 * both paths produce an identical format. Throws on undecodable input (caller
 * decides how to react).
 */
export async function transcodeToEntityWebp(bytes: Uint8Array): Promise<Buffer> {
  // Delayed loading: a static import would map sharp's multi-MB libvips native library at boot.
  const sharp = (await import('sharp')).default
  // Only the first frame of an animated GIF is used — fine for a 128² entity image.
  // `failOn: 'none'` keeps slightly-malformed user images (truncated chunk, bad CRC) decodable;
  // sharp's default rejects them on a libvips warning, which varies by platform.
  return sharp(bytes, { limitInputPixels: MAX_ENTITY_INPUT_PIXELS, failOn: 'none' })
    .resize(ENTITY_IMAGE_DIMENSION, ENTITY_IMAGE_DIMENSION, { fit: 'cover' })
    .webp()
    .toBuffer()
}

/**
 * Re-encode image bytes to PNG, passing them through untouched when they already are one — for
 * consumers that only decode PNG. Throws on input sharp cannot decode (BMP, or non-image bytes).
 */
export async function transcodeToPng(bytes: Uint8Array): Promise<Uint8Array> {
  if ((await fileTypeFromBuffer(bytes))?.mime === 'image/png') {
    return bytes
  }

  const sharp = (await import('sharp')).default
  return sharp(bytes).png().toBuffer()
}

/**
 * Shrink an image so neither edge exceeds the model-bound cap, preserving its format. Only the
 * header is read to decide, so in-bounds input is never decoded or re-encoded.
 * @returns resized bytes, or `null` when the image already fits. Throws on undecodable input.
 */
export async function clampImageForModel(
  bytes: Uint8Array,
  maxEdge: number = MODEL_IMAGE_MAX_EDGE
): Promise<Uint8Array | null> {
  const sharp = (await import('sharp')).default
  const image = sharp(bytes, { failOn: 'none' })
  const { width, height } = await image.metadata()
  if (!width || !height) throw new Error('could not read image dimensions')
  if (width <= maxEdge && height <= maxEdge) return null
  return image.resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true }).toBuffer()
}

/** Thrown when an image still exceeds the per-image byte cap after downscaling to the floor. */
export class ImageByteBudgetExceededError extends Error {
  readonly originalBytes: number
  readonly maxBytes: number
  constructor(originalBytes: number, maxBytes: number = MODEL_IMAGE_MAX_BYTES) {
    super(`Image exceeds the per-image byte limit (${originalBytes} > ${maxBytes} bytes)`)
    this.name = 'ImageByteBudgetExceededError'
    this.originalBytes = originalBytes
    this.maxBytes = maxBytes
  }
}

/**
 * Shrink an image until both the model-bound edge cap and the per-image byte
 * cap hold, preserving format and (for GIF/WebP) animation. Returns resized
 * bytes, or `null` when the input already satisfies both. Throws
 * {@link ImageByteBudgetExceededError} when the floor still exceeds the cap,
 * and throws on undecodable input (caller decides how to degrade).
 */
export async function clampImageToByteBudget(
  bytes: Uint8Array,
  maxBytes: number = MODEL_IMAGE_MAX_BYTES,
  maxEdge: number = MODEL_IMAGE_MAX_EDGE
): Promise<Uint8Array | null> {
  const sharp = (await import('sharp')).default
  const probe = await sharp(bytes, {
    failOn: 'none',
    limitInputPixels: MAX_MODEL_INPUT_PIXELS,
    animated: true
  }).metadata()
  const width = probe.width
  const height = probe.pageHeight ?? probe.height
  if (!width || !height) throw new Error('could not read image dimensions')
  const animated = (probe.pages ?? 1) > 1
  const fitsEdge = width <= maxEdge && height <= maxEdge
  if (bytes.length <= maxBytes && fitsEdge) return null
  if (bytes.length <= maxBytes && !animated) {
    // Fast path for still images: only an oversized edge still needs work.
    // Reuse the edge clamp so the dimension contract stays in one place.
    return clampImageForModel(bytes, maxEdge)
  }

  let targetEdge = Math.min(Math.max(width, height), maxEdge)
  // Resize from the original each pass to avoid compounding quality loss.
  for (let attempt = 0; attempt < 8; attempt++) {
    const resized = await sharp(bytes, {
      failOn: 'none',
      limitInputPixels: MAX_MODEL_INPUT_PIXELS,
      animated
    })
      .resize(targetEdge, targetEdge, { fit: 'inside', withoutEnlargement: true })
      .toBuffer()
    if (resized.length <= maxBytes) return resized
    if (targetEdge <= MIN_BYTE_BUDGET_EDGE) {
      throw new ImageByteBudgetExceededError(bytes.length, maxBytes)
    }
    targetEdge = Math.max(MIN_BYTE_BUDGET_EDGE, Math.floor(targetEdge * 0.8))
  }
  const finalBytes = await sharp(bytes, {
    failOn: 'none',
    limitInputPixels: MAX_MODEL_INPUT_PIXELS,
    animated
  })
    .resize(targetEdge, targetEdge, { fit: 'inside', withoutEnlargement: true })
    .toBuffer()
  if (finalBytes.length <= maxBytes) return finalBytes
  throw new ImageByteBudgetExceededError(bytes.length, maxBytes)
}

/**
 * Re-encode image bytes as JPEG at the same displayed dimensions, flattening any alpha onto white.
 * Keeping the geometry leaves coordinates read off a screenshot valid. EXIF orientation is applied to
 * the pixels, because the output carries no metadata. Throws on undecodable input.
 */
export async function reencodeAsJpeg(bytes: Uint8Array, quality = 80): Promise<Buffer> {
  const sharp = (await import('sharp')).default
  return sharp(bytes, { failOn: 'none' }).rotate().flatten({ background: '#ffffff' }).jpeg({ quality }).toBuffer()
}

/**
 * Re-encode static image bytes at the same pixel dimensions, choosing WebP for images with an alpha
 * channel and flattened JPEG otherwise. Returns `null` for animated multi-frame images so animations
 * pass through intact. Throws on undecodable input.
 */
export async function reencodeImageSameDimensions(
  bytes: Uint8Array,
  quality = 80
): Promise<{ data: Buffer; mimeType: 'image/jpeg' | 'image/webp' } | null> {
  const sharp = (await import('sharp')).default
  const { hasAlpha, pages } = await sharp(bytes, { failOn: 'none', pages: -1 }).metadata()
  if ((pages ?? 1) > 1) return null
  if (hasAlpha) {
    const data = await sharp(bytes, { failOn: 'none' }).rotate().webp({ quality }).toBuffer()
    return { data, mimeType: 'image/webp' }
  }
  const data = await sharp(bytes, { failOn: 'none' })
    .rotate()
    .flatten({ background: '#ffffff' })
    .jpeg({ quality })
    .toBuffer()
  return { data, mimeType: 'image/jpeg' }
}

function base64WireLength(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4
}

/**
 * Downscale a static historical image inside `maxEdge` and re-encode via alpha-aware quality ladder
 * (`75 -> 60`) targeting at most `targetWireBytes` base64 length. Returns `null` for animated
 * multi-frame images so animations pass through intact. Throws on undecodable input.
 */
export async function compactHistoricalImage(
  bytes: Uint8Array,
  options?: { maxEdge?: number; targetWireBytes?: number }
): Promise<{ data: Buffer; mimeType: 'image/jpeg' | 'image/webp' } | null> {
  const maxEdge = options?.maxEdge ?? 1568
  const targetWireBytes = options?.targetWireBytes ?? 384 * 1024
  const sharp = (await import('sharp')).default
  const { hasAlpha, pages } = await sharp(bytes, { failOn: 'none', pages: -1 }).metadata()
  if ((pages ?? 1) > 1) return null

  const renderAt = (quality: number) => {
    const pipeline = sharp(bytes, { failOn: 'none' })
      .rotate()
      .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
    return hasAlpha
      ? pipeline.webp({ quality }).toBuffer()
      : pipeline.flatten({ background: '#ffffff' }).jpeg({ quality }).toBuffer()
  }

  const mimeType: 'image/jpeg' | 'image/webp' = hasAlpha ? 'image/webp' : 'image/jpeg'
  const q75 = await renderAt(75)
  if (base64WireLength(q75.byteLength) <= targetWireBytes) {
    return { data: q75, mimeType }
  }
  return { data: await renderAt(60), mimeType }
}

/**
 * Crop a region out of PNG bytes, in the source image's own pixel space.
 * Used to hand the OCR engine just the selected region instead of a full display.
 * Rejects a region reaching past the image rather than silently shrinking it, so a
 * caller's coordinate bug surfaces instead of producing a quietly wrong crop.
 */
export async function cropPng(
  bytes: Uint8Array,
  region: { x: number; y: number; width: number; height: number }
): Promise<Uint8Array> {
  const sharp = (await import('sharp')).default
  return sharp(bytes)
    .extract({ left: region.x, top: region.y, width: region.width, height: region.height })
    .png()
    .toBuffer()
}
