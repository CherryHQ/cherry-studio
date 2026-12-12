import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { isScannedPdfError } from '@main/utils/pdfText'
import { FileProcessorMergedSchema, PRESETS_FILE_PROCESSORS } from '@shared/data/presets/fileProcessing'
import { FileInfoSchema } from '@shared/types/file'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'LocalModelService') return { isDefaultModelReady: () => true }
    return originalGet(name)
  })
  return result
})

import { localDocumentToMarkdownHandler } from '../documentToMarkdown/handler'

const hasNativeBinding =
  ((process.platform === 'darwin' || process.platform === 'linux') &&
    (process.arch === 'arm64' || process.arch === 'x64')) ||
  (process.platform === 'win32' && process.arch === 'x64')

/**
 * Assemble a one-page PDF from raw objects, fixing up the xref offsets. Built in
 * code rather than committed as a binary so the fixture stays inspectable.
 */
function buildPdf(objects: Buffer[], trailerEntries = ''): Buffer {
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n')]
  const offsets: number[] = []
  let offset = chunks[0].length

  objects.forEach((body, index) => {
    const object = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')])
    offsets.push(offset)
    offset += object.length
    chunks.push(object)
  })

  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const entry of offsets) {
    xref += `${entry.toString().padStart(10, '0')} 00000 n \n`
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${trailerEntries} >>\nstartxref\n${offset}\n%%EOF\n`
  chunks.push(Buffer.from(xref))

  return Buffer.concat(chunks)
}

function stream(dict: string, body: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`<< ${dict} /Length ${body.length} >>\nstream\n`),
    body,
    Buffer.from('\nendstream')
  ])
}

/** A grayscale scan with an optional selectable page number. */
function createScannedPdf(withPageNumber = false): Buffer {
  const size = 64
  const pixels = Buffer.alloc(size * size, 0xff)
  for (let row = 20; row < 44; row++) {
    pixels.fill(0x20, row * size, row * size + size)
  }

  return buildPdf([
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 552 552] ' +
        '/Resources << /XObject << /Im0 4 0 R >> /Font << /F1 6 0 R >> >> /Contents 5 0 R >>'
    ),
    stream(
      `/Type /XObject /Subtype /Image /Width ${size} /Height ${size} /ColorSpace /DeviceGray /BitsPerComponent 8`,
      pixels
    ),
    stream(
      '',
      Buffer.from(
        'q 480 0 0 480 36 36 cm /Im0 Do Q\n' + (withPageNumber ? 'BT /F1 9 Tf 250 10 Td (Page 1) Tj ET\n' : '')
      )
    ),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  ])
}

/** The same page shape, but carrying a real text run. */
function createTextPdf(trailerEntries?: string): Buffer {
  return buildPdf(
    [
      Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
      Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
      Buffer.from(
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
          '/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'
      ),
      Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
      stream('', Buffer.from('BT /F1 24 Tf 72 700 Td (Smoke title) Tj ET\n'))
    ],
    trailerEntries
  )
}

async function convert(bytes: Buffer): Promise<Error | string> {
  const { toMarkdownBytes } = await import('@firecrawl/anydoc')
  try {
    return await toMarkdownBytes(bytes)
  } catch (error) {
    return error as Error
  }
}

// Exercise the native error contract so upgrades cannot silently break OCR routing.
describe.skipIf(!hasNativeBinding)('anydoc scanned-PDF detection', () => {
  it('routes a text-free PDF to OCR', async () => {
    const result = await convert(createScannedPdf())

    expect(result).toBeInstanceOf(Error)
    expect(result).toMatchObject({ code: 'needsOcr', pages: [1], pageCount: 1 })
    expect(isScannedPdfError(result)).toBe(true)
  })

  it('converts a PDF with a text layer instead of erroring', async () => {
    const result = await convert(createTextPdf())

    expect(result).not.toBeInstanceOf(Error)
    expect(result).toContain('Smoke title')
  })

  it('converts a readable PDF when anydoc cannot extract its text', async () => {
    const bytes = createTextPdf(' /Encrypt null')
    const directory = await mkdtemp(join(tmpdir(), 'cherry-local-document-'))
    try {
      const path = join(directory, 'text.pdf')
      await writeFile(path, bytes)
      const file = FileInfoSchema.parse({
        path,
        name: 'text',
        ext: 'pdf',
        mime: 'application/pdf',
        type: 'document',
        size: bytes.length,
        createdAt: 1,
        modifiedAt: 1
      })
      const config = FileProcessorMergedSchema.parse(
        PRESETS_FILE_PROCESSORS.find((preset) => preset.id === 'local-document')
      )
      const prepared = await localDocumentToMarkdownHandler.prepare(file, config)
      if (prepared.mode !== 'background') throw new Error('Expected a background job')

      await expect(
        prepared.execute({ signal: new AbortController().signal, reportProgress: () => {} })
      ).resolves.toEqual({ kind: 'markdown', markdownContent: 'Smoke title' })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('routes a scanned page with a selectable page number to OCR', async () => {
    expect(isScannedPdfError(await convert(createScannedPdf(true)))).toBe(true)
  })

  it.each([
    ['a structurally broken PDF', Buffer.from('%PDF-1.4\ngarbage')],
    ['a file that is not a PDF at all', Buffer.from('not a pdf at all')]
  ])('does not route %s to OCR', async (_label, bytes) => {
    const result = await convert(bytes)

    expect(result).toBeInstanceOf(Error)
    expect(isScannedPdfError(result)).toBe(false)
  })
})
