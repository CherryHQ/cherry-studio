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

export interface CompatibleImage {
  data: Buffer
  mimeType: 'image/jpeg' | 'image/png'
}

function base64WireLength(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4
}

/** Preserve animation by skipping multi-frame inputs. Only spend the PNG budget on actual transparency. */
export async function reencodeImageToCompatibleFormat(
  bytes: Uint8Array,
  {
    maxPngWireBytes = 1.5 * 1024 * 1024,
    jpegQuality = 85,
    maxEdge
  }: {
    maxPngWireBytes?: number
    jpegQuality?: number
    maxEdge?: number
  } = {}
): Promise<CompatibleImage | null> {
  const sharp = (await import('sharp')).default
  const { hasAlpha, pages } = await sharp(bytes, { failOn: 'none', pages: -1 }).metadata()
  if ((pages ?? 1) > 1) return null

  const source = sharp(bytes, { failOn: 'none' })
  const render = () => {
    const pipeline = source.clone().rotate()
    return maxEdge ? pipeline.resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true }) : pipeline
  }
  if (hasAlpha && !(await source.stats()).isOpaque) {
    const data = await render().png({ compressionLevel: 9 }).toBuffer()
    if (base64WireLength(data.byteLength) <= maxPngWireBytes) return { data, mimeType: 'image/png' }
  }

  const jpeg = (quality: number) => render().flatten({ background: '#ffffff' }).jpeg({ quality }).toBuffer()
  const data = await jpeg(jpegQuality)
  if (maxEdge && base64WireLength(data.byteLength) > maxPngWireBytes) {
    return { data: await jpeg(60), mimeType: 'image/jpeg' }
  }
  return { data, mimeType: 'image/jpeg' }
}

export function reencodeImageSameDimensions(
  bytes: Uint8Array,
  quality = 80,
  options?: { targetWireBytes?: number }
): Promise<CompatibleImage | null> {
  return reencodeImageToCompatibleFormat(bytes, { jpegQuality: quality, maxPngWireBytes: options?.targetWireBytes })
}

export function compactHistoricalImage(
  bytes: Uint8Array,
  options?: { maxEdge?: number; targetWireBytes?: number }
): Promise<CompatibleImage | null> {
  return reencodeImageToCompatibleFormat(bytes, {
    maxEdge: options?.maxEdge ?? 1568,
    maxPngWireBytes: options?.targetWireBytes ?? 384 * 1024,
    jpegQuality: 75
  })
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
