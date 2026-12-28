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
  // pdf.js requires the trailing slash.
  const wasmUrl = `${application.getPath('feature.pdfjs.wasm')}/`
  const result = await runAttachmentWorker('pdf-page-images', { content, wasmUrl }, signal)
  signal?.throwIfAborted()
  if (result.pages.every((page) => page.image || page.unsendable)) cache.set(cacheKey, result, CACHE_TTL_MS)
  return result
}

/** A note in `parts` at `index`. */
export interface PdfNotePart {
  index: number
  text: string
}

/** A page image in `parts`: its label is at `index` and its file part follows. */
export interface PdfPageImagePart {
  index: number
  pageNumber: number
  label: string
  width: number
  height: number
}

/** Prepare the usual text and model-facing page image parts for a non-native PDF. */
export async function preparePdfPageImageParts(
  entryId: FileEntryId,
  handle: string,
  signal?: AbortSignal
): Promise<{ text: string; parts: UIMessage['parts']; pageImages: PdfPageImagePart[]; notes: PdfNotePart[] }> {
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
    const note = `Page images from PDF "${handle}" could not be read.`
    return { text, parts: [{ type: 'text', text: note }], pageImages: [], notes: [{ index: 0, text: note }] }
  }

  const parts: UIMessage['parts'] = []
  const pageImages: PdfPageImagePart[] = []
  const notes: PdfNotePart[] = []
  const addNote = (text: string) => {
    notes.push({ index: parts.length, text })
    parts.push({ type: 'text', text })
  }
  // One note per PDF, so a long file name is not repeated for every failed page.
  const failedPages: number[] = []
  for (const { pageNumber, image } of result.pages) {
    if (image) {
      const { data, width, height } = image
      const label = `[PDF "${handle}" page ${pageNumber}]`
      pageImages.push({ index: parts.length, pageNumber, label, width, height })
      parts.push(
        { type: 'text', text: label },
        { type: 'file', mediaType: 'image/jpeg', url: `data:image/jpeg;base64,${Buffer.from(data).toString('base64')}` }
      )
    } else {
      failedPages.push(pageNumber)
    }
  }
  if (failedPages.length) {
    addNote(`Pages of PDF "${handle}" that could not be sent as images: ${failedPages.join(', ')}.`)
  }
  if (result.omittedPageCount) {
    addNote(
      `PDF "${handle}" reached the page image limit. Remaining pages without extractable text: ${result.omittedPageCount}.`
    )
  }
  return { text: result.text, parts, pageImages, notes }
}
