import { createPdfParser } from './pdf'

const MAX_PDF_PAGE_IMAGES = 10
const MAX_IMAGE_EDGE = 1800
const MAX_IMAGE_BYTES = 512 * 1024

export interface PdfPageImages {
  text: string
  pages: { pageNumber: number; data?: Uint8Array }[]
  omittedPageCount: number
}

/** Extract text and render a bounded set of pages with no extractable text. */
export async function renderImageOnlyPdfPages(content: Uint8Array): Promise<PdfPageImages> {
  const parser = await createPdfParser({ data: content })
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

    const { pages: dimensions } = await parser.getInfo({ parsePageInfo: true, partial: selected })
    const { default: sharp } = await import('sharp')
    for (const { pageNumber, width, height } of dimensions) {
      const page: PdfPageImages['pages'][number] = { pageNumber }
      try {
        const scale = MAX_IMAGE_EDGE / Math.max(width, height)
        const { pages: screenshots } = await parser.getScreenshot({
          partial: [pageNumber],
          scale,
          imageDataUrl: false
        })
        const jpeg = await sharp(screenshots[0].data).jpeg({ quality: 80 }).toBuffer()
        if (jpeg.length <= MAX_IMAGE_BYTES) page.data = jpeg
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
