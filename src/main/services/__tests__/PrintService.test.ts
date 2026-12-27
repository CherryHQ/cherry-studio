import { pathToFileURL } from 'node:url'

import { dialog } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { WindowType } from '@main/core/window/types'

import { buildPrintableHtml, PrintService } from '../PrintService'

const { writeFile } = vi.hoisted(() => ({
  writeFile: vi.fn()
}))

vi.mock('@main/i18n', () => ({
  t: (key: string) => key
}))

vi.mock('node:fs/promises', () => ({
  default: {
    writeFile
  }
}))

const windowId = 'print-window-1'
const loadURL = vi.fn()
const printToPDF = vi.fn()
const print = vi.fn()
const executeJavaScript = vi.fn()
const showInactive = vi.fn()
const close = vi.fn()
const open = vi.fn()
const getWindow = vi.fn()

const windowManager = {
  open,
  close,
  getWindow
}

const payload = {
  title: 'Meeting Notes',
  markdown: '# Heading\n\nBody text',
  sourcePath: '/Users/me/Notes/meeting.md'
}

describe('PrintService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(application.get).mockImplementation((name: string) => {
      if (name === 'WindowManager') return windowManager as never
      throw new Error(`Unexpected application.get(${name})`)
    })
    open.mockReturnValue(windowId)
    getWindow.mockReturnValue({
      loadURL,
      showInactive,
      webContents: {
        printToPDF,
        print,
        executeJavaScript
      }
    })
    loadURL.mockResolvedValue(undefined)
    printToPDF.mockResolvedValue(Buffer.from('pdf-data'))
    print.mockImplementation((_options, callback) => callback(true))
    executeJavaScript.mockResolvedValue(undefined)
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({
      canceled: false,
      filePath: '/tmp/Meeting Notes.pdf'
    })
    writeFile.mockResolvedValue(undefined)
  })

  it('builds paper-oriented HTML from rendered Markdown and a file base URL', () => {
    const html = buildPrintableHtml({
      title: '<Unsafe>',
      markdown: '# Safe\n\n<script>alert(1)</script>',
      sourcePath: '/Users/me/Notes/safe.md'
    })

    expect(html).toContain(`<base href="${pathToFileURL('/Users/me/Notes/').href}" />`)
    expect(html).toContain('&lt;Unsafe&gt;')
    expect(html).toContain('<h1>Safe</h1>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('@page')
  })

  it('reports success after exporting a printable document to PDF through a WindowManager-owned print window', async () => {
    const service = new PrintService()

    const result = await service.exportToPdf(payload)

    expect(result).toBe(true)

    expect(open).toHaveBeenCalledWith(WindowType.Print)
    expect(loadURL).toHaveBeenCalledWith(expect.stringMatching(/^data:text\/html;charset=utf-8,/))
    expect(executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('document.fonts.ready'), true)
    expect(executeJavaScript.mock.invocationCallOrder[0]).toBeLessThan(printToPDF.mock.invocationCallOrder[0])

    expect(writeFile).toHaveBeenCalledWith('/tmp/Meeting Notes.pdf', Buffer.from('pdf-data'))
    expect(close).toHaveBeenCalledWith(windowId)
  })

  it.each([
    { title: 'a'.repeat(300), expected: `${'a'.repeat(251)}.pdf` },
    { title: `${'b'.repeat(250)}🎉 trailing text`, expected: `${'b'.repeat(250)}.pdf` }
  ])('reserves space for the PDF extension without splitting a Unicode character', async ({ title, expected }) => {
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: undefined } as never)

    await new PrintService().exportToPdf({ ...payload, title })

    expect(dialog.showSaveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: expected }))
  })

  it('does not create a print window when PDF export is canceled', async () => {
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: undefined } as never)
    const service = new PrintService()

    const result = await service.exportToPdf(payload)

    expect(result).toBe(false)
    expect(open).not.toHaveBeenCalled()
  })

  describe('save dialog parenting (Unicode file names)', () => {
    const senderId = 'main-1'
    const ownerWindow = { id: 'owner-window', isDestroyed: () => false }
    const printWindow = {
      loadURL,
      showInactive,
      webContents: {
        printToPDF,
        print,
        executeJavaScript
      }
    }

    it('parents the save dialog to the caller window, keeping a CJK file name', async () => {
      getWindow.mockImplementation((id: string) => (id === senderId ? ownerWindow : printWindow))
      const service = new PrintService()

      const result = await service.exportToPdf({ ...payload, title: '会议记录' }, senderId)

      expect(result).toBe(true)
      expect(getWindow).toHaveBeenCalledWith(senderId)
      expect(dialog.showSaveDialog).toHaveBeenCalledWith(
        ownerWindow,
        expect.objectContaining({ defaultPath: '会议记录.pdf' })
      )
      expect(writeFile).toHaveBeenCalled()
    })

    it('falls back to an unparented dialog when the caller window is gone', async () => {
      vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: undefined } as never)
      const service = new PrintService()

      const result = await service.exportToPdf({ ...payload, title: '会议记录' }, null)

      expect(result).toBe(false)
      expect(dialog.showSaveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: '会议记录.pdf' }))
      expect(open).not.toHaveBeenCalled()
    })

    it('falls back to an unparented dialog when the caller window is destroyed', async () => {
      getWindow.mockImplementation((id: string) =>
        id === senderId ? { ...ownerWindow, isDestroyed: () => true } : printWindow
      )
      vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: undefined } as never)
      const service = new PrintService()

      const result = await service.exportToPdf({ ...payload, title: '会议记录' }, senderId)

      expect(result).toBe(false)
      expect(dialog.showSaveDialog).toHaveBeenCalledTimes(1)
      expect(vi.mocked(dialog.showSaveDialog).mock.calls[0]).toHaveLength(1)
      expect(dialog.showSaveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: '会议记录.pdf' }))
      expect(open).not.toHaveBeenCalled()
    })
  })

  it('closes the WindowManager entry when the print window cannot be resolved', async () => {
    getWindow.mockReturnValue(undefined)
    const service = new PrintService()

    await expect(service.exportToPdf(payload)).rejects.toThrow('Print window not found')

    expect(open).toHaveBeenCalledWith(WindowType.Print)
    expect(close).toHaveBeenCalledWith(windowId)
    expect(loadURL).not.toHaveBeenCalled()
    expect(printToPDF).not.toHaveBeenCalled()
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('closes the print window when loading the generated print page fails', async () => {
    loadURL.mockRejectedValue(new Error('load failed'))
    const service = new PrintService()

    await expect(service.exportToPdf(payload)).rejects.toThrow('load failed')

    expect(close).toHaveBeenCalledWith(windowId)
    expect(printToPDF).not.toHaveBeenCalled()
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('closes the print window when PDF generation fails', async () => {
    printToPDF.mockRejectedValue(new Error('pdf failed'))
    const service = new PrintService()

    await expect(service.exportToPdf(payload)).rejects.toThrow('pdf failed')

    expect(close).toHaveBeenCalledWith(windowId)
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('treats closing the print dialog as a canceled print instead of a failure', async () => {
    print.mockImplementation((_options, callback) => callback(false, 'Print job canceled'))
    const service = new PrintService()

    await expect(service.print(payload)).resolves.toBeUndefined()
    expect(print).toHaveBeenCalled()
    expect(close).toHaveBeenCalledWith(windowId)
  })

  it('rejects when native print fails for reasons other than user cancellation', async () => {
    print.mockImplementation((_options, callback) => callback(false, 'Print job failed'))
    const service = new PrintService()

    await expect(service.print(payload)).rejects.toThrow('Print job failed')
    expect(close).toHaveBeenCalledWith(windowId)
  })

  it('preserves Chinese title and Markdown content in printable documents', () => {
    const html = buildPrintableHtml({
      title: '会议记录',
      markdown: '# 标题\n\n中文正文'
    })

    expect(html).toContain('会议记录')
    expect(html).toContain('<h1>标题</h1>')
    expect(html).toContain('<p>中文正文</p>')
  })

  it('closes the print window after the native print callback finishes', async () => {
    let finishPrint!: (success: boolean, failureReason: string) => void
    print.mockImplementation((_options, callback) => {
      finishPrint = callback
    })
    const service = new PrintService()

    const printPromise = service.print(payload)
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve()
    }

    expect(open).toHaveBeenCalledWith(WindowType.Print)
    expect(loadURL).toHaveBeenCalledWith(expect.stringMatching(/^data:text\/html;charset=utf-8,/))

    expect(executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('document.fonts.ready'), true)

    expect(print).toHaveBeenCalledWith(expect.any(Object), expect.any(Function))
    expect(close).not.toHaveBeenCalled()

    finishPrint(true, '')
    await printPromise

    expect(close).toHaveBeenCalledWith(windowId)
  })
})
