import { crc32 } from 'node:zlib'

import UPNG from '@pdf-lib/upng'
import { fileTypeFromBuffer } from 'file-type'

/** Target square dimension for normalized entity images (avatar / logo). */
const ENTITY_IMAGE_DIMENSION = 128
/** Decode-work bound: a small file can still declare huge dimensions (bomb). */
const MAX_ENTITY_INPUT_PIXELS = 100_000_000
/** Estimate the working set before UPNG allocates any frame buffers. */
const MAX_APNG_TRANSFORM_BYTES = 256_000_000
// Tiny frames still need separate decoder records, buffers and encoder state.
const MAX_APNG_TRANSFORM_FRAMES = 4096

/** Thrown when image bytes cannot be decoded safely. */
export class ImageDecodeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImageDecodeError'
  }
}

/** Thrown when an APNG's aggregate frame expansion would exceed the decode budget. */
export class ImageDecodeBudgetError extends ImageDecodeError {
  constructor(message: string) {
    super(message)
    this.name = 'ImageDecodeBudgetError'
  }
}
/** Longest edge for model-bound images. Every vision provider downscales below this on its own
 *  (Anthropic 1568, DeepSeek ~1300-equivalent), but providers can reject oversized images.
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
  maxEdge: number = MODEL_IMAGE_MAX_EDGE,
  animation: 'first-frame' | 'preserve' = 'first-frame'
): Promise<Uint8Array | null> {
  const sharp = (await import('sharp')).default
  const probe = sharp(bytes, { failOn: 'none' })
  const metadata = await probe.metadata()
  const { width } = metadata
  // For multi-page images `height` can report the stacked total while `pageHeight` is the
  // per-frame dimension; the provider edge limits apply per frame.
  const height = metadata.pageHeight ?? metadata.height
  if (!width || !height) throw new Error('could not read image dimensions')
  if (width <= maxEdge && height <= maxEdge) return null
  // Tool results and OCR only need the first frame. Chat attachments opt into animation.
  if (animation === 'first-frame') {
    return probe.resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true }).toBuffer()
  }
  if (isApng(bytes)) return clampApng(bytes, width, height, maxEdge)
  return sharp(bytes, { failOn: 'none', animated: true })
    .rotate()
    .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
    .toBuffer()
}

type ApngInfo = {
  frameCount: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function invalidApng(message: string): never {
  throw new ImageDecodeError(`Invalid APNG: ${message}`)
}

/** Parse animation metadata from the actual frame-control records; acTL's count is attacker-controlled. */
function readApngInfo(bytes: Uint8Array, onFrame?: (offset: number, index: number) => void): ApngInfo | null {
  if (bytes.length < 8 || PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte)) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  let canvasWidth = 0
  let canvasHeight = 0
  let hasActl = false
  let frameCount = 0

  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset)
    if (length > bytes.length - offset - 12) invalidApng('truncated chunk')
    const type = String.fromCharCode(
      view.getUint8(offset + 4),
      view.getUint8(offset + 5),
      view.getUint8(offset + 6),
      view.getUint8(offset + 7)
    )
    const dataOffset = offset + 8
    if (type === 'IHDR') {
      if (length !== 13) invalidApng('invalid IHDR length')
      canvasWidth = view.getUint32(dataOffset)
      canvasHeight = view.getUint32(dataOffset + 4)
      if (!canvasWidth || !canvasHeight) invalidApng('empty canvas')
    } else if (type === 'acTL') {
      if (length !== 8) invalidApng('invalid acTL length')
      hasActl = true
    } else if (type === 'fcTL') {
      if (!hasActl || length !== 26 || !canvasWidth || !canvasHeight) invalidApng('invalid frame control record')
      const frameWidth = view.getUint32(dataOffset + 4)
      const frameHeight = view.getUint32(dataOffset + 8)
      const xOffset = view.getUint32(dataOffset + 12)
      const yOffset = view.getUint32(dataOffset + 16)
      if (!frameWidth || !frameHeight || xOffset + frameWidth > canvasWidth || yOffset + frameHeight > canvasHeight) {
        invalidApng(`frame ${frameCount + 1} exceeds the canvas bounds`)
      }
      onFrame?.(dataOffset, frameCount)
      frameCount++
    } else if (type === 'IDAT' && !hasActl) {
      return null
    }
    offset += length + 12
    if (type === 'IEND') break
  }

  if (!hasActl) return null
  if (!frameCount) invalidApng('missing frame control records')
  return { frameCount }
}

export function isApng(bytes: Uint8Array): boolean {
  return readApngInfo(bytes) !== null
}

