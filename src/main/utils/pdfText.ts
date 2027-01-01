import { createPdfParser } from './pdf'

export function isScannedPdfError(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false
  // anydoc reports scans with a small text overlay (such as page numbers) as ImageBased.
  return (
    error.code === 'needsOcr' ||
    (error.code === 'unsupported' &&
      error.message.startsWith('unsupported input: PDF has no extractable text (ImageBased,'))
  )
}

export function isMalformedPdfError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'malformed'
}

export async function inspectPdfText(pdfBytes: Uint8Array): Promise<{ pageCount: number; hasTextlessPages: boolean }> {
  const parser = await createPdfParser({ data: new Uint8Array(pdfBytes) })
  try {
    const result = await parser.getText()
    return {
      pageCount: result.total,
      hasTextlessPages: result.pages.some((page) => page.text.trim().length === 0)
    }
  } finally {
    await parser.destroy()
  }
}

export async function extractPdfTextLayerMarkdown(pdfBytes: Uint8Array): Promise<string> {
  const parser = await createPdfParser({ data: new Uint8Array(pdfBytes) })
  try {
    const result = await parser.getText()
    return result.pages
      .map((page) => page.text.trim())
      .filter((text) => text.length > 0)
      .join('\n\n')
  } finally {
    await parser.destroy()
  }
}
