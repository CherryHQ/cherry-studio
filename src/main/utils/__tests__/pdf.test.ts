import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { PDFDocument, PDFName, PDFString } from 'pdf-lib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

import { extractPdfText, getPdfPageCount } from '../pdf'

// Minimal valid PDF with text "Hello"
// Generated from: %PDF-1.0 with a single page containing "Hello"
const MINIMAL_PDF_BASE64 = [
  'JVBERi0xLjAKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAw',
  'IFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFsz',
  'IDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1Bh',
  'Z2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvQ29u',
  'dGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIg',
  'Pj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCAzNSA+PgpzdHJl',
  'YW0KQlQKL0YxIDI0IFRmCjEwMCA3MDAgVGQKKEhlbGxvKSBUagpFVAplbmRz',
  'dHJlYW0KZW5kb2JqCjUgMCBvYmoKPDwgL1R5cGUgL0ZvbnQgL1N1YnR5cGUg',
  'L1R5cGUxIC9CYXNlRm9udCAvSGVsdmV0aWNhID4+CmVuZG9iago4IDAgb2Jq',
  'Cjw8IC9TaXplIDYgL1Jvb3QgMSAwIFIgPj4Kc3RhcnR4cmVmCjQ5MQolJUVP',
  'Rgo='
].join('')

/** A page whose font names the predefined CMap `UniGB-UCS2-H` and embeds neither a font file nor a ToUnicode map. */
async function createPredefinedCMapPdf(text: string): Promise<Uint8Array> {
  const document = await PDFDocument.create()
  const { context } = document
  const descriptor = context.register(
    context.obj({
      Type: 'FontDescriptor',
      FontName: 'STSong-Light',
      Flags: 4,
      FontBBox: [-25, -254, 1000, 880],
      ItalicAngle: 0,
      Ascent: 880,
      Descent: -120,
      CapHeight: 880,
      StemV: 93
    })
  )
  const cidFont = context.register(
    context.obj({
      Type: 'Font',
      Subtype: 'CIDFontType0',
      BaseFont: 'STSong-Light',
      CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('GB1'), Supplement: 4 },
      FontDescriptor: descriptor
    })
  )
  const font = context.register(
    context.obj({
      Type: 'Font',
      Subtype: 'Type0',
      BaseFont: 'STSong-Light',
      Encoding: 'UniGB-UCS2-H',
      DescendantFonts: [cidFont]
    })
  )
  const ucs2 = Array.from(text, (char) => char.charCodeAt(0).toString(16).padStart(4, '0')).join('')
  const page = document.addPage()
  page.node.setFontDictionary(PDFName.of('F1'), font)
  page.node.addContentStream(context.register(context.stream(`BT /F1 14 Tf 72 700 Td <${ucs2}> Tj ET`)))

  return document.save()
}

let tempDir: string

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), 'cherry-pdf-test-'))
})

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

describe('extractPdfText', () => {
  it('should extract text from a base64-encoded PDF', async () => {
    const text = await extractPdfText(MINIMAL_PDF_BASE64)
    expect(text).toContain('Hello')
  })

  it('should extract text from a Uint8Array PDF', async () => {
    const binaryString = atob(MINIMAL_PDF_BASE64)
    const buffer = Uint8Array.from(binaryString, (c) => c.charCodeAt(0))
    const text = await extractPdfText(buffer)
    expect(text).toContain('Hello')
  })

  it('should extract text from an ArrayBuffer PDF', async () => {
    const binaryString = atob(MINIMAL_PDF_BASE64)
    const buffer = Uint8Array.from(binaryString, (c) => c.charCodeAt(0))
    const text = await extractPdfText(buffer.buffer)
    expect(text).toContain('Hello')
  })

  it('should extract CJK text that uses a predefined CMap', async () => {
    vi.spyOn(application, 'getPath').mockImplementation((key) => {
      if (key !== 'feature.pdfjs.cmaps') throw new Error(`Unexpected application.getPath key in test: ${key}`)
      return path.resolve('node_modules', 'pdfjs-dist', 'cmaps')
    })

    const text = await extractPdfText(await createPredefinedCMapPdf('发票合计金额'))
    expect(text).toContain('发票合计金额')
  })

  it('should throw on invalid PDF data', async () => {
    await expect(extractPdfText('not-valid-base64-pdf')).rejects.toThrow()
  })
})

describe('getPdfPageCount', () => {
  it('returns the page count from a real PDF file', async () => {
    const document = await PDFDocument.create()
    document.addPage()
    document.addPage()
    const pdfPath = path.join(tempDir, 'two-pages.pdf')
    await writeFile(pdfPath, await document.save())

    await expect(getPdfPageCount(pdfPath)).resolves.toBe(2)
  })
})
