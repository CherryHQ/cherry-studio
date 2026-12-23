import { pathToFileURL } from 'node:url'

import type { Canvas, SKRSContext2D } from '@napi-rs/canvas'
import type { LoadParameters } from 'pdf-parse'
import type { PDFPageProxy } from 'pdfjs-dist'

export async function getPdfPageCount(filePath: string): Promise<number> {
  const parser = await createPdfParser({ url: pathToFileURL(filePath).href })
  try {
    const info = await parser.getInfo()
    return info.total
  } finally {
    await parser.destroy()
  }
}

/**
 * Extract text content from PDF data.
 *
 * @param data - PDF content as Uint8Array, ArrayBuffer, base64-encoded string, or URL
 * @returns Extracted text content
 */
export async function extractPdfText(data: Uint8Array | ArrayBuffer | string | URL): Promise<string> {
  if (data instanceof URL) {
    const parser = await createPdfParser({ url: data.href })
    try {
      const result = await parser.getText()
      return result.text
    } finally {
      await parser.destroy()
    }
  }

  let buffer: Uint8Array
  if (typeof data === 'string') {
    // base64 string → Uint8Array
    const binaryString = atob(data)
    buffer = Uint8Array.from(binaryString, (c) => c.charCodeAt(0))
  } else if (data instanceof ArrayBuffer) {
    buffer = new Uint8Array(data)
  } else {
    buffer = data
  }

  const parser = await createPdfParser({ data: buffer })
  try {
    const result = await parser.getText()
    return result.text
  } finally {
    await parser.destroy()
  }
}

/**
 * Build a `PDFParse` wired for Electron main. Callers needing more than plain text
 * (page count via `getInfo()`, page rasters via `getScreenshot()`) go through this
 * so the `CanvasFactory` wiring stays in one place. Always `destroy()` the parser.
 */
export async function createPdfParser(options: LoadParameters) {
  // Loads @napi-rs/canvas DOM globals that pdf-parse expects in Electron main.
  const { CanvasFactory } = await import('pdf-parse/worker')
  const { PDFParse } = await import('pdf-parse')

  return new PDFParse({ ...options, CanvasFactory })
}

/**
 * Render one page as PNG, scaled so its longest edge is `maxEdge`.
 * Returns `null` when pdf.js could not decode or size an image on the page: `getScreenshot()`
 * hides that case and returns the page without the image.
 *
 * Render one page at a time, in a dedicated worker, with a parser that has pdf.js warnings
 * on: this reads them from `console.warn` while the page renders.
 */
export async function renderPdfPage(
  parser: Awaited<ReturnType<typeof createPdfParser>>,
  pageNumber: number,
  maxEdge: number
): Promise<Buffer | null> {
  // `load` is private in pdf-parse, but only the pdf.js page reports failed images.
  const document = await parser['load']()
  const page = await document.getPage(pageNumber)
  const { width, height } = page.getViewport({ scale: 1 })
  const viewport = page.getViewport({ scale: maxEdge / Math.max(width, height) })
  const factory = document.canvasFactory as {
    create: (width: number, height: number) => { canvas: Canvas; context: SKRSContext2D }
    destroy: (target: { canvas: Canvas; context: SKRSContext2D }) => void
  }
  const target = factory.create(viewport.width, viewport.height)
  const warnings = watchDroppedImageWarnings()
  try {
    await page.render({
      canvas: target.canvas as unknown as HTMLCanvasElement,
      canvasContext: target.context as unknown as CanvasRenderingContext2D,
      viewport
    }).promise
    return warnings.failed || (await hasFailedImage(page)) ? null : target.canvas.toBuffer('image/png')
  } finally {
    warnings.stop()
    page.cleanup()
    factory.destroy(target)
  }
}

const DROPPED_IMAGE_WARNING =
  /Unable to decode inline image|Image dimensions are missing|(?:Jpx|Jbig2|Jpeg)(?:Error|Stream)|CCITTFax/

/**
 * pdf.js drops a damaged small inline image, a damaged image mask, or an image without a
 * numeric width and height, and leaves nothing on the page object. A console warning is
 * the only sign of it.
 */
function watchDroppedImageWarnings() {
  const original = console.warn
  const watch = {
    failed: false,
    stop: () => {
      console.warn = original
    }
  }
  console.warn = (...args: unknown[]) => {
    if (DROPPED_IMAGE_WARNING.test(String(args[0]))) watch.failed = true
    original(...args)
  }
  return watch
}

/** pdf.js stores `null` for an image that it could not decode. */
async function hasFailedImage(page: PDFPageProxy): Promise<boolean> {
  if ([...page.objs].some(([, data]) => data === null)) return true
  // Images repeated on several pages are shared by the document, so match them to this page.
  const failed = new Set([...page.commonObjs].filter(([, data]) => data === null).map(([id]) => id))
  if (failed.size === 0) return false
  const { argsArray } = await page.getOperatorList()
  return argsArray.some((args) => Array.isArray(args) && args.some((arg) => failed.has(arg)))
}
