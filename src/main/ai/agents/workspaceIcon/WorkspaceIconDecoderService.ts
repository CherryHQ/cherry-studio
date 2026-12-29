import { fileTypeFromBuffer } from 'file-type'
import type { Sharp } from 'sharp'

import { Mutex } from '@shared/utils/async'
import { KB } from '@shared/utils/constants'
import { iconFormat, WORKSPACE_ICON_EDGE, WORKSPACE_ICON_MAX_PIXELS } from '@shared/utils/workspaceIcon'

import { readIconFrames, unpackIconDib } from './iconContainers'
import { ICON_LIMITS } from './types'
import { sanitizeWorkspaceSvg } from './workspaceSvg'

export const MAX_THUMBNAIL_BYTES = 32 * KB
const MAX_FRAME_ATTEMPTS = 8

export interface IconImage {
  thumbnail: Buffer
  width: number
  height: number
}

async function encodeThumbnail(
  image: Sharp,
  format: string,
  maxPixels: number,
  isCache: boolean,
  signal: AbortSignal,
  frame?: Pick<IconImage, 'width' | 'height'>
): Promise<IconImage | null> {
  const meta = await image.metadata().catch(() => null)
  signal.throwIfAborted()
  if (!meta || meta.format !== format || (meta.pages ?? 1) !== 1) return null
  const { width, height } = meta
  if (
    !width ||
    !height ||
    width * height > maxPixels ||
    (frame && (frame.width !== width || frame.height !== height)) ||
    (isCache && (width > WORKSPACE_ICON_EDGE || height > WORKSPACE_ICON_EDGE))
  ) {
    return null
  }

  const thumbnail = await image
    .rotate()
    .resize(WORKSPACE_ICON_EDGE, WORKSPACE_ICON_EDGE, { fit: 'inside', withoutEnlargement: true })
    .webp({ lossless: true })
    .toBuffer()
    .catch(() => null)
  signal.throwIfAborted()
  return thumbnail && thumbnail.length <= MAX_THUMBNAIL_BYTES ? { thumbnail, ...meta.autoOrient } : null
}

class WorkspaceIconDecoderService {
  private readonly decoder = new Mutex()

  /** Keep the native decoder slot until decoding or composition settles, even after cancellation. */
  runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.decoder.runExclusive(operation)
  }

  decodeIcon(
    path: string,
    bytes: Buffer,
    signal: AbortSignal,
    source: 'project' | 'cache' = 'project'
  ): Promise<IconImage | null> {
    return this.runExclusive(async () => {
      signal.throwIfAborted()
      const format = iconFormat(path)
      const isCache = source === 'cache'
      const maxPixels = isCache ? WORKSPACE_ICON_EDGE ** 2 : WORKSPACE_ICON_MAX_PIXELS
      if (
        !format ||
        bytes.length === 0 ||
        bytes.length > (isCache ? MAX_THUMBNAIL_BYTES : ICON_LIMITS.imageBytes) ||
        (isCache && format !== 'webp')
      ) {
        return null
      }

      if (format === 'ico' || format === 'icns') {
        const frames = readIconFrames(format, bytes)
        if (frames.length === 0) return null
        const sharp = (await import('sharp')).default
        const options = { limitInputPixels: maxPixels, failOn: 'warning' } as const
        let totalPixels = 0
        for (const frame of frames.slice(0, MAX_FRAME_ATTEMPTS)) {
          signal.throwIfAborted()
          const { width, height } = frame
          totalPixels += width * height
          if (totalPixels > maxPixels) break
          const pixels = frame.kind === 'dib' ? unpackIconDib(frame) : frame.bytes
          if (!pixels) continue
          const image = sharp(
            pixels,
            frame.kind === 'dib' ? { ...options, raw: { width, height, channels: 4 } } : options
          )
          const result = await encodeThumbnail(
            image,
            frame.kind === 'dib' ? 'raw' : 'png',
            maxPixels,
            isCache,
            signal,
            frame
          )
          if (result) return result
        }
        return null
      }

      const svg = format === 'svg' ? sanitizeWorkspaceSvg(bytes) : undefined
      if (svg === null) return null
      if (!svg) {
        // Reject containers like APNG before sharp can silently select their first frame.
        const type = await fileTypeFromBuffer(bytes).catch(() => undefined)
        if (type?.mime !== 'image/' + format) return null
      }

      const sharp = (await import('sharp')).default
      signal.throwIfAborted()
      const image = sharp(svg?.bytes ?? bytes, { limitInputPixels: maxPixels, failOn: 'warning' })
      const result = await encodeThumbnail(image, format, maxPixels, isCache, signal)
      return result && svg ? { thumbnail: result.thumbnail, width: svg.width, height: svg.height } : result
    })
  }
}

export const workspaceIconDecoderService = new WorkspaceIconDecoderService()
