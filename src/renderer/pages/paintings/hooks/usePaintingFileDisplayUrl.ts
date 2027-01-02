import { useEffect, useState } from 'react'

import { loggerService } from '@logger'
import type { FileMetadata } from '@renderer/types/file'

import { getPaintingFileUrl } from '../utils/paintingFileUrl'
import { isSvgPaintingFile, readPaintingSvgSource, svgSourceToDataUrl } from '../utils/paintingSvgFile'

const logger = loggerService.withContext('paintings/usePaintingFileDisplayUrl')

/**
 * Renderable `<img src>` for a painting output file. Raster files resolve
 * synchronously to their `file://` URL; SVG files resolve asynchronously to a
 * `data:` URL of their markup, `undefined` while pending, or `null` if the read failed.
 */
export function usePaintingFileDisplayUrl(file: FileMetadata | undefined): string | null | undefined {
  const svg = isSvgPaintingFile(file)
  const fileId = file?.id
  const [svgUrl, setSvgUrl] = useState<{ fileId: string; url: string | null } | null>(null)

  useEffect(() => {
    if (!svg || !fileId) return
    let active = true
    readPaintingSvgSource({ id: fileId })
      .then((source) => {
        if (active) setSvgUrl({ fileId, url: svgSourceToDataUrl(source) })
      })
      .catch((error) => {
        if (active) setSvgUrl({ fileId, url: null })
        logger.warn('Failed to read SVG painting output', { fileId, error })
      })
    return () => {
      active = false
    }
  }, [fileId, svg])

  if (!file) return undefined
  if (!svg) return getPaintingFileUrl(file)
  return svgUrl?.fileId === file.id ? svgUrl.url : undefined
}
