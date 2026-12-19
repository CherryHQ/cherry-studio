import { t } from '@main/i18n'
import { createPaintingGenerateError, PaintingGenerateError } from '@shared/ai/paintingGenerateError'
import { parseDataUrl } from '@shared/utils/dataUrl'

export const MAX_IMAGE_EDIT_INPUT_PIXELS = 100_000_000

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')

// Sharp does not report APNG frame counts. acTL must precede the first IDAT.
function isAnimatedPng(bytes: Buffer): boolean {
  if (!bytes.subarray(0, 8).equals(pngSignature)) return false
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    if (type === 'IDAT' || type === 'IEND' || offset + 12 + length > bytes.length) return false
    if (type === 'acTL') return length >= 8 && bytes.readUInt32BE(offset + 8) > 1
    offset += 12 + length
  }
  return false
}

function hasWebpAnimationFlag(bytes: Buffer): boolean {
  return (
    bytes.length > 20 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 16) === 'WEBPVP8X' &&
    (bytes[20] & 0x02) !== 0
  )
}

function unsupportedImageError() {
  return createPaintingGenerateError('REMOTE_ERROR', { message: t('paintings.edit.unsupported_image_format') })
}

function animatedImageError() {
  return createPaintingGenerateError('REMOTE_ERROR', { message: t('paintings.edit.animated_image_unsupported') })
}

/** Prepare upload copies without changing stored originals or remote image URLs. */
export async function normalizeImageEditInputs(
  images: readonly string[],
  signal?: AbortSignal,
  flattenBaseImageAlpha = false
): Promise<string[]> {
  const normalized: string[] = []
  // Process sequentially so several full-resolution photos do not decode at once.
  for (const [index, image] of images.entries()) {
    signal?.throwIfAborted()
    normalized.push(await normalizeImage(image, flattenBaseImageAlpha && index === 0, signal))
  }
  return normalized
}

async function normalizeImage(image: string, flattenAlpha: boolean, signal?: AbortSignal): Promise<string> {
  const parsed = parseDataUrl(image)
  if (!parsed?.isBase64) return image

  const bytes = Buffer.from(parsed.data, 'base64')
  if (isAnimatedPng(bytes)) throw animatedImageError()

  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  const header = bytes.toString('latin1', 0, 6)
  const checkGif = header === 'GIF87a' || header === 'GIF89a' || parsed.mediaType === 'image/gif'
  const checkWebp = hasWebpAnimationFlag(bytes)
  if (!isJpeg && !flattenAlpha && !checkGif && !checkWebp) return image

  const sharp = (await import('sharp')).default
  signal?.throwIfAborted()
  try {
    // Default page selection reports all frames while applying the pixel limit to one frame.
    const pipeline = sharp(bytes, { limitInputPixels: MAX_IMAGE_EDIT_INPUT_PIXELS })
    const metadata = await pipeline.metadata()
    signal?.throwIfAborted()
    if ((checkGif || checkWebp) && (metadata.pages ?? 1) > 1) throw animatedImageError()
    const { format } = metadata
    if (checkGif && !['gif', 'png', 'jpeg', 'webp'].includes(format)) {
      throw unsupportedImageError()
    }

    const flatten = flattenAlpha && !isJpeg && metadata.hasAlpha
    if (flatten || format === 'gif') {
      if (flatten) {
        // Chromium ignores WebP EXIF orientation, so previews and masks use the original pixels.
        if (format !== 'webp') pipeline.autoOrient()
        pipeline.flatten({ background: '#ffffff' })
      }
      const output = await pipeline.png().toBuffer()
      signal?.throwIfAborted()
      return `data:image/png;base64,${output.toString('base64')}`
    }

    if (isJpeg && metadata.gainMap) {
      // Preserve the original pixel coordinates and display orientation so paired masks still align.
      if (metadata.orientation) pipeline.withExif({ IFD0: { Orientation: String(metadata.orientation) } })
      const output = await pipeline.jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer()
      signal?.throwIfAborted()
      return `data:image/jpeg;base64,${output.toString('base64')}`
    }
    return checkGif ? `data:image/${format};base64,${parsed.data}` : image
  } catch (error) {
    signal?.throwIfAborted()
    if ((!checkGif && !checkWebp) || error instanceof PaintingGenerateError) throw error
    throw unsupportedImageError()
  }
}
