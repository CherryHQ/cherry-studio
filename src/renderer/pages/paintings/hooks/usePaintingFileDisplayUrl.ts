import { useEffect, useState } from 'react'

import { loggerService } from '@logger'
import type { FileMetadata } from '@renderer/types/file'

import { getPaintingFileUrl } from '../utils/paintingFileUrl'
import { isSvgPaintingFile, readPaintingSvgSource, svgSourceToDataUrl } from '../utils/paintingSvgFile'

const logger = loggerService.withContext('paintings/usePaintingFileDisplayUrl')

/**
 * Renderable `<img src>` for a painting output file. Raster files resolve
 * synchronously to their `file://` URL; SVG files resolve asynchronously to a
 * `data:` URL of their markup (see `svgSourceToDataUrl`), `undefined` until read.
 */
export function usePaintingFileDisplayUrl(file: FileMetadata | undefined): string | undefined {
  const svg = isSvgPaintingFile(file)
  const fileId = file?.id
  const fileName = file?.name
  const [svgUrl, setSvgUrl] = useState<{ fileId: string; url: string } | null>(null)

  useEffect(() => {
    if (!svg || !fileId || !fileName) return
    let active = true
    readPaintingSvgSource({ id: fileId, name: fileName })
      .then((source) => {
        if (active) setSvgUrl({ fileId, url: svgSourceToDataUrl(source) })
      })
      .catch((error) => logger.warn('Failed to read SVG painting output', { fileId, error }))
    return () => {
      active = false
    }
  }, [fileId, fileName, svg])

  if (!file) return undefined
  if (!svg) return getPaintingFileUrl(file)
  return svgUrl?.fileId === file.id ? svgUrl.url : undefined
}
