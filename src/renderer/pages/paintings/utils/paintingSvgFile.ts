import { ipcApi } from '@renderer/ipc'
import type { FileMetadata } from '@renderer/types/file'
import { createFileEntryHandle } from '@shared/utils/file'

type PaintingFileRef = Pick<FileMetadata, 'id'>

const SVG_SOURCE_CACHE_LIMIT = 16
const svgSourceCache = new Map<string, Promise<string>>()

/** Whether a painting output file is an SVG document. */
export function isSvgPaintingFile(file: Pick<FileMetadata, 'ext'> | undefined): boolean {
  return (file?.ext ?? '').replace(/^\./, '').toLowerCase() === 'svg'
}

/**
 * Output format label for a painting file (`SVG`, `PNG`, ...), or `undefined`
 * when the file carries no extension.
 */
export function paintingFileFormatLabel(file: Pick<FileMetadata, 'ext'> | undefined): string | undefined {
  const ext = (file?.ext ?? '').replace(/^\./, '')
  return ext ? ext.toUpperCase() : undefined
}

/**
 * Read an SVG output's markup from the managed file store. Cached per file id
 * because the artboard, the history strip and the copy/download actions all
 * need the same bytes.
 */
export function readPaintingSvgSource(file: PaintingFileRef): Promise<string> {
  const cached = svgSourceCache.get(file.id)
  if (cached) return cached
  const pending = ipcApi
    .request('file.read', { handle: createFileEntryHandle(file.id), options: { mode: 'full', encoding: 'binary' } })
    .then(({ content }) => new TextDecoder().decode(content))
  // A failed read must stay retryable rather than pin a rejected promise.
  pending.catch(() => svgSourceCache.delete(file.id))
  svgSourceCache.set(file.id, pending)
  if (svgSourceCache.size > SVG_SOURCE_CACHE_LIMIT) {
    const oldest = svgSourceCache.keys().next().value
    if (oldest !== undefined) svgSourceCache.delete(oldest)
  }
  return pending
}

/**
 * `<img>`-safe URL for SVG markup. `file://` URLs for SVG are deliberately
 * withheld by `toSafeFileUrl` (an SVG can carry script); an `<img>` with a
 * `data:` URL renders it with scripting disabled.
 */
export function svgSourceToDataUrl(source: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`
}
