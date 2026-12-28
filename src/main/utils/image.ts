import { fileTypeFromBuffer } from 'file-type'
import type {
  MainModule,
  heif_image as HeifImage,
  heif_image_handle as HeifImageHandle
} from 'libheif-js/libheif-wasm/libheif.js'

import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'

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

const FIT_WIRE_BUDGET_LADDER: ReadonlyArray<{ maxEdge: number; quality: number }> = [
  { maxEdge: 2048, quality: 75 },
  { maxEdge: 1568, quality: 75 },
  { maxEdge: 1568, quality: 60 },
  { maxEdge: 1280, quality: 60 },
  { maxEdge: 1024, quality: 60 },
  { maxEdge: 1024, quality: 50 },
  { maxEdge: 768, quality: 50 },
  { maxEdge: 512, quality: 45 }
]

/**
 * Deterministically steps down dimensions and quality until a static image fits `targetWireBytes`
 * (measured as base64 wire length), skipping duplicate effective `(Math.min(maxEdge, sourceMaxEdge), quality)`
 * rungs for smaller source images. Returns the smallest rendered candidate when no rung reaches
 * `targetWireBytes` so the caller can decide whether to keep or omit it, or `null` for animated
 * multi-frame images. Throws on undecodable input.
 */
export async function fitImageToWireBudget(
  bytes: Uint8Array,
  targetWireBytes: number
): Promise<{ data: Buffer; mimeType: 'image/jpeg' | 'image/webp' } | null> {
  const sharp = (await import('sharp')).default
  const { width, height, hasAlpha, pages } = await sharp(bytes, { failOn: 'none', pages: -1 }).metadata()
  if ((pages ?? 1) > 1) return null

  const sourceMaxEdge = width && height ? Math.max(width, height) : undefined
  const mimeType: 'image/jpeg' | 'image/webp' = hasAlpha ? 'image/webp' : 'image/jpeg'
  let smallest: Buffer | undefined
  let lastEffectiveMaxEdge: number | undefined
  let lastQuality: number | undefined

  for (const { maxEdge, quality } of FIT_WIRE_BUDGET_LADDER) {
    const effectiveMaxEdge = sourceMaxEdge !== undefined ? Math.min(maxEdge, sourceMaxEdge) : maxEdge
    if (effectiveMaxEdge === lastEffectiveMaxEdge && quality === lastQuality) continue
    lastEffectiveMaxEdge = effectiveMaxEdge
    lastQuality = quality

    const pipeline = sharp(bytes, { failOn: 'none' })
      .rotate()
      .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
    const rendered = hasAlpha
      ? await pipeline.webp({ quality }).toBuffer()
      : await pipeline.flatten({ background: '#ffffff' }).jpeg({ quality }).toBuffer()
    if (!smallest || rendered.byteLength < smallest.byteLength) {
      smallest = rendered
    }
    if (base64WireLength(rendered.byteLength) <= targetWireBytes) {
      return { data: rendered, mimeType }
    }
  }

  return smallest ? { data: smallest, mimeType } : null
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

export interface HeifPng {
  content: Uint8Array
  mediaType: 'image/png'
  width: number
  height: number
}

export const HEIF_MAX_BYTES = 64 * 1024 * 1024
/** Cap PNG rendition pixel budget (4096×3072) so 48 MP HEIF photos encode well under HEIF_MAX_BYTES. */
const HEIF_PNG_MAX_PIXELS = 12_582_912
const HEIF_PNG_MAX_RETRY_ATTEMPTS = 3

export function validateHeifDimensions(width: number, height: number): void {
  if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 16384)) {
    throw new IpcError(fileErrorCodes.HEIF_TOO_LARGE, 'HEIF dimensions exceed the limit', { limit: 'dimensions' })
  }
  if (width * height > 50_000_000) {
    throw new IpcError(fileErrorCodes.HEIF_TOO_LARGE, 'HEIF pixel count exceeds the limit', { limit: 'pixels' })
  }
}

