import type * as FsPromises from 'node:fs/promises'
import path from 'node:path'

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { OcrLine } from '@main/ai/localModel'
import { t } from '@main/i18n'
import type * as MainFileUtils from '@main/utils/file'
import type { FileProcessorMerged } from '@shared/data/presets/fileProcessing'
import { FileInfoSchema } from '@shared/types/file'

const {
  tempRoot,
  recognizeMock,
  isLocalModelReadyMock,
  toMarkdownBytesMock,
  formatFromExtensionMock,
  getTextMock,
  getScreenshotMock,
  destroyMock,
  readFileMock,
  ensureDirMock,
  removeDirMock,
  removeMock,
  writeMock,
  preprocessImageMock
} = vi.hoisted(() => ({
  // The shared application mock hands back a POSIX `/mock/...` root, which `path.join`
  // turns into a drive-less `\mock\...` on Windows — and `AbsoluteFilePathSchema` rejects
  // that. Override the one path the handler uses so it stays absolute on both platforms.
  tempRoot: process.platform === 'win32' ? 'C:\\mock\\file-processing-temp' : '/mock/file-processing-temp',
  recognizeMock: vi.fn(),
  isLocalModelReadyMock: vi.fn(),
  toMarkdownBytesMock: vi.fn(),
  formatFromExtensionMock: vi.fn(),
  getTextMock: vi.fn(),
  getScreenshotMock: vi.fn(),
  destroyMock: vi.fn(),
  readFileMock: vi.fn(),
  ensureDirMock: vi.fn(),
  removeDirMock: vi.fn(),
  removeMock: vi.fn(),
  writeMock: vi.fn(),
  preprocessImageMock: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'OcrInferenceService') return { recognize: recognizeMock }
    if (name === 'LocalModelService') return { isModelReady: isLocalModelReadyMock }
    return originalGet(name)
  })
  const originalGetPath = result.application.getPath.getMockImplementation()!
  result.application.getPath.mockImplementation((key: string, filename?: string) =>
    key === 'feature.file_processing.temp' ? tempRoot : originalGetPath(key, filename)
  )
  return result
})

vi.mock('@firecrawl/anydoc', () => ({
  toMarkdownBytes: toMarkdownBytesMock,
  formatFromExtension: formatFromExtensionMock
}))

vi.mock('@main/utils/pdf', () => ({
  createPdfParser: vi.fn(async () => ({
    getText: getTextMock,
    getScreenshot: getScreenshotMock,
    destroy: destroyMock
  }))
}))

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof FsPromises>()),
  readFile: readFileMock
}))

vi.mock('@main/utils/file', async (importOriginal) => ({
  ...(await importOriginal<typeof MainFileUtils>()),
  ensureDir: ensureDirMock,
  remove: removeMock,
  removeDir: removeDirMock,
  write: writeMock
}))

vi.mock('../../../utils/ocr', () => ({ preprocessImage: preprocessImageMock }))

import { isScannedPdfError } from '@main/utils/pdfText'

import { localDocumentToMarkdownHandler } from '../documentToMarkdown/handler'

const PDF_BYTES = Buffer.from('%PDF-1.7 fake')

const config = { id: 'local-document', type: 'builtin', capabilities: [] } as unknown as FileProcessorMerged

function createFile(ext: string | null, name = 'input') {
  return FileInfoSchema.parse({
    path: `/tmp/${name}${ext ? `.${ext}` : ''}`,
    name,
    size: 1024,
    ext,
    mime: 'application/pdf',
    type: 'document',
    createdAt: 1,
    modifiedAt: 1
  })
}

const pdfFile = createFile('pdf')

function anydocError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

const SCANNED_PDF_ERROR = anydocError('needsOcr', 'page 1 of 3 needs OCR')

