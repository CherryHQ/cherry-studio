import { createPdfParser, renderPdfPage } from './pdf'

const MAX_PDF_PAGE_IMAGES = 10
const MAX_IMAGE_EDGE = 1800
const MAX_IMAGE_BYTES = 512 * 1024
/** `VerbosityLevel.WARNINGS`. pdf-parse turns warnings off, but `renderPdfPage` needs them. */
const PDFJS_WARNINGS = 1

export interface PdfPageImage {
  pageNumber: number
  image?: { data: Uint8Array; width: number; height: number }
  /** The same file bytes always give no image, so a retry cannot help. */
  unsendable?: true
}

export interface PdfPageImages {
  text: string
  pages: PdfPageImage[]
  omittedPageCount: number
}

/** Extract text and render a bounded set of pages with no extractable text. */
export async function renderImageOnlyPdfPages(content: Uint8Array, wasmUrl: string): Promise<PdfPageImages> {
  const parser = await createPdfParser({ data: content, wasmUrl, verbosity: PDFJS_WARNINGS })
  try {
    const { text, pages } = await parser.getText()
    const candidates = pages.filter((page) => !page.text.trim())
    const selected = candidates.slice(0, MAX_PDF_PAGE_IMAGES).map((page) => page.num)
    const result: PdfPageImages = {
      text: text.trim(),
      pages: [],
      omittedPageCount: candidates.length - selected.length
    }
    if (!selected.length) return result

    const { default: sharp } = await import('sharp')
    for (const pageNumber of selected) {
      const page: PdfPageImage = { pageNumber }
      try {
        const png = await renderPdfPage(parser, pageNumber, MAX_IMAGE_EDGE)
        if (png) {
          const { data, info } = await sharp(png).jpeg({ quality: 80 }).toBuffer({ resolveWithObject: true })
          if (data.length <= MAX_IMAGE_BYTES) page.image = { data, width: info.width, height: info.height }
        }
        if (!page.image) page.unsendable = true
      } catch {
        // Keep other pages usable when one page fails to render.
      }
      result.pages.push(page)
    }
    return result
  } finally {
    await parser.destroy()
  }
}
