import { isAbortError } from '@ai-sdk/provider-utils'
import type { UIMessage } from 'ai'

import { application } from '@application'
import { loggerService } from '@logger'
import type { PdfPageImages } from '@main/utils/pdfPageImages'
import type { FileEntryId } from '@shared/data/types/file'

import { extractDocumentText } from './attachmentTextExtraction'
import { runAttachmentWorker } from './attachmentWorkerClient'

const logger = loggerService.withContext('ai:pdfPageImages')
const CACHE_TTL_MS = 30 * 60 * 1000

async function loadPdfPageImages(entryId: FileEntryId, signal?: AbortSignal): Promise<PdfPageImages> {
  signal?.throwIfAborted()
  const fileManager = application.get('FileManager')
  const cache = application.get('CacheService')
  const version = await fileManager.getVersion(entryId)
  signal?.throwIfAborted()
  const cacheKey = `pdf-page-images:${entryId}:${version.mtime}:${version.size}`
  const cached = cache.get<PdfPageImages>(cacheKey)
  if (cached !== undefined) return cached

  const { content } = await fileManager.read(entryId, { encoding: 'binary' })
  const result = await runAttachmentWorker('pdf-page-images', { content }, signal)
  signal?.throwIfAborted()
  if (result.pages.every((page) => page.data)) cache.set(cacheKey, result, CACHE_TTL_MS)
  return result
}

/** Prepare the usual text and model-facing page image parts for a non-native PDF. */
export async function preparePdfPageImageParts(
  entryId: FileEntryId,
  handle: string,
  signal?: AbortSignal
): Promise<{ text: string; parts: UIMessage['parts'] }> {
  let result: PdfPageImages
  try {
    result = await loadPdfPageImages(entryId, signal)
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    logger.warn('Could not prepare PDF page images', { entryId, error })

    let text = ''
    try {
      text = (await extractDocumentText(entryId, { signal })) ?? ''
    } catch (textError) {
      if (signal?.aborted || isAbortError(textError)) throw textError
      logger.warn('Could not extract PDF text', { entryId, error: textError })
    }
    return {
      text,
      parts: [{ type: 'text', text: `Page images from PDF "${handle}" could not be read.` }]
    }
  }

  const parts: UIMessage['parts'] = []
  for (const { pageNumber, data } of result.pages) {
    if (data) {
      parts.push(
        { type: 'text', text: `[PDF "${handle}" page ${pageNumber}]` },
        { type: 'file', mediaType: 'image/jpeg', url: `data:image/jpeg;base64,${Buffer.from(data).toString('base64')}` }
      )
    } else {
      parts.push({ type: 'text', text: `Page ${pageNumber} of PDF "${handle}" could not be sent as an image.` })
    }
  }
  if (result.omittedPageCount) {
    parts.push({
      type: 'text',
      text: `PDF "${handle}" reached the page image limit. Remaining pages without extractable text: ${result.omittedPageCount}.`
    })
  }
  return { text: result.text, parts }
}
