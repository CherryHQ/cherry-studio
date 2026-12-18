/**
 * Main-process file reader for AI message parts.
 *
 * Cherry's v2 messages reference file bytes by either:
 *   - `providerMetadata.cherry.fileEntryId` (preferred; path-resilient,
 *     written by v1→v2 migrator and future producer-side rework), or
 *   - `FileUIPart.url = file://${absolutePath}` (legacy / external files;
 *     still produced by renderer attachment flows today)
 * AI SDK's `convertToModelMessages` doesn't fetch either; this module
 * inlines the bytes as base64 `data:` URLs before they hit the provider.
 *
 * Large-file upload through provider File APIs (Gemini File / OpenAI
 * Files) is not yet wired (GitHub issue #19706). Large PDFs / media
 * currently fall back to inline base64 here.
 */

import { hash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import mime from 'mime'

import { application } from '@application'
import { loggerService } from '@logger'
import { read as fsRead } from '@main/utils/file'
import {
  clampImageToByteBudget,
  ImageByteBudgetExceededError,
  MODEL_IMAGE_MAX_BYTES,
  reencodeImageSameDimensions
} from '@main/utils/image'
import type { FileUIPart } from '@shared/data/types/message'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { AbsoluteFilePathSchema } from '@shared/types/file'

const logger = loggerService.withContext('ai:fileProcessor')
// Ark documents edges >14 px; 15 also satisfies an inclusive 14 px floor.
// This is an attachment compatibility target, not a universal provider minimum.
const MIN_ATTACHMENT_IMAGE_EDGE = 15
const MAX_IMAGE_VALIDATIONS = 512
/** Total base64 payload retained: one 10 MiB result occupies ~13.3 MiB of base64. */
const MAX_IMAGE_VALIDATION_BYTES = 33_554_432
/** Larger payloads are recomputed per turn instead of retained process-wide. */
const MAX_CACHED_IMAGE_URL_BYTES = 16_777_216
/**
 * Decisions by data URL digest: `null` rejects, `url` replaces the image with
 * its padded form (with its mediaType), `tooLarge` rebuilds a byte-cap
 * rejection (sizes only, so the filename is re-supplied by each caller)
 * without re-decoding.
 */
type ImageValidation = {
  url?: string
  mediaType?: string
  tooLarge?: { originalBytes: number; maxBytes: number }
} | null
const imageValidations = new Map<string, ImageValidation>()
let imageValidationBytes = 0

// The validation cache retains resized base64 URLs, so entries are evicted by
// total retained bytes as well as count, and oversized payloads skip caching.
function storeImageValidation(key: string, value: ImageValidation): void {
  const previous = imageValidations.get(key)
  if (previous !== undefined) {
    imageValidationBytes -= previous?.url?.length ?? 0
    imageValidations.delete(key)
  }
  if ((value?.url?.length ?? 0) > MAX_CACHED_IMAGE_URL_BYTES) return
  imageValidations.set(key, value)
  imageValidationBytes += value?.url?.length ?? 0
  while (imageValidations.size > MAX_IMAGE_VALIDATIONS || imageValidationBytes > MAX_IMAGE_VALIDATION_BYTES) {
    const oldest = imageValidations.keys().next().value
    if (oldest === undefined) break
    const evicted = imageValidations.get(oldest)
    imageValidationBytes -= evicted?.url?.length ?? 0
    imageValidations.delete(oldest)
  }
}
const MAX_ATTACHMENT_IMAGE_PIXELS = 100_000_000
const MAX_COMPRESSED_IMAGE_EDGE = 2000
const MAX_LONG_SCREENSHOT_EDGE = 4096
const MIN_PROTECTED_SHORT_EDGE = 768
const REENCODE_OPAQUE_MIN_BYTES = 64 * 1024
const REENCODE_ALPHA_TO_JPEG_MIN_BYTES = 128 * 1024
const COMPRESSED_JPEG_QUALITY = 82
export const MAX_COMPRESSED_IMAGE_CACHE_BYTES = 32 * 1024 * 1024
export const MAX_COMPRESSED_IMAGE_CACHE_ENTRY_BYTES = 4 * 1024 * 1024

export type AttachmentImageCompressionMode = 'full' | 'preserve-geometry'

export interface CompressedImagePayload {
  base64: string
  mediaType: string
}

export interface CompressedImageCacheOptions {
  maxBytes?: number
  maxEntryBytes?: number
  maxUnchangedEntries?: number
}

/**
 * Bounded byte-budget LRU for heavy compressed image payloads, keeping
 * lightweight unchanged/no-op decisions in a separate count-bounded map.
 */
export class CompressedImageCache {
  private readonly maxBytes: number
  private readonly maxEntryBytes: number
  private readonly maxUnchangedEntries: number
  private readonly payloads = new Map<string, { base64: string; mediaType: string; bytes: number }>()
  private readonly unchanged = new Map<string, true>()
  private currentBytes = 0

  constructor(options: CompressedImageCacheOptions = {}) {
    this.maxBytes = options.maxBytes ?? MAX_COMPRESSED_IMAGE_CACHE_BYTES
    this.maxEntryBytes = options.maxEntryBytes ?? MAX_COMPRESSED_IMAGE_CACHE_ENTRY_BYTES
    this.maxUnchangedEntries = options.maxUnchangedEntries ?? MAX_IMAGE_VALIDATIONS
  }

  get totalBytes(): number {
    return this.currentBytes
  }

  get size(): number {
    return this.payloads.size
  }

  get unchangedSize(): number {
    return this.unchanged.size
  }

  get(key: string): CompressedImagePayload | null | undefined {
    if (this.unchanged.has(key)) {
      this.unchanged.delete(key)
      this.unchanged.set(key, true)
      return null
    }
    const hit = this.payloads.get(key)
    if (!hit) return undefined
    this.payloads.delete(key)
    this.payloads.set(key, hit)
    return { base64: hit.base64, mediaType: hit.mediaType }
  }

  recordUnchanged(key: string): void {
    const existing = this.payloads.get(key)
    if (existing) {
      this.payloads.delete(key)
      this.currentBytes -= existing.bytes
    }
    if (this.unchanged.has(key)) this.unchanged.delete(key)
    this.unchanged.set(key, true)
    if (this.unchanged.size > this.maxUnchangedEntries) {
      this.unchanged.delete(this.unchanged.keys().next().value!)
    }
  }

  setCompressed(key: string, payload: CompressedImagePayload): void {
    const bytes = Buffer.byteLength(payload.base64, 'ascii')
    if (this.maxBytes <= 0 || bytes > this.maxEntryBytes || bytes > this.maxBytes) return
    if (this.unchanged.has(key)) this.unchanged.delete(key)
    const prev = this.payloads.get(key)
    if (prev) {
      this.payloads.delete(key)
      this.currentBytes -= prev.bytes
    }
    while (this.currentBytes + bytes > this.maxBytes && this.payloads.size > 0) {
      const oldestKey = this.payloads.keys().next().value!
      const oldest = this.payloads.get(oldestKey)!
      this.payloads.delete(oldestKey)
      this.currentBytes -= oldest.bytes
    }
    this.payloads.set(key, { ...payload, bytes })
    this.currentBytes += bytes
  }
}

const compressedImages = new CompressedImageCache()

/** Thrown when an attachment still exceeds the per-image byte cap after downscaling. */
export class AttachmentImageTooLargeError extends Error {
  readonly filename?: string
  readonly originalBytes: number
  readonly maxBytes: number
  constructor(filename: string | undefined, originalBytes: number, maxBytes: number = MODEL_IMAGE_MAX_BYTES) {
    super(
      `Image attachment "${filename ?? 'file'}" is ${(originalBytes / 1024 / 1024).toFixed(1)} MiB, ` +
        `exceeding the ${(maxBytes / 1024 / 1024).toFixed(0)} MiB per-image limit`
    )
    this.name = 'AttachmentImageTooLargeError'
    this.filename = filename
    this.originalBytes = originalBytes
    this.maxBytes = maxBytes
  }
}

// `type/subtype`, per RFC 6838; `*` in the subtype allows the `image/*`
// placeholder the ai-sdk gateway converters emit for remote images with no
// discoverable mime. Anything else (a bare extension like `.png`, a token
// like `png`, `image`) gets replaced — providers throw
// `file part media type <raw>` on the ai-sdk side otherwise.
const PROPER_MEDIA_TYPE_RE = /^[a-z]+\/[a-z0-9+.*-]+$/i

/**
 * Last-line defense before provider dispatch: any FileUIPart heading out of the
 * chat pipeline gets a `type/subtype` mediaType or a filename/URL-inferred
 * fallback. Covers stale rows migrated with a bad mediaType and any future
 * intake path that skips the disk-mime overwrite.
 */
function sanitizeFilePartMediaType(part: FileUIPart): FileUIPart {
  if (PROPER_MEDIA_TYPE_RE.test(part.mediaType ?? '')) return part
  const fallback = mime.getType(part.filename ?? part.url ?? '') ?? 'application/octet-stream'
  logger.warn('Replaced malformed mediaType before provider dispatch', {
    raw: part.mediaType,
    fallback,
    filename: part.filename
  })
  return { ...part, mediaType: fallback }
}

/**
 * Resolve a FileEntryId via FileManager → base64 data URL + its on-disk MIME.
 * Returns `null` on missing entry / unreadable file so the caller can fall
 * through to the `file://` URL branch.
 */
async function fileEntryIdToDataUrl(fileEntryId: string) {
  try {
    const { content, mime } = await application.get('FileManager').read(fileEntryId, { encoding: 'base64' })
    return { url: `data:${mime};base64,${content}`, mediaType: mime }
  } catch (error) {
    logger.warn('Failed to inline file from fileEntryId', {
      fileEntryId,
      error: error instanceof Error ? error.message : error
    })
    return null
  }
}

/**
 * Read a `file://` URL's contents from disk → base64 data URL + its on-disk
 * MIME. Returns `null` on failure so callers can drop the part rather than
 * abort the whole request.
 */
async function fileUrlToDataUrl(fileUrl: string) {
  try {
    const absPath = AbsoluteFilePathSchema.parse(fileURLToPath(fileUrl))
    const { data, mime } = await fsRead(absPath, { encoding: 'base64' })
    return { url: `data:${mime};base64,${data}`, mediaType: mime }
  } catch (error) {
    logger.warn('Failed to inline file:// URL', { fileUrl, error: error instanceof Error ? error.message : error })
    return null
  }
}

// An MPF APP2 segment marks a JPEG container with additional images.
function hasJpegMultiPictureFormat(bytes: Buffer): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false

  let offset = 2
  while (bytes[offset] === 0xff) {
    do {
      offset++
    } while (bytes[offset] === 0xff)

    const marker = bytes[offset++]
    if (marker === 0x01) continue
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break

    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) break
    if (marker === 0xe2 && length >= 6 && bytes.toString('latin1', offset + 2, offset + 6) === 'MPF\0') {
      return true
    }
    offset += length
  }
  return false
}

