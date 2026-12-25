import UPNG from '@pdf-lib/upng'
import { fileTypeFromBuffer } from 'file-type'

/** Target square dimension for normalized entity images (avatar / logo). */
const ENTITY_IMAGE_DIMENSION = 128
/** Decode-work bound: a small file can still declare huge dimensions (bomb). */
const MAX_ENTITY_INPUT_PIXELS = 100_000_000
/** Aggregate decode budget for animated PNGs: unlike a single canvas, an APNG expands to
 *  width × height × frames RGBA buffers in memory, so the per-canvas limit is not enough.
 *  64M pixels ≈ 256 MB of retained frame data — transiently tolerable, beyond it is not. */
export const MAX_APNG_DECODE_PIXELS = 64_000_000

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
  const probe = sharp(bytes, { failOn: 'none' })
  const metadata = await probe.metadata()
  const { width } = metadata
  // For multi-page images `height` can report the stacked total while `pageHeight` is the
  // per-frame dimension; the provider edge limits apply per frame.
  const height = metadata.pageHeight ?? metadata.height
  if (!width || !height) throw new Error('could not read image dimensions')
  if (width <= maxEdge && height <= maxEdge) return null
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
function readApngInfo(bytes: Uint8Array): ApngInfo | null {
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
  width: number,
  height: number,
  outputWidth: number,
  outputHeight: number,
  frameCount: number
) {
  const pixels = (width * height + outputWidth * outputHeight) * frameCount
  if (pixels > MAX_APNG_DECODE_PIXELS) {
    throw new ImageDecodeBudgetError(
      `APNG decode/output expansion of ${width}x${height}+${outputWidth}x${outputHeight} across ${frameCount} frames exceeds the decode budget`
    )
  }
}

/** Decode an APNG to raw frames, refusing expansion beyond the aggregate pixel budget. */
function decodeApngWithinBudget(
  bytes: Uint8Array,
  width: number,
  height: number,
  outputWidth: number,
  outputHeight: number
) {
  const info = readApngInfo(bytes)
  if (!info) invalidApng('missing animation control chunk')
  assertApngBudget(width, height, outputWidth, outputHeight, info.frameCount)
  const source = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  const decoded = UPNG.decode(source)
  return { decoded, frames: UPNG.toRGBA8(decoded) }
}

/** APNG frame delays are stored as a 16-bit numerator over the millisecond denominator; longer delays wrap. */
const MAX_APNG_FRAME_DELAY = 65_535

function encodeApng(frames: ArrayBuffer[], width: number, height: number, delays: number[], loop: number): Uint8Array {
  const encode: (
    imgs: ArrayBuffer[],
    w: number,
    h: number,
    cnum: number,
    dels?: number[],
    tabs?: { loop?: number }
  ) => ArrayBuffer = UPNG.encode
  return Buffer.from(
    encode(
      frames,
      width,
      height,
      0,
      delays.map((delay) => Math.min(delay, MAX_APNG_FRAME_DELAY)),
      { loop }
    )
  )
}

/**
 * Pad an APNG to the target dimensions with a white background, preserving every frame.
 * Padding each frame before re-encoding keeps the animation intact, where encoding the
 * padded single canvas would silently flatten it to a static PNG.
 */
export async function padApng(
  bytes: Uint8Array,
  width: number,
  height: number,
  padWidth: number,
  padHeight: number
): Promise<Uint8Array> {
  const sharp = (await import('sharp')).default
  const { decoded, frames } = decodeApngWithinBudget(bytes, width, height, padWidth, padHeight)
  const horizontal = padWidth - width
  const vertical = padHeight - height
  const padded = await Promise.all(
    frames.map(async (frame) => {
      const output = await sharp(Buffer.from(frame), { raw: { width, height, channels: 4 } })
        .extend({
          left: Math.floor(horizontal / 2),
          right: Math.ceil(horizontal / 2),
          top: Math.floor(vertical / 2),
          bottom: Math.ceil(vertical / 2),
          background: { r: 255, g: 255, b: 255, alpha: 1 }
        })
        .raw()
        .toBuffer()
      return output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength)
    })
  )
  return encodeApng(
    padded,
    padWidth,
    padHeight,
    decoded.frames.map((frame) => frame.delay),
    decoded.tabs.acTL?.num_plays ?? 0
  )
}

async function clampApng(bytes: Uint8Array, width: number, height: number, maxEdge: number): Promise<Uint8Array> {
  const sharp = (await import('sharp')).default
  const scale = maxEdge / Math.max(width, height)
  const resizedWidth = Math.max(1, Math.round(width * scale))
  const resizedHeight = Math.max(1, Math.round(height * scale))
  const { decoded, frames } = decodeApngWithinBudget(bytes, width, height, resizedWidth, resizedHeight)
  const resized = await Promise.all(
    frames.map(async (frame) => {
      const output = await sharp(Buffer.from(frame), { raw: { width, height, channels: 4 } })
        .resize(resizedWidth, resizedHeight)
        .raw()
        .toBuffer()
      return output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength)
    })
  )
  return encodeApng(
    resized,
    resizedWidth,
    resizedHeight,
    decoded.frames.map((frame) => frame.delay),
    decoded.tabs.acTL?.num_plays ?? 0
  )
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