function assertApngBudget(
  encodedBytes: number,
  width: number,
  height: number,
  outputWidth: number,
  outputHeight: number,
  frameCount: number
) {
  // UPNG.decode retains inflated scanlines, possibly including a separate default
  // image. Allow 16-bit RGBA and two bytes of scanline overhead per row.
  const scanlines = (width * 8 + 2) * height * (frameCount + 1)
  // toRGBA8 retains each snapshot alongside current, previous, empty and tile buffers.
  const canvases = width * height * 4 * (frameCount + 4)
  // Count the resized frames, encoder copies, filtered data and encoded output.
  const output = outputWidth * outputHeight * 4 * frameCount * 4
  // The source slice, IDAT and fdAT buffers and a compressed frame can coexist.
  if (encodedBytes * 4 + scanlines + canvases + output > MAX_APNG_TRANSFORM_BYTES) {
    throw new ImageDecodeBudgetError(
      `APNG decode/output expansion of ${width}x${height}+${outputWidth}x${outputHeight} across ${frameCount} frames exceeds the decode budget`
    )
  }
}

async function transformApng(
  bytes: Uint8Array,
  width: number,
  height: number,
  outputWidth: number,
  outputHeight: number,
  operation: 'resize' | 'pad'
): Promise<Uint8Array> {
  const frameOffsets: number[] = []
  const info = readApngInfo(bytes, (offset, index) => {
    if (index >= MAX_APNG_TRANSFORM_FRAMES) throw new ImageDecodeBudgetError('APNG exceeds the frame budget')
    frameOffsets.push(offset)
  })
  if (!info) invalidApng('missing animation control chunk')
  assertApngBudget(bytes.byteLength, width, height, outputWidth, outputHeight, info.frameCount)
  const source = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  const decoded = UPNG.decode(source)
  const frames = UPNG.toRGBA8(decoded)
  const sharp = (await import('sharp')).default
  const horizontal = outputWidth - width
  const vertical = outputHeight - height

  // Replace each frame in order so only one native pipeline is queued at a time.
  for (const [index, frame] of frames.entries()) {
    const pipeline = sharp(Buffer.from(frame), { raw: { width, height, channels: 4 } })
    if (operation === 'resize') {
      // Both dimensions are already scaled. Cover would crop the edges when one rounds up.
      pipeline.resize(outputWidth, outputHeight, { fit: 'fill' })
    } else {
      pipeline.extend({
        left: Math.floor(horizontal / 2),
        right: Math.ceil(horizontal / 2),
        top: Math.floor(vertical / 2),
        bottom: Math.ceil(vertical / 2),
        background: { r: 255, g: 255, b: 255, alpha: 1 }
      })
    }
    const output = await pipeline.raw().toBuffer()
    frames[index] = output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength)
  }

  const encode: (
    imgs: ArrayBuffer[],
    w: number,
    h: number,
    cnum: number,
    dels?: number[],
    tabs?: { loop?: number }
  ) => ArrayBuffer = UPNG.encode
  const output = Buffer.from(
    encode(frames, outputWidth, outputHeight, 0, [], { loop: decoded.tabs.acTL?.num_plays ?? 0 })
  )
  // UPNG writes 16-bit milliseconds. Restore each original fcTL numerator and denominator, then its CRC.
  const encoded = readApngInfo(output, (offset, index) => {
    const sourceOffset = frameOffsets[index] + 20
    output.set(bytes.subarray(sourceOffset, sourceOffset + 4), offset + 20)
    output.writeUInt32BE(crc32(output.subarray(offset - 4, offset + 26)), offset + 26)
  })
  if ((encoded?.frameCount ?? 1) !== info.frameCount) invalidApng('frame count changed during encoding')
  return output
}

/** Pad each frame before encoding so a single-canvas PNG encoder cannot flatten the animation. */
export function padApng(
  bytes: Uint8Array,
  width: number,
  height: number,
  padWidth: number,
  padHeight: number
): Promise<Uint8Array> {
  return transformApng(bytes, width, height, padWidth, padHeight, 'pad')
}

function clampApng(bytes: Uint8Array, width: number, height: number, maxEdge: number): Promise<Uint8Array> {
  const scale = maxEdge / Math.max(width, height)
  const resizedWidth = Math.max(1, Math.round(width * scale))
  const resizedHeight = Math.max(1, Math.round(height * scale))
  return transformApng(bytes, width, height, resizedWidth, resizedHeight, 'resize')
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
  if ((pages ?? 1) > 1 || isApng(bytes)) return null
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
  if ((pages ?? 1) > 1 || isApng(bytes)) return null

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
  if ((pages ?? 1) > 1 || isApng(bytes)) return null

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
