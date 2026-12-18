import { fileTypeFromBuffer } from 'file-type'

/** Target square dimension for normalized entity images (avatar / logo). */
const ENTITY_IMAGE_DIMENSION = 128
/** Decode-work bound: a small file can still declare huge dimensions (bomb). */
const MAX_ENTITY_INPUT_PIXELS = 100_000_000
/** Longest edge for model-bound images. Every vision provider downscales below this on its own
 *  (Anthropic 1568, DeepSeek ~1300-equivalent), but an 8192+ edge is a hard provider reject.
 *  ponytail: one constant for all providers; make it a `Model` field if one ever needs more. */
const MODEL_IMAGE_MAX_EDGE = 2000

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

/**
 * Re-encode image bytes as JPEG at the same displayed dimensions, flattening any alpha onto white.
 * Keeping the geometry leaves coordinates read off a screenshot valid. EXIF orientation is applied to
 * the pixels, because the output carries no metadata. Throws on undecodable input.
 */
export async function reencodeAsJpeg(bytes: Uint8Array, quality = 80): Promise<Buffer> {
  const sharp = (await import('sharp')).default
  return sharp(bytes, { failOn: 'none' }).rotate().flatten({ background: '#ffffff' }).jpeg({ quality }).toBuffer()
}

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')

/** Sharp reports only the default PNG image, even with animated decoding enabled. */
export function isAnimatedPng(bytes: Uint8Array): boolean {
  if (!PNG_SIGNATURE.equals(bytes.subarray(0, 8))) return false

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let singleFrame = false
  let defaultIsFrame = false
  for (let offset = 8; offset + 12 <= bytes.byteLength;) {
    const length = view.getUint32(offset)
    if (length > 0x7fffffff || length > bytes.byteLength - offset - 12) return false
    const type = view.getUint32(offset + 4)
    if (type === 0x6163544c && length === 8) {
      // acTL
      const frames = view.getUint32(offset + 8)
      if (frames > 1) return true
      singleFrame = frames === 1
    } else if (type === 0x6663544c) {
      // fcTL
      defaultIsFrame = true
    } else if (type === 0x49444154) {
      // IDAT
      // Without an earlier fcTL, IDAT is a fallback and the animation lives in fdAT.
      return singleFrame && !defaultIsFrame
    } else if (type === 0x49454e44) {
      // IEND
      return false
    }
    offset += 12 + length
  }
  return false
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
  if ((pages ?? 1) > 1 || isAnimatedPng(bytes)) return null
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
  if ((pages ?? 1) > 1 || isAnimatedPng(bytes)) return null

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
