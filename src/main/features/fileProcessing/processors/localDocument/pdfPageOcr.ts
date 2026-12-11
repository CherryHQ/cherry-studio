import { randomUUID } from 'node:crypto'
import path from 'node:path'

import { application } from '@application'
import { loggerService } from '@logger'
import type { OcrLine } from '@main/ai/localModel'
import { t } from '@main/i18n'
import { ensureDir, remove, removeDir, write } from '@main/utils/file'
import { createPdfParser } from '@main/utils/pdf'
import type { LocalOcrModelBundleId } from '@shared/data/presets/localModel'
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

const MIN_BODY_BOX_PX = 12
const SHORT_PAGE_BOXES = 6
const MIN_BODY_BOXES = 8
const MIN_COLLAPSED_BOXES = 6
const MIN_COLLAPSED_RATIO = 0.65
const MAX_LETTER_BOX_RATIO = 0.15
const WIDE_LINE_ASPECT_RATIO = 4
const MAX_SPARSE_NON_LETTER_DENSITY = 0.35
const MAX_WEAK_LETTER_CONFIDENCE = 0.7

function countNonSpaceChars(text: string): number {
  return [...text.replace(/\s+/g, '')].length
}

function isCollapsedBodyBox(run: OcrLine): boolean {
  const trimmed = run.text.trim()
  if (trimmed.length === 0) return true
  if (typeof run.confidence === 'number' && Number.isFinite(run.confidence) && run.confidence <= 0) return true
  if (/\p{L}/u.test(trimmed)) return false

  const aspect = run.box.width / run.box.height
  if (aspect < WIDE_LINE_ASPECT_RATIO) return false

  // DBNet can merge a full line into one box, and CTC confidence reflects only surviving tokens.
  // Sparse punctuation or clause numbers in a wide box can therefore have high confidence.
  const nonSpaceChars = countNonSpaceChars(trimmed)
  return nonSpaceChars / aspect < MAX_SPARSE_NON_LETTER_DENSITY
}

function isWeakWideLetterBox(run: OcrLine): boolean {
  const aspect = run.box.width / run.box.height
  const letterCount = run.text.match(/\p{L}/gu)?.length ?? 0
  return (
    aspect >= WIDE_LINE_ASPECT_RATIO &&
    letterCount > 0 &&
    typeof run.confidence === 'number' &&
    Number.isFinite(run.confidence) &&
    run.confidence <= MAX_WEAK_LETTER_CONFIDENCE &&
    countNonSpaceChars(run.text) / aspect <= 0.85
  )
}

function hasUnrecognizedPageText(lines: OcrLine[][]): boolean {
  const bodyBoxes = lines.flat().filter((run) => run.box.height >= MIN_BODY_BOX_PX && run.box.width >= MIN_BODY_BOX_PX)

  if (bodyBoxes.length < SHORT_PAGE_BOXES) return false

  // An uncovered page can emit a few low-confidence letters in every wide line.
  if (bodyBoxes.every(isWeakWideLetterBox)) return true

  if (bodyBoxes.length < MIN_BODY_BOXES) {
    // A short scan can leave wide fragments and one readable header or ID.
    const wideCollapsedCount = bodyBoxes.filter(
      (run) => run.box.width / run.box.height >= WIDE_LINE_ASPECT_RATIO && isCollapsedBodyBox(run)
    ).length
    return wideCollapsedCount >= bodyBoxes.length - 1
  }

  let collapsedCount = 0
  let letterBoxCount = 0

  for (const run of bodyBoxes) {
    if (isCollapsedBodyBox(run)) {
      collapsedCount++
    } else if (/\p{L}/u.test(run.text)) {
      letterBoxCount++
    }
  }

  return (
    collapsedCount >= MIN_COLLAPSED_BOXES &&
    collapsedCount / bodyBoxes.length >= MIN_COLLAPSED_RATIO &&
    letterBoxCount / bodyBoxes.length <= MAX_LETTER_BOX_RATIO
  )
}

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
  ocrModelId: LocalOcrModelBundleId,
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

        const { text, rendered } = await recognizePage(
          parser,
          pageNumber,
          pageCount,
          workDir,
          executionContext.signal,
          ocrModelId
        )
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
        if (renderedCount === 0) {
          logger.warn('Local OCR rendered none of the PDF pages; failing instead of emitting empty markdown', {
            pageCount
          })
          throw new Error(
            `Local OCR could not render any of ${pageCount} PDF pages, so there was nothing to recognize. ` +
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
          `Local OCR produced no readable text for ${pageCount} pages ` +
            `(rendered ${renderedCount}/${pageCount}, recognized ${recognizedCount}/${pageCount}). ` +
            `The scan may be blank, too low-contrast, handwritten, or in an unsupported language. ` +
            `If the pages contain readable text, re-download the local OCR model (Settings → Local Models → OCR) and reindex. ` +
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
  signal: AbortSignal,
  ocrModelId: LocalOcrModelBundleId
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
    const { text, lines } = await application
      .get('OcrInferenceService')
      .recognize({ kind: 'path', imagePath }, signal, ocrModelId)
    if (hasUnrecognizedPageText(lines)) {
      // Detection found text but the model's dictionary cannot read this script, so
      // `text` holds only the surviving digits and punctuation. Say so instead of
      // handing the stripped fragments on as the page's content.
      return { text: t('file_processing.notices.local_ocr_unsupported_script', { page: pageNumber }), rendered: true }
    }
    return { text: text.trim(), rendered: true }
  } finally {
    await remove(imagePath)
  }
}