/**
 * Materialize a native file part into a provider-compatible representation,
 * returning the rewritten part (or `null` if the bytes are unreadable, so the
 * caller can degrade to a note).
 *
 * Images over the per-image byte cap are downscaled until they fit; when
 * downscaling cannot fit the byte cap it throws
 * {@link AttachmentImageTooLargeError} so callers can name the file and the
 * limit instead of sending a provider-rejected turn. Edge sizing stays with
 * the downstream provider-specific layers.
 *
 * Today the only strategy is **inline base64 `data:` URL**. The boundary is
 * named for what it will become: when provider File-API upload lands (Gemini
 * File / OpenAI Files — see the module header), small files keep inlining while
 * large ones upload and return a file-reference part, chosen here behind this
 * same signature. Add the provider/model strategy input then — callers won't
 * need to change.
 */
export async function materializeNativeFilePart(part: FileUIPart): Promise<FileUIPart | null> {
  const materialized = await materializeInner(part)
  if (materialized === null) return null
  const normalized = sanitizeFilePartMediaType(materialized)
  // Validate only locally available formats in this contract. Do not fetch
  // remote URLs or reject other formats merely because this decoder lacks them.
  if (!/^image\/(?:png|jpeg|webp|gif)$/i.test(normalized.mediaType) || !normalized.url.startsWith('data:'))
    return normalized
  // History images repeat on every native model call; validate each content once.
  const key = hash('sha256', normalized.url)
  const known = imageValidations.get(key)
  if (known !== undefined) {
    imageValidations.delete(key)
    imageValidations.set(key, known)
    if (known?.tooLarge) {
      throw new AttachmentImageTooLargeError(normalized.filename, known.tooLarge.originalBytes, known.tooLarge.maxBytes)
    }
    return (
      known &&
      (known.url
        ? { ...normalized, url: known.url, ...(known.mediaType ? { mediaType: known.mediaType } : {}) }
        : normalized)
    )
  }
  try {
    const validated = await validateImage(normalized)
    storeImageValidation(
      key,
      validated && (validated === normalized ? {} : { url: validated.url, mediaType: validated.mediaType })
    )
    return validated
  } catch (error) {
    if (error instanceof AttachmentImageTooLargeError) {
      storeImageValidation(key, {
        tooLarge: { originalBytes: error.originalBytes, maxBytes: error.maxBytes }
      })
    }
    throw error
  }
}

