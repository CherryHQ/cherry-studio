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
 * Returns `null` when pdf.js could not decode an image on the page: `getScreenshot()`
 * hides that case and returns the page without the image.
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
  try {
    await page.render({
      canvas: target.canvas as unknown as HTMLCanvasElement,
      canvasContext: target.context as unknown as CanvasRenderingContext2D,
      viewport
    }).promise
    return (await hasFailedImage(page)) ? null : target.canvas.toBuffer('image/png')
  } finally {
    page.cleanup()
    factory.destroy(target)
  }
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
