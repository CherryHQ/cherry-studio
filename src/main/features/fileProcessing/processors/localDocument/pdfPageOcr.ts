import { randomUUID } from 'node:crypto'
import path from 'node:path'

import { application } from '@application'
import { loggerService } from '@logger'
import { ensureDir, remove, removeDir, write } from '@main/utils/file'
import { createPdfParser } from '@main/utils/pdf'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { preprocessImage } from '../../utils/ocr'
import type { FileProcessingExecutionContext } from '../types'

const logger = loggerService.withContext('LocalDocumentPdfPageOcr')

/**
 * Render scale for the page rasters handed to OCR. PDF user space is 72dpi, so
 * 3x lands around 216dpi — enough for PP-OCRv6 to resolve body text without
 * making every page image enormous.
 */
const RENDER_SCALE = 3

/**
 * OCR every page of a scanned PDF and join the recognized text into markdown.
 *
 * Each page is rendered, preprocessed, and written to a job-private temp directory
 * before it is recognized. Pages run one at a time: there is a single inference
 * worker, so concurrency would only queue up inside it while multiplying peak memory.
 *
 * The output carries no page markers. It feeds the same markdown artifact the
 * anydoc path produces, and that artifact gets chunked and embedded downstream —
 * synthetic `## Page N` headings or rules would put structure into the vectors
 * that the document never had.
 */
export async function ocrPdfPagesToMarkdown(
  pdfBytes: Uint8Array,
  pageCount: number,
  executionContext: FileProcessingExecutionContext
): Promise<string> {
  const workDir = AbsoluteFilePathSchema.parse(
    path.join(application.getPath('feature.file_processing.temp'), `local-document-${randomUUID()}`)
  )
  await ensureDir(workDir)

  try {
    const parser = await createPdfParser({ data: pdfBytes })

    try {
      const pages: string[] = []
      let renderedCount = 0
      let recognizedCount = 0

      for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
        executionContext.signal.throwIfAborted()

        const { text, rendered } = await recognizePage(parser, pageNumber, pageCount, workDir, executionContext.signal)
        if (rendered) {
          renderedCount += 1
        }
        if (text.length > 0) {
          recognizedCount += 1
          pages.push(text)
        }

        executionContext.reportProgress(Math.round((pageNumber / pageCount) * 100))
      }

      if (pages.length === 0) {
        // Returning "" here would write an empty markdown artifact that later
        // fails indexing with only "no indexable text" (#24551). Fail the
        // file-processing task instead so the knowledge item surfaces which
        // OCR step produced nothing and what to do about it.
        const pageUnit = pageCount === 1 ? 'page' : 'pages'
        if (renderedCount === 0) {
          logger.warn('Local OCR rendered none of the PDF pages; failing instead of emitting empty markdown', {
            pageCount
          })
          throw new Error(
            `Local OCR could not render any of ${pageCount} PDF ${pageUnit}, so there was nothing to recognize. ` +
              `The file may be corrupted or use an unsupported encoding. ` +
              `If the file opens normally, re-download the local OCR model (Settings → Local Models → OCR) and reindex.`
          )
        }
        logger.warn('Local OCR recognized no text; failing instead of emitting empty markdown', {
          pageCount,
          renderedCount,
          recognizedCount
        })
        throw new Error(
          `Local OCR produced no readable text for ${pageCount} ${pageUnit} ` +
            `(rendered ${renderedCount}/${pageCount}, recognized ${recognizedCount}/${pageCount}). ` +
            `The scan may be blank, too low-contrast, handwritten, or in an unsupported language. ` +
            `If the ${pageCount === 1 ? 'page contains' : 'pages contain'} readable text, re-download the local OCR model (Settings → Local Models → OCR) and reindex. ` +
            `Note: System OCR language settings do not affect local document parsing, which uses the PaddleOCR model.`
        )
      }

      return pages.join('\n\n')
    } finally {
      await parser.destroy()
    }
  } finally {
    await removeDir(workDir)
  }
}

async function recognizePage(
  parser: Awaited<ReturnType<typeof createPdfParser>>,
  pageNumber: number,
  pageCount: number,
  workDir: string,
  signal: AbortSignal
): Promise<{ text: string; rendered: boolean }> {
  const screenshot = await parser.getScreenshot({
    partial: [pageNumber],
    scale: RENDER_SCALE,
    imageBuffer: true,
    imageDataUrl: false
  })
  const rendered = screenshot.pages[0]?.data

  if (!rendered) {
    // pdf-parse skips pages it cannot rasterize; count them so an
    // all-unrenderable document fails loudly below instead of looking like an
    // empty scan. A partially renderable document still indexes the pages
    // that did render.
    logger.warn('Skipping PDF page the rasterizer could not render', { pageNumber, pageCount })
    return { text: '', rendered: false }
  }

  const imagePath = AbsoluteFilePathSchema.parse(path.join(workDir, `page-${pageNumber}.png`))
  await write(imagePath, await preprocessImage(Buffer.from(rendered)))

  try {
    const { text } = await application.get('OcrInferenceService').recognize({ kind: 'path', imagePath }, signal)
    return { text: text.trim(), rendered: true }
  } finally {
    await remove(imagePath)
  }
}