function resolveCompressedDimensions(
  displayWidth: number,
  displayHeight: number,
  imageCompression: AttachmentImageCompressionMode
): { targetWidth: number; targetHeight: number; needsResize: boolean } {
  if (imageCompression !== 'full') {
    return { targetWidth: displayWidth, targetHeight: displayHeight, needsResize: false }
  }
  const longEdge = Math.max(displayWidth, displayHeight)
  const shortEdge = Math.min(displayWidth, displayHeight)
  if (longEdge <= MAX_COMPRESSED_IMAGE_EDGE) {
    return { targetWidth: displayWidth, targetHeight: displayHeight, needsResize: false }
  }
  let scale = MAX_COMPRESSED_IMAGE_EDGE / longEdge
  // Protect tall screenshots from collapsing into unreadable narrow strips.
  if (shortEdge >= MIN_PROTECTED_SHORT_EDGE && shortEdge * scale < MIN_PROTECTED_SHORT_EDGE) {
    scale = Math.min(Math.max(scale, MIN_PROTECTED_SHORT_EDGE / shortEdge), MAX_LONG_SCREENSHOT_EDGE / longEdge)
  }
  // Skip resizing if aspect-ratio preservation would drop either edge below the 15 px floor.
  if (displayWidth * scale < MIN_ATTACHMENT_IMAGE_EDGE || displayHeight * scale < MIN_ATTACHMENT_IMAGE_EDGE) {
    return { targetWidth: displayWidth, targetHeight: displayHeight, needsResize: false }
  }
  const targetWidth = Math.max(MIN_ATTACHMENT_IMAGE_EDGE, Math.round(displayWidth * scale))
  const targetHeight = Math.max(MIN_ATTACHMENT_IMAGE_EDGE, Math.round(displayHeight * scale))
  return {
    targetWidth,
    targetHeight,
    needsResize: targetWidth < displayWidth || targetHeight < displayHeight
  }
}

