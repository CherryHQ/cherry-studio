import { application } from '@application'
import { loggerService } from '@logger'
import { downloadImageAsBase64 } from '@main/utils/downloadAsBase64'
import type { FileEntry } from '@shared/data/types/file'
import { Base64StringSchema } from '@shared/types/file'
import { parseDataUrl } from '@shared/utils/dataUrl'

const logger = loggerService.withContext('imageResults')

export function assertImageRequestActive(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException('Image generation aborted', 'AbortError')
}

export async function discardImageResults(files: readonly FileEntry[]): Promise<void> {
  for (const file of files) {
    try {
      await application.get('FileManager').discardUnreferencedEntry(file.id)
    } catch (error) {
      logger.warn('Failed to compensate an undelivered image; automatic cleanup will retry', { fileId: file.id, error })
    }
  }
}

/** SDK data URLs are already materialized; transport URLs download here exactly once. */
export async function stageImageResults(
  urls: readonly string[],
  signal: AbortSignal | undefined
): Promise<FileEntry[]> {
  const files: FileEntry[] = []
  try {
    for (const url of urls) {
      assertImageRequestActive(signal)
      let data: string
      if (url.startsWith('data:')) {
        const parsed = parseDataUrl(url)
        data = parsed?.isBase64 ? `data:${parsed.mediaType ?? 'application/octet-stream'};base64,${parsed.data}` : url
      } else {
        // Omit fetch so Electron's net.request redirect handler follows 3xx hops with SSRF checks.
        const downloaded = await downloadImageAsBase64(url, { signal })
        assertImageRequestActive(signal)
        if (!downloaded) continue
        data = `data:${downloaded.media_type};base64,${downloaded.data}`
      }
      assertImageRequestActive(signal)
      files.push(
        await application.get('FileManager').createInternalEntry({
          source: 'base64',
          data: Base64StringSchema.parse(data),
          cleanupPolicy: 'delete_when_unreferenced'
        })
      )
    }
    assertImageRequestActive(signal)
    if (files.length === 0) throw new Error('Image generation returned no persistable images')
    if (files.length < urls.length)
      logger.warn('Some generated images could not be downloaded', { requested: urls.length, saved: files.length })
    return files
  } catch (error) {
    await discardImageResults(files)
    throw error
  }
}
