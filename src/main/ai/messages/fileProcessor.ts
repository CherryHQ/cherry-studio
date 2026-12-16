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
import type sharpModule from 'sharp'

import { application } from '@application'
import { loggerService } from '@logger'
import { read as fsRead } from '@main/utils/file'
import type { FileUIPart } from '@shared/data/types/message'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { AbsoluteFilePathSchema } from '@shared/types/file'

const logger = loggerService.withContext('ai:fileProcessor')
// Ark documents edges >14 px; 15 also satisfies an inclusive 14 px floor.
// This is an attachment compatibility target, not a universal provider minimum.
const MIN_ATTACHMENT_IMAGE_EDGE = 15
const MAX_IMAGE_VALIDATIONS = 512
/** Decisions by mode + data URL digest: `null` rejects, otherwise carries rewritten URL/mediaType. */
const imageValidations = new Map<string, { url?: string; mediaType?: string } | null>()
const MAX_ATTACHMENT_IMAGE_PIXELS = 100_000_000
const MAX_COMPRESSED_IMAGE_EDGE = 2000
const MAX_LONG_SCREENSHOT_EDGE = 4096
const MIN_PROTECTED_SHORT_EDGE = 768
const REENCODE_OPAQUE_MIN_BYTES = 64 * 1024
const REENCODE_ALPHA_TO_JPEG_MIN_BYTES = 128 * 1024
const COMPRESSED_JPEG_QUALITY = 82

export type AttachmentImageCompressionMode = 'full' | 'preserve-geometry'

export interface MaterializeNativeFileOptions {
  imageCompression?: AttachmentImageCompressionMode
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
 * Today the only strategy is **inline base64 `data:` URL**. The boundary is
 * named for what it will become: when provider File-API upload lands (Gemini
 * File / OpenAI Files — see the module header), small files keep inlining while
 * large ones upload and return a file-reference part, chosen here behind this
 * same signature. Add the provider/model strategy input then — callers won't
 * need to change.
 */
export async function materializeNativeFilePart(
  part: FileUIPart,
  options?: MaterializeNativeFileOptions
): Promise<FileUIPart | null> {
  const materialized = await materializeInner(part)
  if (materialized === null) return null
  const normalized = sanitizeFilePartMediaType(materialized)
  // Validate only locally available formats in this contract. Do not fetch
  // remote URLs or reject other formats merely because this decoder lacks them.
  if (!/^image\/(?:png|jpeg|webp|gif)$/i.test(normalized.mediaType) || !normalized.url.startsWith('data:'))
    return normalized
  // History images repeat on every native model call; validate each content once per compression mode.
  const mode = options?.imageCompression ?? 'none'
  const key = `${mode}:${hash('sha256', normalized.url)}`
  const known = imageValidations.get(key)
  if (known !== undefined) {
    imageValidations.delete(key)
    imageValidations.set(key, known)
    return (
      known &&
      (known.url
        ? { ...normalized, url: known.url, ...(known.mediaType ? { mediaType: known.mediaType } : {}) }
        : normalized)
    )
  }
  const validated = await validateImage(normalized, options?.imageCompression)
  imageValidations.set(
    key,
    validated && (validated === normalized ? {} : { url: validated.url, mediaType: validated.mediaType })
  )
  if (imageValidations.size > MAX_IMAGE_VALIDATIONS) imageValidations.delete(imageValidations.keys().next().value!)
  return validated
}

type SharpFactory = typeof sharpModule
type SharpMetadata = Awaited<ReturnType<ReturnType<SharpFactory>['metadata']>>
type SharpStats = Awaited<ReturnType<ReturnType<SharpFactory>['stats']>>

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
  const targetWidth = Math.max(MIN_ATTACHMENT_IMAGE_EDGE, Math.round(displayWidth * scale))
  const targetHeight = Math.max(MIN_ATTACHMENT_IMAGE_EDGE, Math.round(displayHeight * scale))
  return {
    targetWidth,
    targetHeight,
    needsResize: targetWidth < displayWidth || targetHeight < displayHeight
  }
}