/**
 * Compress an inline attachment image for CherryIN requests, returning the
 * rewritten base64 payload + MIME when strictly smaller, or `null` to keep the
 * original bytes unchanged.
 */
export async function compressImagePayload(
  bytes: Buffer,
  mediaType: string,
  imageCompression: AttachmentImageCompressionMode,
  options?: { filename?: string; originalBase64Length?: number; cache?: CompressedImageCache }
): Promise<CompressedImagePayload | null> {
  if (!/^image\/(?:png|jpeg|webp|gif)$/i.test(mediaType)) return null

  const cache = options?.cache ?? compressedImages
  const cacheKey = `${imageCompression}:${hash('sha256', bytes)}`
  const cached = cache.get(cacheKey)
  if (cached !== undefined) return cached

  try {
    const sharp = (await import('sharp')).default
    const decodeOptions = { failOn: 'error', limitInputPixels: MAX_ATTACHMENT_IMAGE_PIXELS } as const
    const animated = /^image\/(?:gif|webp)$/i.test(mediaType)
    const metadata = await sharp(bytes, { ...decodeOptions, animated }).metadata()
    if ((metadata.pages ?? 1) > 1) {
      cache.recordUnchanged(cacheKey)
      return null
    }
    const width = metadata.width
    const height = metadata.pageHeight ?? metadata.height
    if (!width || !height) return null

    const swapped = metadata.orientation !== undefined && metadata.orientation >= 5 && metadata.orientation <= 8
    const displayWidth = swapped ? height : width
    const displayHeight = swapped ? width : height
    if (displayWidth < MIN_ATTACHMENT_IMAGE_EDGE || displayHeight < MIN_ATTACHMENT_IMAGE_EDGE) {
      cache.recordUnchanged(cacheKey)
      return null
    }

    const { targetWidth, targetHeight, needsResize } = resolveCompressedDimensions(
      displayWidth,
      displayHeight,
      imageCompression
    )
    if (!needsResize && bytes.length < REENCODE_OPAQUE_MIN_BYTES) {
      cache.recordUnchanged(cacheKey)
      return null
    }

    const stats = await sharp(bytes, decodeOptions).stats()
    // macOS screenshots report hasAlpha=true even when fully opaque; rely on stats.isOpaque.
    const isOpaque = stats.isOpaque
    if (!isOpaque && !needsResize && bytes.length < REENCODE_ALPHA_TO_JPEG_MIN_BYTES) {
      cache.recordUnchanged(cacheKey)
      return null
    }

    const createPipeline = () => {
      const pipeline = sharp(bytes, decodeOptions).rotate()
      return needsResize
        ? pipeline.resize(targetWidth, targetHeight, { fit: 'inside', withoutEnlargement: true })
        : pipeline
    }

    const encodeJpeg = () =>
      createPipeline()
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: COMPRESSED_JPEG_QUALITY })
        .toBuffer({ resolveWithObject: true })

    let candidateBytes: Buffer
    let candidateInfo: { width: number; height: number }
    let candidateMediaType: string
    if (isOpaque) {
      const encoded = await encodeJpeg()
      candidateBytes = encoded.data
      candidateInfo = encoded.info
      candidateMediaType = 'image/jpeg'
    } else if (needsResize) {
      const pngEncoded = await createPipeline().png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true })
      candidateBytes = pngEncoded.data
      candidateInfo = pngEncoded.info
      candidateMediaType = 'image/png'
      if (candidateBytes.length > REENCODE_ALPHA_TO_JPEG_MIN_BYTES) {
        const jpegEncoded = await encodeJpeg()
        if (jpegEncoded.data.length < candidateBytes.length) {
          candidateBytes = jpegEncoded.data
          candidateInfo = jpegEncoded.info
          candidateMediaType = 'image/jpeg'
        }
      }
    } else {
      const encoded = await encodeJpeg()
      candidateBytes = encoded.data
      candidateInfo = encoded.info
      candidateMediaType = 'image/jpeg'
    }

    if (candidateInfo.width < MIN_ATTACHMENT_IMAGE_EDGE || candidateInfo.height < MIN_ATTACHMENT_IMAGE_EDGE) {
      cache.recordUnchanged(cacheKey)
      return null
    }

    const candidateBase64 = candidateBytes.toString('base64')
    const originalBase64Length = options?.originalBase64Length ?? Math.ceil(bytes.length / 3) * 4
    if (candidateBase64.length >= originalBase64Length) {
      cache.recordUnchanged(cacheKey)
      return null
    }

    const result: CompressedImagePayload = { base64: candidateBase64, mediaType: candidateMediaType }
    cache.setCompressed(cacheKey, result)
    return result
  } catch (error) {
    logger.warn('Failed to compress image attachment', {
      filename: options?.filename,
      reason: error instanceof Error ? error.message : String(error)
    })
    return null
  }
}

