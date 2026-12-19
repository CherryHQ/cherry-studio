import type * as FsPromises from 'node:fs/promises'
import path from 'node:path'

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as MainFileUtils from '@main/utils/file'
import type { FileProcessorMerged } from '@shared/data/presets/fileProcessing'
import { FileInfoSchema } from '@shared/types/file'

import { LocalOcrModelNotDownloadedError } from '../../../errors'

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
    if (name === 'LocalModelService') return { isDefaultModelReady: isLocalModelReadyMock }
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

    it('rejects with missing OCR model guidance in the current app language before reading the PDF', async () => {
      isLocalModelReadyMock.mockReturnValue(false)

      const failure = prepareBackground()
      await expect(failure).rejects.toBeInstanceOf(LocalOcrModelNotDownloadedError)
      await expect(failure).rejects.toMatchObject({ code: 'local_ocr_model_not_downloaded' })

      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'zh-CN')
      await expect(prepareBackground()).rejects.toThrow(
        expect.objectContaining({
          message:
            '尚未下载本地 OCR 模型。请前往「设置 → 本地模型 → 本地 OCR 模型」下载，完成后重新索引。本地文档解析使用 PaddleOCR 模型，不受系统 OCR 语言设置的影响。'
        })
      )

      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'en-US')
      await expect(prepareBackground()).rejects.toThrow(
        expect.objectContaining({
          message:
            'Local OCR model is not downloaded. Open Settings → Local Models → Local OCR to download it, then reindex. ' +
            'System OCR language settings do not affect local document parsing, which uses the PaddleOCR model.'
        })
      )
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
        expect.anything()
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

    it.each([
      ['malformed', "malformed document: couldn't parse input: invalid file trailer"],
      ['encrypted', 'document is encrypted'],
      ['unsupported', 'unsupported input: PDF has no extractable text (Scanned, 0 pages)']
    ])('falls back to the text layer when anydoc reports %s', async (code, message) => {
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
      toMarkdownBytesMock.mockRejectedValueOnce(anydocError(code, message))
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

    it('surfaces password protection when the PDF cannot be read during inspection', async () => {
      getTextMock.mockRejectedValueOnce(new Error('No password given'))

      await expect(prepareBackground()).rejects.toThrow('No password given')
    })

    it.each([
      ['unsupported', 'unsupported input: unrecognized file content: name the format explicitly'],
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

      const result = prepared.execute({ signal: new AbortController().signal, reportProgress: vi.fn() })
      await expect(result).rejects.toThrow(
        /Local OCR produced no readable text for 15 pages \(rendered 15\/15, recognized 0\/15\)/
      )
      await expect(result).rejects.toThrow('If the pages contain readable text,')

      expect(getScreenshotMock).toHaveBeenCalledTimes(15)
      expect(recognizeMock).toHaveBeenCalledTimes(15)
      expect(removeDirMock).toHaveBeenCalledTimes(1)
      // Every per-page image is still cleaned up even though none produced text.
      expect(removeMock).toHaveBeenCalledTimes(15)
    })

    it('uses singular OCR guidance when a one-page scan yields no text', async () => {
      getTextMock.mockResolvedValue({ total: 1, pages: [{ num: 1, text: '' }] })
      const prepared = await prepareBackground()
      getScreenshotMock.mockResolvedValue({ pages: [{ data: new Uint8Array([1]) }] })
      recognizeMock.mockResolvedValue({ text: '  \n', lines: [] })

      const result = prepared.execute({ signal: new AbortController().signal, reportProgress: vi.fn() })
      await expect(result).rejects.toThrow(
        'Local OCR produced no readable text for 1 page (rendered 1/1, recognized 0/1).'
      )
      await expect(result).rejects.toThrow(
        'If the page contains readable text, re-download the local OCR model (Settings → Local Models → OCR) and reindex.'
      )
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

    it('uses a singular render error when a one-page PDF cannot be rasterized', async () => {
      getTextMock.mockResolvedValue({ total: 1, pages: [{ num: 1, text: '' }] })
      const prepared = await prepareBackground()
      getScreenshotMock.mockResolvedValue({ pages: [] })

      await expect(prepared.execute({ signal: new AbortController().signal, reportProgress: vi.fn() })).rejects.toThrow(
        'Local OCR could not render any of 1 PDF page, so there was nothing to recognize.'
      )
    })
  })
})