async function compressImageAttachment(
  prepared: FileUIPart,
  bytes: Buffer,
  metadata: SharpMetadata,
  stats: SharpStats | undefined,
  sharp: SharpFactory,
  decodeOptions: { failOn: 'error'; limitInputPixels: number },
  imageCompression: AttachmentImageCompressionMode
): Promise<FileUIPart> {
  if ((metadata.pages ?? 1) > 1) return prepared
  const width = metadata.width
  const height = metadata.pageHeight ?? metadata.height
  if (!width || !height) return prepared

  const swapped = metadata.orientation !== undefined && metadata.orientation >= 5 && metadata.orientation <= 8
  const displayWidth = swapped ? height : width
  const displayHeight = swapped ? width : height
  const { targetWidth, targetHeight, needsResize } = resolveCompressedDimensions(
    displayWidth,
    displayHeight,
    imageCompression
  )

  // macOS screenshots report hasAlpha=true even when fully opaque; rely on stats.isOpaque.
  const isOpaque = stats ? stats.isOpaque : !metadata.hasAlpha
  if (!needsResize && bytes.length < REENCODE_OPAQUE_MIN_BYTES) return prepared
  if (!isOpaque && !needsResize && bytes.length < REENCODE_ALPHA_TO_JPEG_MIN_BYTES) return prepared

  try {
    const createPipeline = () => {
      const pipeline = sharp(bytes, decodeOptions).rotate()
      return needsResize
        ? pipeline.resize(targetWidth, targetHeight, { fit: 'inside', withoutEnlargement: true })
        : pipeline
    }

    const encodeJpeg = () =>
      createPipeline().flatten({ background: '#ffffff' }).jpeg({ quality: COMPRESSED_JPEG_QUALITY }).toBuffer()

    let candidateBytes: Buffer
    let candidateMediaType: string
    if (isOpaque) {
      candidateBytes = await encodeJpeg()
      candidateMediaType = 'image/jpeg'
    } else if (needsResize) {
      candidateBytes = await createPipeline().png({ compressionLevel: 9 }).toBuffer()
      candidateMediaType = 'image/png'
      if (candidateBytes.length > REENCODE_ALPHA_TO_JPEG_MIN_BYTES) {
        const jpegBytes = await encodeJpeg()
        if (jpegBytes.length < candidateBytes.length) {
          candidateBytes = jpegBytes
          candidateMediaType = 'image/jpeg'
        }
      }
    } else {
      candidateBytes = await encodeJpeg()
      candidateMediaType = 'image/jpeg'
    }

    const candidateUrl = `data:${candidateMediaType};base64,${candidateBytes.toString('base64')}`
    if (candidateUrl.length >= prepared.url.length) return prepared
    return { ...prepared, mediaType: candidateMediaType, url: candidateUrl }
  } catch (error) {
    logger.warn('Failed to compress image attachment', {
      filename: prepared.filename,
      reason: error instanceof Error ? error.message : String(error)
    })
    return prepared
  }
}

async function validateImage(
  normalized: FileUIPart,
  imageCompression?: AttachmentImageCompressionMode
): Promise<FileUIPart | null> {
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
    let stats: SharpStats | undefined
    if (/^image\/jpeg$/i.test(normalized.mediaType) && hasJpegMultiPictureFormat(bytes)) {
      bytes = await image.autoOrient().jpeg().toBuffer()
      prepared = { ...normalized, mediaType: 'image/jpeg', url: `data:image/jpeg;base64,${bytes.toString('base64')}` }
    } else {
      // Metadata alone accepts truncated pixel data. Decode before passing through.
      stats = await image.stats()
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
      if (padW === width && padH === height) {
        if (!imageCompression) return prepared
        return await compressImageAttachment(prepared, bytes, metadata, stats, sharp, decodeOptions, imageCompression)
      }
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
  } catch {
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