describe('isScannedPdfError', () => {
  it('recognizes the OCR error code independently of its message', () => {
    expect(isScannedPdfError(anydocError('needsOcr', 'image-only page'))).toBe(true)
  })

  it.each([
    undefined,
    null,
    'OCR is required',
    { code: 'needsOcr' },
    new Error('OCR is required'),
    anydocError('unsupported', 'PDF has no extractable text (Scanned, 0 pages): OCR is required'),
    anydocError('encrypted', 'OCR is required')
  ])('does not infer a scanned PDF from an unrelated rejection: %j', (error) => {
    expect(isScannedPdfError(error)).toBe(false)
  })
})

async function prepareBackground(file = pdfFile, signal?: AbortSignal) {
  const prepared = await localDocumentToMarkdownHandler.prepare(file, config, signal)
  if (prepared.mode !== 'background') {
    throw new Error('Expected local document handler to prepare a background task')
  }
  return prepared
}

describe('localDocumentToMarkdownHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    isLocalModelReadyMock.mockReturnValue(true)
    formatFromExtensionMock.mockReturnValue('pdf')
    readFileMock.mockResolvedValue(PDF_BYTES)
    getTextMock.mockResolvedValue({
      total: 3,
      pages: [
        { num: 1, text: 'one' },
        { num: 2, text: 'two' },
        { num: 3, text: 'three' }
      ]
    })
    preprocessImageMock.mockImplementation(async (buffer: Buffer) => buffer)
    ensureDirMock.mockResolvedValue(undefined)
    removeMock.mockResolvedValue(undefined)
    removeDirMock.mockResolvedValue(undefined)
    writeMock.mockResolvedValue(undefined)
    destroyMock.mockResolvedValue(undefined)
  })

  describe('prepare', () => {
    it('rejects a non-PDF document', async () => {
      await expect(prepareBackground(createFile('docx'))).rejects.toThrow(
        'Local document processing only supports PDF files, got docx'
      )
    })

    it('rejects a file with no extension', async () => {
      await expect(prepareBackground(createFile(null))).rejects.toThrow('got no extension')
    })

    it('rejects when the local OCR model has not been downloaded', async () => {
      isLocalModelReadyMock.mockReturnValue(false)

      await expect(prepareBackground()).rejects.toThrow('Local OCR model is not downloaded')
      expect(readFileMock).not.toHaveBeenCalled()
    })

    it('rejects a PDF past the page limit, naming the actual page count', async () => {
      getTextMock.mockResolvedValue({ total: 301, pages: [] })

      await expect(prepareBackground()).rejects.toThrow(
        'PDF has 301 pages, which exceeds the 300-page local processing limit'
      )
    })

    it('accepts a PDF exactly at the page limit', async () => {
      getTextMock.mockResolvedValue({ total: 300, pages: [] })

      await expect(prepareBackground()).resolves.toBeDefined()
    })

    it('throws if the prepare signal is already aborted', async () => {
      const controller = new AbortController()
      controller.abort()

      await expect(prepareBackground(pdfFile, controller.signal)).rejects.toThrow()
    })
  })

  describe('execute', () => {
    it('returns the anydoc conversion for a PDF that carries a text layer, without touching OCR', async () => {
      const prepared = await prepareBackground()
      toMarkdownBytesMock.mockResolvedValueOnce('# Title\n\nbody\n')
      const reportProgress = vi.fn()

      await expect(prepared.execute({ signal: new AbortController().signal, reportProgress })).resolves.toEqual({
        kind: 'markdown',
        markdownContent: '# Title\n\nbody'
      })

      expect(toMarkdownBytesMock).toHaveBeenCalledWith(PDF_BYTES, 'pdf')
      expect(recognizeMock).not.toHaveBeenCalled()
      expect(getScreenshotMock).not.toHaveBeenCalled()
      expect(reportProgress).toHaveBeenLastCalledWith(100)
    })

    it('falls back to per-page OCR when the PDF has no text layer', async () => {
      getTextMock.mockResolvedValue({
        total: 3,
        pages: [
          { num: 1, text: '' },
          { num: 2, text: '' },
          { num: 3, text: '' }
        ]
      })
      const prepared = await prepareBackground()
      getScreenshotMock.mockImplementation(async ({ partial }: { partial: number[] }) => ({
        pages: [{ data: new Uint8Array([partial[0]]) }]
      }))
      recognizeMock
        .mockResolvedValueOnce({ text: ' page one \n', lines: [] })
        .mockResolvedValueOnce({ text: 'page two', lines: [] })
        .mockResolvedValueOnce({ text: 'page three', lines: [] })
      const reportProgress = vi.fn()

      await expect(prepared.execute({ signal: new AbortController().signal, reportProgress })).resolves.toEqual({
        kind: 'markdown',
        markdownContent: 'page one\n\npage two\n\npage three'
      })

      expect(getScreenshotMock).toHaveBeenCalledTimes(3)
      expect(getScreenshotMock).toHaveBeenNthCalledWith(1, expect.objectContaining({ partial: [1], imageBuffer: true }))
      expect(recognizeMock).toHaveBeenNthCalledWith(
        1,
        { kind: 'path', imagePath: expect.any(String) },
        expect.anything(),
        'pp-ocrv6-medium'
      )
      // Each job renders into its own directory under the file-processing temp root.
      const firstImagePath = recognizeMock.mock.calls[0][0].imagePath
      expect(path.dirname(path.dirname(firstImagePath))).toBe(tempRoot)

      expect(toMarkdownBytesMock).not.toHaveBeenCalled()
      expect(removeMock).toHaveBeenCalledTimes(3)
    })

    it('OCRs every page of a mixed PDF instead of accepting incomplete anydoc output', async () => {
      getTextMock.mockResolvedValue({
        total: 3,
        pages: [
          { num: 1, text: 'text page' },
          { num: 2, text: '' },
          { num: 3, text: 'another text page' }
        ]
      })
      const prepared = await prepareBackground()
      getScreenshotMock.mockImplementation(async ({ partial }: { partial: number[] }) => ({
        pages: [{ data: new Uint8Array([partial[0]]) }]
      }))
      recognizeMock
        .mockResolvedValueOnce({ text: 'page one', lines: [] })
        .mockResolvedValueOnce({ text: 'page two', lines: [] })
        .mockResolvedValueOnce({ text: 'page three', lines: [] })

      await expect(
        prepared.execute({ signal: new AbortController().signal, reportProgress: vi.fn() })
      ).resolves.toEqual({ kind: 'markdown', markdownContent: 'page one\n\npage two\n\npage three' })

      expect(toMarkdownBytesMock).not.toHaveBeenCalled()
      expect(getScreenshotMock).toHaveBeenCalledTimes(3)
    })

    describe('scanned PDF page notices', () => {
      const latinParagraph = [
        'The first shipment arrived on Monday.',
        'The team checked every container for damage.',
        'All items matched the packing list.',
        'The  remaining crates went into storage.'
      ]
      const cjkParagraph = [
        '第一批货物已于星期一抵达。',
        '工作人员核对了装箱清单。',
        '次の便は水曜日に到着します。',
        '倉庫で保管してください。'
      ]
      const latinRows = Array.from({ length: 30 }, (_, index) => latinParagraph[index % latinParagraph.length])
      const cjkRows = Array.from({ length: 25 }, (_, index) => cjkParagraph[index % cjkParagraph.length])
      const clauseNumbers = ['1.7', '2.1', '2.2', '2.3', '3.1']

      function ocrRows(texts: string[], width = 1200, height = 42, confidence = 0.93): OcrLine[][] {
        return texts.map((text, index) => [{ text, confidence, box: { x: 100, y: 120 + index * 52, width, height } }])
      }

      function emptyBoxes(count: number): OcrLine[][] {
        return ocrRows(Array<string>(count).fill(''), 86, 36, 0)
      }

      async function executeScannedPdf(...pages: { text: string; lines: OcrLine[][] }[]) {
        getTextMock.mockResolvedValue({
          total: pages.length,
          pages: pages.map((_, index) => ({ num: index + 1, text: '' }))
        })
        getScreenshotMock.mockResolvedValue({ pages: [{ data: new Uint8Array([1]) }] })
        for (const page of pages) {
          recognizeMock.mockResolvedValueOnce(page)
        }
        const prepared = await prepareBackground()
        const result = await prepared.execute({ signal: new AbortController().signal, reportProgress: vi.fn() })
        if (result.kind !== 'markdown') {
          throw new Error('Expected scanned PDF processing to return Markdown')
        }
        return result
      }

      function notice(page: number): string {
        return t('file_processing.notices.local_ocr_unsupported_script', { page })
      }

      describe('affected pages', () => {
        it('prepends a notice on word-level collapse on the middle page while preserving decoded text and neighbors', async () => {
          const page1 = latinRows.join('\n')
          const page3 = cjkRows.join('\n')
          const lines = ocrRows(clauseNumbers, 72).map((row, index) => [
            ...row,
            ...Array.from({ length: 5 }, (_, word) => ({
              text: word % 2 === 0 ? '' : '   ',
              confidence: word % 2 === 0 ? 0 : 0.85,
              box: { x: 190 + word * 100, y: 120 + index * 52, width: 86, height: 36 }
            }))
          ])
          const result = await executeScannedPdf(
            { text: ` ${page1}\n`, lines: ocrRows(latinRows) },
            { text: clauseNumbers.join('\n'), lines },
            { text: page3, lines: ocrRows(cjkRows) }
          )

          expect(result.markdownContent).toBe([page1, notice(2), clauseNumbers.join('\n'), page3].join('\n\n'))

          expect(t('file_processing.notices.local_ocr_unsupported_script', { page: 2 }, 'en-US')).toBe(
            "OCR notice for page 2: The selected local OCR model could not recognize this page's text; the page's script may not be supported by this model."
          )
        })

        it('prepends a notice on six detected lines of fragments while preserving the readable ID and both neighbors', async () => {
          const fragments = [
            '1.7        .',
            '2.1    .',
            '2.2       .',
            '2.3    .',
            '.1       .',
            'Contract ID: RU-2026-01'
          ]
          const page1 = latinRows.join('\n')
          const page3 = cjkRows.join('\n')
          const result = await executeScannedPdf(
            { text: page1, lines: ocrRows(latinRows) },
            { text: fragments.join('\n'), lines: ocrRows(fragments, 920, 47) },
            { text: page3, lines: ocrRows(cjkRows) }
          )

          expect(result.markdownContent).toBe([page1, notice(2), fragments.join('\n'), page3].join('\n\n'))
        })

        it('prepends a notice on six wide lines of low-confidence letter fragments', async () => {
          const fragments = ['1.1 ур даа', '1.2 ур даа', '2.1 вура даы', '2.2 у ра даа', '2.3 ъура даы', '3.1 ьура дыы']
          const result = await executeScannedPdf({
            text: fragments.join('\n'),
            lines: ocrRows(fragments, 620, 49, 0.65)
          })

          expect(result.markdownContent).toBe(`${notice(1)}\n\n${fragments.join('\n')}`)
        })

        it('prepends a notice on a seven-line Russian scan with six collapsed clauses under the standard bundle', async () => {
          const fragments = ['1.7 .', '2.1 .', '2.2 .', '2.3 .', '.1 .', '3.2 .', 'Contract ID: RU-2026-01']
          const result = await executeScannedPdf({
            text: fragments.join('\n'),
            lines: ocrRows(fragments, 920, 47)
          })

          expect(result.markdownContent).toBe(`${notice(1)}\n\n${fragments.join('\n')}`)
          expect(recognizeMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'pp-ocrv6-medium')
        })

        it('prepends a notice on eight wide lines of low-confidence letter fragments', async () => {
          const fragments = [
            '1.1 ур даа',
            '1.2 ур даа',
            '2.1 вура даы',
            '2.2 у ра даа',
            '2.3 ъура даы',
            '3.1 ьура дыы',
            '3.2 ур даа',
            '3.3 ур даа'
          ]
          const result = await executeScannedPdf({
            text: fragments.join('\n'),
            lines: ocrRows(fragments, 620, 49, 0.65)
          })

          expect(result.markdownContent).toBe(`${notice(1)}\n\n${fragments.join('\n')}`)
        })

        it('pins the Cyrillic bundle across pages even if the preference changes during OCR', async () => {
          const modelId = 'pp-ocrv6-medium-cyrillic'
          MockMainPreferenceServiceUtils.setPreferenceValue('feature.local_model.ocr.model_id', modelId)
          isLocalModelReadyMock.mockImplementation((id) => id === modelId)
          const first = '1.7 Настоящий договор вступает в силу с момента подписания.'
          const second = '2.1 Стороны обязуются соблюдать конфиденциальность.'
          const pageImage = { pages: [{ data: new Uint8Array([1]) }] }
          getScreenshotMock.mockResolvedValueOnce(pageImage).mockImplementationOnce(async () => {
            MockMainPreferenceServiceUtils.setPreferenceValue('feature.local_model.ocr.model_id', 'pp-ocrv6-medium')
            return pageImage
          })
          const result = await executeScannedPdf(
            { text: first, lines: ocrRows([first]) },
            { text: second, lines: ocrRows([second]) }
          )

          expect(result.markdownContent).toBe(`${first}\n\n${second}`)
          expect(recognizeMock.mock.calls.map((call) => call[2])).toEqual([modelId, modelId])
        })

        const wideFragments = [...Array<string>(7).fill('   ,   .'), ...Array<string>(7).fill('1.7.   ,')]

        const shortLabels = ['Total 42', 'Tax 30', 'Fee 12', 'Due 84', 'Net 54', 'Ref 09']
        const sparseNumericRows = Array<string>(10).fill('1.7 18.50')
        const totalHeading = [{ text: 'TOTAL', confidence: 0.95, box: { x: 100, y: 500, width: 140, height: 42 } }]
        const collapsedWideRows = ['1.7 .', '2.1 .', '2.2 .', '2.3 .', '.1 .', '3.2 .']

        it.each([
          {
            name: 'wide lines reduced to clause numbers and punctuation',
            text: wideFragments.join('\n'),
            lines: ocrRows([...Array<string>(6).fill(''), ...wideFragments])
          },
          {
            name: 'collapsed text with surviving acronyms',
            text: [...clauseNumbers, 'OOO', 'PDF'].join('\n'),
            lines: [...emptyBoxes(25), ...ocrRows([...clauseNumbers, 'OOO', 'PDF'], 72)]
          },
          {
            name: 'six sparse, low-confidence wide lines of decoded short labels',
            text: shortLabels.join('\n'),
            lines: ocrRows(shortLabels, 620, 49, 0.65)
          },
          {
            name: 'ten wide rows of decoded numeric values that trigger collapse by density',
            text: sparseNumericRows.join('\n'),
            lines: ocrRows(sparseNumericRows, 1200, 42)
          },
          {
            name: 'a decoded TOTAL heading when seven of eight boxes collapse',
            text: 'TOTAL',
            lines: [...emptyBoxes(7), totalHeading]
          },
          {
            name: 'a decoded TOTAL heading when six wide boxes collapse on a short page',
            text: [...collapsedWideRows, 'TOTAL'].join('\n'),
            lines: [...ocrRows(collapsedWideRows, 920, 47), totalHeading]
          }
        ])('prepends a page-one notice while preserving decoded text for $name', async ({ text, lines }) => {
          const result = await executeScannedPdf({ text, lines })

          expect(result.markdownContent).toBe(`${notice(1)}\n\n${text.trim()}`)
        })

        it.each([
          { name: 'twelve detected boxes', lines: emptyBoxes(12) },
          { name: 'six wide detected boxes', lines: ocrRows(Array<string>(6).fill(''), 620, 49, 0) }
        ])(
          'fails with the actionable zero-recognition error when $name yield no decoded text (#26073)',
          async ({ lines }) => {
            await expect(executeScannedPdf({ text: '', lines })).rejects.toThrow(
              /Local OCR produced no readable text for 1 pages \(rendered 1\/1, recognized 0\/1\)/
            )
          }
        )

        it('emits a notice for the empty middle page when its neighbors have decoded text', async () => {
          const page1 = latinRows.join('\n')
          const page3 = cjkRows.join('\n')
          const result = await executeScannedPdf(
            { text: page1, lines: ocrRows(latinRows) },
            { text: '', lines: emptyBoxes(12) },
            { text: page3, lines: ocrRows(cjkRows) }
          )

          expect(result.markdownContent).toBe(`${page1}\n\n${notice(2)}\n\n${page3}`)
        })
      })

      describe('covered pages', () => {
        const numericCells = Array.from({ length: 10 }, () => ['1.7', '12,345.67', '18.50', '991.20', '-'])
        const numericRows = Array<string>(15).fill('1.7  245.00  18.50  991.20')
        const coverRows = ['Quarterly report', '1']
        const formLabels = ['Name', 'Date', '所属', '備考']
        const homoglyphRows = clauseNumbers.map((number) => `${number} MAMA`)
        const unknownConfidence = undefined as unknown as number
        const blurryRows = [...latinParagraph, ...latinParagraph.slice(0, 2)]
        const ledgerRows = [
          'AR  2026-01-07  1042  1,245.00  18.50',
          'AP  2026-01-08  1043  2,510.50  37.25',
          'AR  2026-01-09  1044  3,120.75  46.80',
          'AP  2026-01-10  1045  4,410.20  66.15',
          'AR  2026-01-11  1046  5,630.40  84.45',
          'AP  2026-01-12  1047  6,980.90  99.70'
        ]
        const ledgerConfidences = [0.43, 0.48, 0.52, 0.56, 0.61, 0.65]
        const weakRows = ['1.1 ур даа', '1.2 ур даа', '2.1 вура даы', '2.2 у ра даа', '2.3 ъура даы']
        const clearRow = '3.1 Срок'

        it.each([
          { name: 'Latin prose', text: latinRows.join('\n'), lines: [...ocrRows(latinRows), ...emptyBoxes(1)] },
          {
            name: 'Chinese and Japanese prose',
            text: cjkRows.join('\n'),
            lines: [...ocrRows(cjkRows), ...emptyBoxes(1)]
          },
          {
            name: 'numeric table cells',
            text: numericCells.map((row) => row.join('  ')).join('\n'),
            lines: [
              ...numericCells.map((row, index) =>
                row.map((text, column) => ({
                  text,
                  confidence: 0.93,
                  box: { x: 100 + column * 130, y: 120 + index * 52, width: 112, height: 36 }
                }))
              ),
              ...emptyBoxes(2)
            ]
          },
          { name: 'wide numeric rows', text: numericRows.join('\n'), lines: ocrRows(numericRows) },
          {
            name: 'sparse cover page',
            text: coverRows.join('\n'),
            lines: [...ocrRows(coverRows, 150), ...emptyBoxes(5)]
          },
          {
            name: 'noisy covered form',
            text: [...formLabels, '17'].join('\n'),
            lines: [...emptyBoxes(15), ...ocrRows([...formLabels, '17'], 96)]
          },
          { name: 'homoglyph-only Latin text', text: homoglyphRows.join('\n'), lines: ocrRows(homoglyphRows, 260) },
          {
            name: 'six wide lines of blurry but readable text',
            text: blurryRows.join('\n'),
            lines: ocrRows(blurryRows, 620, 49, 0.65)
          },
          {
            name: 'six wide blurry ledger rows',
            text: ledgerRows.join('\n'),
            lines: ocrRows(ledgerRows, 980, 49).map(([run], index) => [
              { ...run, confidence: ledgerConfidences[index] }
            ])
          },
          {
            name: 'five weak wide lines with one clear line',
            text: [...weakRows, clearRow].join('\n'),
            lines: ocrRows([...weakRows, clearRow], 620, 49, 0.65).map((row, index) =>
              index === weakRows.length ? row.map((run) => ({ ...run, confidence: 0.85 })) : row
            )
          },
          {
            name: 'text with undefined confidence',
            text: numericRows.join('\n'),
            lines: ocrRows(numericRows).map((row) => row.map((run) => ({ ...run, confidence: unknownConfidence })))
          }
        ])('preserves $name byte for byte and skips a blank page', async ({ text, lines }) => {
          const page3 = cjkRows.join('\n')
          const result = await executeScannedPdf(
            { text: ` \n${text}  `, lines },
            { text: '', lines: [] },
            { text: page3, lines: ocrRows(cjkRows) }
          )

          expect(result).toEqual({ kind: 'markdown', markdownContent: `${text}\n\n${page3}` })
          for (const page of [1, 2, 3]) {
            expect(result.markdownContent).not.toContain(
              t('file_processing.notices.local_ocr_unsupported_script', { page })
            )
          }
        })
      })
    })

    it('skips a page the rasterizer could not render rather than failing the document', async () => {
      getTextMock.mockResolvedValue({
        total: 2,
        pages: [
          { num: 1, text: '' },
          { num: 2, text: '' }
        ]
      })
      const prepared = await prepareBackground()
      getScreenshotMock.mockResolvedValueOnce({ pages: [] }).mockResolvedValueOnce({
        pages: [{ data: new Uint8Array([2]) }]
      })
      recognizeMock.mockResolvedValueOnce({ text: 'only page two', lines: [] })

      await expect(
        prepared.execute({ signal: new AbortController().signal, reportProgress: vi.fn() })
      ).resolves.toEqual({ kind: 'markdown', markdownContent: 'only page two' })

      expect(recognizeMock).toHaveBeenCalledTimes(1)
      expect(removeMock).toHaveBeenCalledTimes(1)
    })

    it('returns OCR text when anydoc rejects a PDF with needsOcr', async () => {
      const prepared = await prepareBackground()
      toMarkdownBytesMock.mockRejectedValueOnce(SCANNED_PDF_ERROR)
      getScreenshotMock.mockResolvedValue({ pages: [{ data: new Uint8Array([1]) }] })
      recognizeMock
        .mockResolvedValueOnce({ text: 'page one', lines: [] })
        .mockResolvedValueOnce({ text: 'page two', lines: [] })
        .mockResolvedValueOnce({ text: 'page three', lines: [] })

      await expect(
        prepared.execute({ signal: new AbortController().signal, reportProgress: vi.fn() })
      ).resolves.toEqual({ kind: 'markdown', markdownContent: 'page one\n\npage two\n\npage three' })
    })

    it('falls back to pdfjs text layer when anydoc rejects a text-layer PDF as malformed', async () => {
      getTextMock
        .mockResolvedValueOnce({
          total: 3,
          pages: [
            { num: 1, text: 'one' },
            { num: 2, text: 'two' },
            { num: 3, text: 'three' }
          ]
        })
        .mockResolvedValueOnce({
          total: 3,
          pages: [
            { num: 1, text: '  Page one text \n' },
            { num: 2, text: '   \n\t ' },
            { num: 3, text: '\nPage three text  ' }
          ]
        })
      const prepared = await prepareBackground()
      toMarkdownBytesMock.mockRejectedValueOnce(
        anydocError('malformed', "malformed document: couldn't parse input: invalid file trailer")
      )
      const reportProgress = vi.fn()

      await expect(prepared.execute({ signal: new AbortController().signal, reportProgress })).resolves.toEqual({
        kind: 'markdown',
        markdownContent: 'Page one text\n\nPage three text'
      })

      expect(recognizeMock).not.toHaveBeenCalled()
      expect(getScreenshotMock).not.toHaveBeenCalled()
      expect(reportProgress).toHaveBeenLastCalledWith(100)
      expect(destroyMock).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['encrypted', 'document is encrypted'],
      ['unsupported', 'unsupported input: unrecognized file content: name the format explicitly'],
      ['unsupported', 'unsupported input: PDF has no extractable text (Scanned, 0 pages): OCR is required'],
      ['io', 'io error: permission denied'],
      ['resourceLimit', 'resource limit exceeded (max_entry_bytes): 1']
    ])('rethrows %s instead of wasting minutes on OCR that cannot help', async (code, message) => {
      const prepared = await prepareBackground()
      const error = anydocError(code, message)
      toMarkdownBytesMock.mockRejectedValueOnce(error)

      await expect(prepared.execute({ signal: new AbortController().signal, reportProgress: vi.fn() })).rejects.toBe(
        error
      )
      expect(recognizeMock).not.toHaveBeenCalled()
    })

    it('stops on abort mid-OCR and still clears the temp directory', async () => {
      const prepared = await prepareBackground()
      toMarkdownBytesMock.mockRejectedValueOnce(SCANNED_PDF_ERROR)
      getScreenshotMock.mockResolvedValue({ pages: [{ data: new Uint8Array([1]) }] })
      const controller = new AbortController()
      recognizeMock.mockImplementationOnce(async () => {
        controller.abort()
        return { text: 'page one', lines: [] }
      })

      await expect(prepared.execute({ signal: controller.signal, reportProgress: vi.fn() })).rejects.toThrow()

      expect(recognizeMock).toHaveBeenCalledTimes(1)
      expect(removeDirMock).toHaveBeenCalledTimes(1)
      expect(removeMock).toHaveBeenCalledTimes(1)
      expect(destroyMock).toHaveBeenCalled()
    })

    it('clears the temp directory when OCR itself fails', async () => {
      const prepared = await prepareBackground()
      toMarkdownBytesMock.mockRejectedValueOnce(SCANNED_PDF_ERROR)
      getScreenshotMock.mockResolvedValue({ pages: [{ data: new Uint8Array([1]) }] })
      recognizeMock.mockRejectedValueOnce(new Error('inference worker died'))

      await expect(prepared.execute({ signal: new AbortController().signal, reportProgress: vi.fn() })).rejects.toThrow(
        'inference worker died'
      )

      expect(removeDirMock).toHaveBeenCalledTimes(1)
      expect(removeMock).toHaveBeenCalledTimes(1)
    })

    it('fails with an actionable OCR error when a 15-page scan yields no text instead of empty markdown (#24551)', async () => {
      getTextMock.mockResolvedValue({
        total: 15,
        pages: Array.from({ length: 15 }, (_, index) => ({ num: index + 1, text: '' }))
      })
      const prepared = await prepareBackground()
      getScreenshotMock.mockImplementation(async ({ partial }: { partial: number[] }) => ({
        pages: [{ data: new Uint8Array([partial[0]]) }]
      }))
      recognizeMock.mockResolvedValue({ text: '   \n', lines: [] })

      await expect(prepared.execute({ signal: new AbortController().signal, reportProgress: vi.fn() })).rejects.toThrow(
        /Local OCR produced no readable text for 15 pages \(rendered 15\/15, recognized 0\/15\)/
      )

      expect(getScreenshotMock).toHaveBeenCalledTimes(15)
      expect(recognizeMock).toHaveBeenCalledTimes(15)
      expect(removeDirMock).toHaveBeenCalledTimes(1)
      // Every per-page image is still cleaned up even though none produced text.
      expect(removeMock).toHaveBeenCalledTimes(15)
    })

    it('fails with a render error when no PDF page can be rasterized', async () => {
      getTextMock.mockResolvedValue({
        total: 3,
        pages: [
          { num: 1, text: '' },
          { num: 2, text: '' },
          { num: 3, text: '' }
        ]
      })
      const prepared = await prepareBackground()
      getScreenshotMock.mockResolvedValue({ pages: [] })

      await expect(prepared.execute({ signal: new AbortController().signal, reportProgress: vi.fn() })).rejects.toThrow(
        /Local OCR could not render any of 3 PDF pages/
      )

      expect(recognizeMock).not.toHaveBeenCalled()
      expect(removeDirMock).toHaveBeenCalledTimes(1)
    })
  })
})
