export const MAX_IMAGE_EDIT_INPUT_PIXELS = 100_000_000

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
    const match = /^data:[^,]*;base64,/i.exec(image)
    if (!match) {
      normalized.push(image)
      continue
    }

    const bytes = Buffer.from(image.slice(match[0].length), 'base64')
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    const inspectAlpha = flattenBaseImageAlpha && index === 0 && !isJpeg
    if (!isJpeg && !inspectAlpha) {
      normalized.push(image)
      continue
    }

    const sharp = (await import('sharp')).default
    signal?.throwIfAborted()
    const pipeline = sharp(bytes, { limitInputPixels: MAX_IMAGE_EDIT_INPUT_PIXELS })
    let metadata: Awaited<ReturnType<typeof pipeline.metadata>>
    try {
      metadata = await pipeline.metadata()
    } catch (error) {
      // Tag Sharp's pixel-limit rejection as local so renderer mapping never misattributes a remote provider error.
      if (error instanceof Error && error.message === 'Input image exceeds pixel limit') {
        Object.assign(error, { errorSource: 'local' as const })
      }
      throw error
    }
    signal?.throwIfAborted()
    /**
     * @quirk nano-banana-3-rgba-and-chromium-webp-exif: Flatten alpha on white for Nano Banana 3 masks and skip autoOrient for WebP
     * @why Google rejects RGBA base images with 400 and Chromium ignores WebP EXIF orientation, so rotating WebP in Sharp misaligns BASE_IMAGE with MASK
     * @revisit When Google accepts RGBA masked base images or Chromium applies EXIF orientation to WebP images
     */
    if (inspectAlpha && metadata.hasAlpha) {
      if (metadata.format !== 'webp') pipeline.autoOrient()
      const output = await pipeline.flatten({ background: '#ffffff' }).png().toBuffer()
      signal?.throwIfAborted()
      normalized.push(`data:image/png;base64,${output.toString('base64')}`)
      continue
    }

    if (!isJpeg || !metadata.gainMap) {
      normalized.push(image)
      continue
    }

    // Preserve the original pixel coordinates and display orientation so paired masks still align.
    if (metadata.orientation) pipeline.withExif({ IFD0: { Orientation: String(metadata.orientation) } })
    const output = await pipeline.jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer()
    signal?.throwIfAborted()
    normalized.push(`data:image/jpeg;base64,${output.toString('base64')}`)
  }
  return normalized
}