/** Decode only the primary image; libheif's display decode applies container transforms. */
export async function transcodeHeifToPng(content: Uint8Array, signal?: AbortSignal): Promise<HeifPng> {
  signal?.throwIfAborted()
  if (content.byteLength > HEIF_MAX_BYTES) {
    throw new IpcError(fileErrorCodes.HEIF_TOO_LARGE, 'HEIF input exceeds the limit', { limit: 'input_bytes' })
  }
  const type = await fileTypeFromBuffer(content).catch(() => undefined)
  if (!type || !['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence'].includes(type.mime)) {
    throw new IpcError(fileErrorCodes.HEIF_INVALID)
  }
  let heif: MainModule
  try {
    const { default: factory } = await import('libheif-js/libheif-wasm/libheif-bundle.mjs')
    heif = await factory()
  } catch {
    throw new IpcError(fileErrorCodes.HEIF_UNAVAILABLE)
  }
  const context = heif.heif_context_alloc()
  let handle: HeifImageHandle | undefined
  let image: HeifImage | undefined
  try {
    signal?.throwIfAborted()
    if (heif.heif_context_read_from_memory(context, content).code.value !== 0) {
      throw new IpcError(fileErrorCodes.HEIF_INVALID)
    }
    const primary = heif.heif_context_get_primary_image_handle(context)
    if (
      primary?.code &&
      primary.subcode?.value !== heif.heif_suberror_code.heif_suberror_No_or_invalid_primary_item.value
    ) {
      throw new IpcError(fileErrorCodes.HEIF_INVALID)
    }
    handle = primary
    if (!handle || 'code' in handle) {
      const ids = heif.heif_context_get_list_of_top_level_image_IDs(context)
      handle = ids?.length ? heif.heif_context_get_image_handle(context, ids[0]) : undefined
    }
    if (!handle || 'code' in handle) throw new IpcError(fileErrorCodes.HEIF_INVALID)
    validateHeifDimensions(heif.heif_image_handle_get_width(handle), heif.heif_image_handle_get_height(handle))
    const decoded = heif.heif_js_decode_image2(
      handle,
      heif.heif_colorspace.heif_colorspace_RGB,
      heif.heif_chroma.heif_chroma_interleaved_RGBA
    )
    image = decoded?.image
    signal?.throwIfAborted()
    if (!image || decoded.code) throw new IpcError(fileErrorCodes.HEIF_INVALID)
    const channel = decoded.channels.find((c: { id: unknown }) => c.id === heif.heif_channel.heif_channel_interleaved)
    if (!channel) throw new IpcError(fileErrorCodes.HEIF_INVALID)
    const { width, height, stride } = channel
    validateHeifDimensions(width, height)
    if (stride < width * 4 || channel.data.byteLength < stride * height) throw new IpcError(fileErrorCodes.HEIF_INVALID)
    const rgba = new Uint8Array(width * height * 4)
    for (let y = 0; y < height; y++) rgba.set(channel.data.subarray(y * stride, y * stride + width * 4), y * width * 4)
    const sharp = (await import('sharp')).default
    let targetWidth = width
    let targetHeight = height
    if (width * height > HEIF_PNG_MAX_PIXELS) {
      const scale = Math.sqrt(HEIF_PNG_MAX_PIXELS / (width * height))
      targetWidth = Math.max(1, Math.round(width * scale))
      targetHeight = Math.max(1, Math.round(height * scale))
    }
    const encodePng = async (w: number, h: number) => {
      let pipeline = sharp(rgba, { raw: { width, height, channels: 4 } })
      if (w !== width || h !== height) {
        pipeline = pipeline.resize(w, h, { fit: 'inside', withoutEnlargement: true })
      }
      return pipeline.png().toBuffer({ resolveWithObject: true })
    }
    let encoded = await encodePng(targetWidth, targetHeight)
    signal?.throwIfAborted()
    for (
      let attempt = 0;
      attempt < HEIF_PNG_MAX_RETRY_ATTEMPTS && encoded.data.byteLength > HEIF_MAX_BYTES;
      attempt++
    ) {
      const shrink = Math.min(0.8, Math.sqrt((HEIF_MAX_BYTES * 0.85) / encoded.data.byteLength))
      const nextWidth = Math.max(1, Math.floor(encoded.info.width * shrink))
      const nextHeight = Math.max(1, Math.floor(encoded.info.height * shrink))
      if (nextWidth >= encoded.info.width && nextHeight >= encoded.info.height) break
      encoded = await encodePng(nextWidth, nextHeight)
      signal?.throwIfAborted()
    }
    if (encoded.data.byteLength > HEIF_MAX_BYTES) {
      throw new IpcError(fileErrorCodes.HEIF_TOO_LARGE, 'HEIF output exceeds the limit', { limit: 'output_bytes' })
    }
    return {
      content: encoded.data,
      mediaType: 'image/png',
      width: encoded.info.width,
      height: encoded.info.height
    }
  } catch (error) {
    if (signal?.aborted || error instanceof IpcError) throw error
    throw new IpcError(fileErrorCodes.HEIF_INVALID)
  } finally {
    if (image) heif.heif_image_release(image)
    if (handle && !('code' in handle)) heif.heif_image_handle_release(handle)
    heif.heif_context_free(context)
  }
}
