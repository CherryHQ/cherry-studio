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
import type { FileUIPart } from '@shared/data/types/message'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { decodeBmpToRgba } from './bmpDecoder'

const logger = loggerService.withContext('ai:fileProcessor')
// Ark documents edges >14 px; 15 also satisfies an inclusive 14 px floor.
// This is an attachment compatibility target, not a universal provider minimum.
const MIN_ATTACHMENT_IMAGE_EDGE = 15
const MAX_IMAGE_VALIDATIONS = 512
/** Decisions by data URL digest: `null` rejects; otherwise the replacement URL/media type, if any. */
const imageValidations = new Map<string, { url?: string; mediaType?: string } | null>()
const MAX_ATTACHMENT_IMAGE_PIXELS = 100_000_000
/**
 * Image formats every vision provider accepts without transcoding. Anything else
 * that is locally decodable (BMP, TIFF, AVIF, …) is re-encoded below: providers
 * reject those with a 400 at request time, which fails the whole turn and keeps
 * failing while the attachment stays in history.
 */
const PROVIDER_IMAGE_MEDIA_TYPE_RE = /^image\/(?:png|jpeg|webp|gif)$/i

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
export async function materializeNativeFilePart(part: FileUIPart): Promise<FileUIPart | null> {
  const materialized = await materializeInner(part)
  if (materialized === null) return null
  const normalized = sanitizeFilePartMediaType(materialized)
  // Only local bytes are inspected. Remote URLs are left untouched: fetching
  // them here would change request latency and trust boundaries, and this
  // decoder's format support says nothing about the provider's.
  if (!normalized.url.startsWith('data:')) return normalized
  // Non-image files (PDF, text, audio) keep their own media type.
  if (!/^image\//i.test(normalized.mediaType)) return normalized
  // History images repeat on every native model call; prepare each content once.
  const key = hash('sha256', normalized.url)
  const known = imageValidations.get(key)
  if (known !== undefined) {
    imageValidations.delete(key)
    imageValidations.set(key, known)
    return known === null
      ? null
      : { ...normalized, url: known.url ?? normalized.url, mediaType: known.mediaType ?? normalized.mediaType }
  }
  const prepared = PROVIDER_IMAGE_MEDIA_TYPE_RE.test(normalized.mediaType)
    ? await validateImage(normalized)
    : await transcodeToProviderImage(normalized)
  imageValidations.set(
    key,
    prepared === null ? null : prepared === normalized ? {} : { url: prepared.url, mediaType: prepared.mediaType }
  )
  if (imageValidations.size > MAX_IMAGE_VALIDATIONS) imageValidations.delete(imageValidations.keys().next().value!)
  return prepared
}

/**
 * Re-encode a locally decodable image whose format providers reject into one
 * they accept. PNG keeps transparency, JPEG keeps photographs small. Returns
 * `null` when the bytes cannot be decoded, so the caller shows the existing
 * "could not read this file" note instead of sending bytes that would fail
 * every later turn of the conversation.
 */
async function transcodeToProviderImage(part: FileUIPart): Promise<FileUIPart | null> {
  try {
    const comma = part.url.indexOf(',')
    if (comma < 0) return null
    const header = part.url.slice(0, comma)
    const payload = part.url.slice(comma + 1)
    const bytes = /;base64$/i.test(header)
      ? Buffer.from(payload, 'base64')
      : Buffer.from(
          payload.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
          'binary'
        )
    const sharp = (await import('sharp')).default
    if (/^image\/(?:bmp|x-ms-bmp)$/i.test(part.mediaType)) {
      // sharp's bundled libvips has no BMP loader. Decode from the pixel offset
      // and masks the header declares: `bmp-js` assumes a 40-byte header, so a
      // V4/V5 file would lose its channel order and alpha. The budget is
      // enforced before the bitmap is allocated, and layouts that cannot be
      // decoded exactly return null, so the caller shows the existing
      // "could not read this file" note rather than a colour-shifted image.
      const decoded = decodeBmpToRgba(bytes, MAX_ATTACHMENT_IMAGE_PIXELS)
      if (decoded === null) return null
      const png = await sharp(decoded.data, {
        raw: { width: decoded.width, height: decoded.height, channels: 4 },
        limitInputPixels: MAX_ATTACHMENT_IMAGE_PIXELS
      })
        .png()
        .toBuffer()
      logger.info('Re-encoded BMP attachment as PNG', { filename: part.filename })
      return { ...part, mediaType: 'image/png', url: `data:image/png;base64,${png.toString('base64')}` }
    }
    const decodeOptions = { failOn: 'error', limitInputPixels: MAX_ATTACHMENT_IMAGE_PIXELS } as const
    const metadata = await sharp(bytes, decodeOptions).metadata()
    // `metadata()` alone accepts truncated pixel data, so decode a frame before encoding.
    await sharp(bytes, decodeOptions).stats()
    const mediaType = metadata.hasAlpha ? 'image/png' : 'image/jpeg'
    const encoder = sharp(bytes, decodeOptions).autoOrient()
    const encoded =
      mediaType === 'image/png' ? await encoder.png().toBuffer() : await encoder.jpeg({ quality: 90 }).toBuffer()
    logger.info('Re-encoded attachment image into a provider-supported format', {
      filename: part.filename,
      from: part.mediaType,
      to: mediaType
    })
    return { ...part, mediaType, url: `data:${mediaType};base64,${encoded.toString('base64')}` }
  } catch (error) {
    logger.warn('Unreadable image attachment format; using the existing file failure note', {
      filename: part.filename,
      mediaType: part.mediaType,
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