async function validateImage(normalized: FileUIPart): Promise<FileUIPart | null> {
  try {
    const comma = normalized.url.indexOf(',')
    if (comma < 0) return null
    const header = normalized.url.slice(0, comma)
    const payload = normalized.url.slice(comma + 1)
    let bytes = /;base64$/i.test(header)
      ? Buffer.from(payload, 'base64')
      : Buffer.from(
          payload.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
          'binary'
        )
    const sharp = (await import('sharp')).default
    const decodeOptions = { failOn: 'error', limitInputPixels: MAX_ATTACHMENT_IMAGE_PIXELS } as const
    const image = sharp(bytes, decodeOptions)
    let prepared = normalized
    if (/^image\/jpeg$/i.test(normalized.mediaType) && hasJpegMultiPictureFormat(bytes)) {
      bytes = await image.autoOrient().jpeg().toBuffer()
      prepared = { ...normalized, mediaType: 'image/jpeg', url: `data:image/jpeg;base64,${bytes.toString('base64')}` }
    } else {
      // Metadata alone accepts truncated pixel data. Decode before passing through.
      await image.stats()
    }
    // Enforce the provider per-image byte cap before the tiny-image pad below
    // (the pad only grows sub-15px images, which are far under the byte cap).
    // A shrunk image replaces the prepared URL so history caching stores the
    // sendable bytes. Edge sizing is deliberately not applied here: the
    // downstream provider-specific layers (outbound media budget, CherryIN
    // compression middleware) own edge policy, so a universal resize here
    // would defeat their fallback isolation, tall-screenshot protection, and
    // caller-owned preserve-geometry handling.
    //
    // Over-cap still images first try a same-dimension re-encode (JPEG/WebP):
    // fitting the cap that way keeps the presented geometry — which
    // coordinate-based callers read pixels against — instead of losing a
    // resize step before downstream layers can re-encode at full size. Only
    // when that still exceeds the cap does the format-preserving downscale
    // below shrink dimensions. Animated images skip the re-encode (it
    // returns null) and keep their animation through the resize path.
    const originalBytes = bytes.length
    let reencodedAtSameDimensions = false
    if (originalBytes > MODEL_IMAGE_MAX_BYTES) {
      try {
        const reencoded = await reencodeImageSameDimensions(bytes)
        if (reencoded && reencoded.data.length <= MODEL_IMAGE_MAX_BYTES && reencoded.data.length < originalBytes) {
          bytes = Buffer.from(reencoded.data)
          prepared = {
            ...prepared,
            mediaType: reencoded.mimeType,
            url: `data:${reencoded.mimeType};base64,${bytes.toString('base64')}`
          }
          reencodedAtSameDimensions = true
          logger.debug('Re-encoded oversized image attachment at same dimensions', {
            filename: normalized.filename,
            originalBytes,
            finalBytes: bytes.length
          })
        }
      } catch (error) {
        logger.warn('Failed same-dimension re-encode of oversized image attachment; falling back to resize', {
          filename: normalized.filename,
          reason: error instanceof Error ? error.message : String(error)
        })
      }
    }
    try {
      if (!reencodedAtSameDimensions) {
        const clamped = await clampImageToByteBudget(bytes, MODEL_IMAGE_MAX_BYTES, Number.POSITIVE_INFINITY)
        if (clamped) {
          bytes = Buffer.from(clamped)
          prepared = {
            ...prepared,
            url: `data:${prepared.mediaType};base64,${bytes.toString('base64')}`
          }
          logger.debug('Downscaled oversized image attachment', {
            filename: normalized.filename,
            originalBytes,
            finalBytes: bytes.length
          })
        }
      }
    } catch (error) {
      if (error instanceof ImageByteBudgetExceededError) {
        throw new AttachmentImageTooLargeError(normalized.filename, error.originalBytes, error.maxBytes)
      }
      if (originalBytes > MODEL_IMAGE_MAX_BYTES) {
        // Fail closed: the original already exceeds the provider cap, so
        // forwarding it only moves the rejection to the provider.
        throw new AttachmentImageTooLargeError(normalized.filename, originalBytes, MODEL_IMAGE_MAX_BYTES)
      }
      // Byte-cap clamping is best-effort for within-cap images: a failure here
      // (e.g. decoder quirk) falls through to the original bytes and the pad
      // attempt below.
      logger.warn('Failed to clamp oversized image attachment; using original bytes', {
        filename: normalized.filename,
        reason: error instanceof Error ? error.message : String(error)
      })
    }
    try {
      const animated = /^image\/(?:gif|webp)$/i.test(prepared.mediaType)
      const metadata = await sharp(bytes, {
        ...decodeOptions,
        animated
      }).metadata()
      const width = metadata.width
      const height = metadata.pageHeight ?? metadata.height
      if (!width || !height) throw new Error('Image dimensions are unavailable')
      const padW = Math.max(width, MIN_ATTACHMENT_IMAGE_EDGE)
      const padH = Math.max(height, MIN_ATTACHMENT_IMAGE_EDGE)
      if (padW === width && padH === height) return prepared
      if (padW * padH * (metadata.pages ?? 1) > MAX_ATTACHMENT_IMAGE_PIXELS) {
        throw new Error('Padded image exceeds the pixel budget')
      }
      const horizontal = padW - width
      const vertical = padH - height
      const padded = await sharp(bytes, {
        ...decodeOptions,
        animated: true
      })
        .keepMetadata()
        .extend({
          left: Math.floor(horizontal / 2),
          right: Math.ceil(horizontal / 2),
          top: Math.floor(vertical / 2),
          bottom: Math.ceil(vertical / 2),
          background: { r: 255, g: 255, b: 255, alpha: 1 }
        })
        .toBuffer()
      return { ...prepared, url: `data:${prepared.mediaType};base64,${padded.toString('base64')}` }
    } catch (error) {
      logger.warn('Failed to pad image attachment', {
        filename: normalized.filename,
        reason: error instanceof Error ? error.message : String(error)
      })
      return prepared
    }
  } catch (error) {
    if (error instanceof AttachmentImageTooLargeError) throw error
    logger.warn('Unreadable image attachment; using the existing file failure note', {
      filename: normalized.filename,
      mediaType: normalized.mediaType
    })
    return null
  }
}

async function materializeInner(part: FileUIPart): Promise<FileUIPart | null> {
  const fileEntryId = readCherryMeta(part)?.fileEntryId
  if (fileEntryId) {
    const inlined = await fileEntryIdToDataUrl(fileEntryId)
    if (inlined) return { ...part, ...inlined }
    // fileEntry missing / unreadable — try to rescue from a still-valid
    // `file://` snapshot (legacy / migrated rows). If no usable file:// URL
    // is available, drop the part rather than emit `{type:'file', data:''}`.
    const url = part.url
    if (!url || !url.startsWith('file://')) return null
    const rescued = await fileUrlToDataUrl(url)
    return rescued ? { ...part, ...rescued } : null
  }

  const url = part.url
  if (!url) return part
  if (!url.startsWith('file://')) return part

  const inlined = await fileUrlToDataUrl(url)
  if (!inlined) return null

  return { ...part, ...inlined }
}
