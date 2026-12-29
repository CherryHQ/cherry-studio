import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { BrowserWindow, dialog, shell } from 'electron'
import iconv from 'iconv-lite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FILE_NAME_MAX_LENGTH } from '@shared/utils/file'

const documentParserMocks = vi.hoisted(() => ({
  extractWord: vi.fn(),
  parseOfficeAsync: vi.fn()
}))

// `t` pulls in i18n + preference machinery that isn't initialized under test; the
// dialog title it produces is irrelevant to these contracts, so stub it to the key.
vi.mock('@main/i18n', () => ({ t: (key: string) => key }))
vi.mock('officeparser', () => ({ default: { parseOfficeAsync: documentParserMocks.parseOfficeAsync } }))
vi.mock('word-extractor', () => ({
  default: class {
    extract = documentParserMocks.extractWord
  }
}))

import { application } from '@application'
import { FILE_IPC_MAX_BYTES_PER_ENTRY } from '@shared/ipc/limits'

import { fileStorage } from '../FileStorage'

const event = {} as Electron.IpcMainInvokeEvent

// The global electron mock has no BrowserWindow statics. Default the sender
// lookup to "no window" (unparented fallback); parented tests override it.
function mockSenderWindow(ownerWindow: Electron.BrowserWindow | null): Electron.IpcMainInvokeEvent {
  Object.assign(BrowserWindow, { fromWebContents: vi.fn(() => ownerWindow) })
  return { sender: {} as Electron.WebContents } as Electron.IpcMainInvokeEvent
}

describe('FileStorage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.assign(BrowserWindow, { fromWebContents: vi.fn(() => null) })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('save', () => {
    it('returns null (does not throw) when the save dialog is canceled', async () => {
      vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: undefined } as never)
      await expect(fileStorage.save(event, 'note.md', 'content')).resolves.toBeNull()
    })

    it('returns null when the dialog resolves without a file path', async () => {
      vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: '' })
      await expect(fileStorage.save(event, 'note.md', 'content')).resolves.toBeNull()
    })

    it('parents the save dialog to the caller window, keeping a Unicode file name', async () => {
      const ownerWindow = { isDestroyed: () => false } as Electron.BrowserWindow
      vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: undefined } as never)

      await expect(fileStorage.save(mockSenderWindow(ownerWindow), '测试-笔记-note.md', 'content')).resolves.toBeNull()

      expect(dialog.showSaveDialog).toHaveBeenCalledWith(
        ownerWindow,
        expect.objectContaining({ defaultPath: '测试-笔记-note.md' })
      )
    })

    it('falls back to an unparented dialog when the sender window is gone', async () => {
      vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: undefined } as never)

      await expect(fileStorage.save(mockSenderWindow(null), '测试-笔记-note.md', 'content')).resolves.toBeNull()

      expect(dialog.showSaveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: '测试-笔记-note.md' }))
    })

    it('falls back to an unparented dialog when the sender window is destroyed', async () => {
      const destroyedWindow = { isDestroyed: () => true } as Electron.BrowserWindow
      vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: undefined } as never)

      await expect(
        fileStorage.save(mockSenderWindow(destroyedWindow), '测试-笔记-note.md', 'content')
      ).resolves.toBeNull()

      expect(dialog.showSaveDialog).toHaveBeenCalledTimes(1)
      expect(vi.mocked(dialog.showSaveDialog).mock.calls[0]).toHaveLength(1)
      expect(dialog.showSaveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: '测试-笔记-note.md' }))
    })

    // The native dialog itself is mocked, but the confirmed path runs the real
    // Win32 filesystem write — on a Windows host this round-trips a CJK file
    // name end to end through the save branch.
    it('writes content to a CJK file path on the confirm path', async () => {
      const tmpFile = path.join(os.tmpdir(), `测试-笔记-${uniqueId()}.md`)
      vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: tmpFile })

      try {
        await expect(
          fileStorage.save(
            mockSenderWindow({ isDestroyed: () => false } as Electron.BrowserWindow),
            '测试-笔记.md',
            '你好世界'
          )
        ).resolves.toBe(tmpFile)
        expect(fs.readFileSync(tmpFile, 'utf-8')).toBe('你好世界')
      } finally {
        fs.rmSync(tmpFile, { force: true })
      }
    })
  })

  describe('writeFile', () => {
    let clipboardTempDir: string
    let notesDir: string
    let tmpFile: string

    beforeEach(() => {
      clipboardTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipboard-temp-'))
      notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-'))
      tmpFile = path.join(notesDir, `filestorage-test-${uniqueId()}.txt`)
      vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        if (key === 'app.temp') return filename ? path.join(clipboardTempDir, filename) : clipboardTempDir
        // Keep managed storage outside os.tmpdir() so test files pass the
        // outside-managed-storage guard (mirrors the global mock).
        return filename ? path.join('/mock', key, filename) : path.join('/mock', key)
      })
    })

    afterEach(() => {
      vi.restoreAllMocks()
      fs.rmSync(clipboardTempDir, { recursive: true, force: true })
      fs.rmSync(notesDir, { recursive: true, force: true })
    })

    it('writes the given content', async () => {
      await fileStorage.writeFile(event, tmpFile, 'content')
      expect(fs.readFileSync(tmpFile, 'utf-8')).toBe('content')
    })

    it('rejects binary payloads over the per-entry IPC cap at clipboard temp destinations', async () => {
      const tempClipboardFile = path.join(clipboardTempDir, `temp_file_${uniqueId()}_pasted.png`)
      const oversized = new Uint8Array(FILE_IPC_MAX_BYTES_PER_ENTRY + 1)
      await expect(fileStorage.writeFile(event, tempClipboardFile, oversized)).rejects.toThrow('size limit')
      expect(fs.existsSync(tempClipboardFile)).toBe(false)
    })

    it('allows oversized binary assets outside clipboard temp files (folder-mode Export images)', async () => {
      // Inline images (e.g. MCP `generate_image` data URLs) over 50 MiB are
      // written next to the exported .md via this channel; capping every
      // binary write would silently drop them and strip their links.
      const assetFile = path.join(notesDir, 'assets', `img-${uniqueId()}.png`)
      fs.mkdirSync(path.dirname(assetFile), { recursive: true })
      const oversized = new Uint8Array(FILE_IPC_MAX_BYTES_PER_ENTRY + 1)
      await fileStorage.writeFile(event, assetFile, oversized)
      expect(fs.statSync(assetFile).size).toBe(FILE_IPC_MAX_BYTES_PER_ENTRY + 1)
    })

    it('allows large Markdown strings outside clipboard temp files (Notes/Export)', async () => {
      // Notes imports and configured-directory exports legitimately exceed
      // 50 MiB; only clipboard temp writes are capped for strings.
      const large = 'x'.repeat(1024)
      // Sanity: byteLength helper would exceed cap only for huge strings;
      // here we verify the scoping rule directly — a normal-path string write
      // succeeds while a temp_file_ string of the same shape is still guarded
      // by the binary test above. Use a small string to avoid allocating 50 MiB.
      await fileStorage.writeFile(event, tmpFile, large)
      expect(fs.readFileSync(tmpFile, 'utf-8')).toBe(large)
    })

    it('allows an oversized Notes file whose basename starts with temp_file_', async () => {
      // Regression: a valid Markdown import named `temp_file_archive.md` must
      // not be mistaken for a clipboard temp write — only destinations inside
      // the temp dir are capped for strings.
      const notesPrefixed = path.join(notesDir, `temp_file_${uniqueId()}_archive.md`)
      try {
        const oversizedText = 'x'.repeat(FILE_IPC_MAX_BYTES_PER_ENTRY + 1)
        await fileStorage.writeFile(event, notesPrefixed, oversizedText)
        expect(fs.readFileSync(notesPrefixed, 'utf-8')).toBe(oversizedText)
      } finally {
        fs.rmSync(notesPrefixed, { force: true })
      }
    })

    it('rejects oversized strings aimed at clipboard temp files', async () => {
      const tempClipboardFile = path.join(clipboardTempDir, `temp_file_${uniqueId()}_pasted_text.txt`)
      try {
        const oversizedText = 'x'.repeat(FILE_IPC_MAX_BYTES_PER_ENTRY + 1)
        await expect(fileStorage.writeFile(event, tempClipboardFile, oversizedText)).rejects.toThrow('size limit')
        expect(fs.existsSync(tempClipboardFile)).toBe(false)
      } finally {
        fs.rmSync(tempClipboardFile, { force: true })
      }
    })
  })

  describe('deleteExternalFile', () => {
    let tmpFile: string

    beforeEach(() => {
      tmpFile = path.join(os.tmpdir(), `filestorage-delete-test-${uniqueId()}.md`)
      fs.writeFileSync(tmpFile, 'content')
      vi.mocked(shell.trashItem).mockResolvedValue(undefined)
    })

    afterEach(() => {
      fs.rmSync(tmpFile, { force: true })
    })

    it('normalizes the path before passing it to the platform trash API', async () => {
      const portablePath = tmpFile.replace(/\\/g, '/')

      await fileStorage.deleteExternalFile(event, portablePath)

      expect(shell.trashItem).toHaveBeenCalledWith(tmpFile)
    })

    it('normalizes Windows paths without relying on the test host platform', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
      vi.spyOn(fs, 'existsSync').mockReturnValue(true)

      await fileStorage.deleteExternalFile(event, 'C:/Users/test/Notes/note.md')

      expect(shell.trashItem).toHaveBeenCalledWith('C:\\Users\\test\\Notes\\note.md')
    })

    it('permanently deletes the file when the trash API fails', async () => {
      vi.mocked(shell.trashItem).mockRejectedValue(new Error('Failed to move item to trash'))

      await fileStorage.deleteExternalFile(event, tmpFile)

      expect(fs.existsSync(tmpFile)).toBe(false)
    })

    it('does not invoke the trash API for an empty path', async () => {
      await fileStorage.deleteExternalFile(event, '')

      expect(shell.trashItem).not.toHaveBeenCalled()
    })
  })

  describe('deleteExternalDir', () => {
    let tmpDir: string

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filestorage-delete-dir-test-'))
      vi.mocked(shell.trashItem).mockResolvedValue(undefined)
    })

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('normalizes the path before passing it to the platform trash API', async () => {
      const portablePath = tmpDir.replace(/\\/g, '/')

      await fileStorage.deleteExternalDir(event, portablePath)

      expect(shell.trashItem).toHaveBeenCalledWith(tmpDir)
    })

    it('does not invoke the trash API for an empty path', async () => {
      await fileStorage.deleteExternalDir(event, '')

      expect(shell.trashItem).not.toHaveBeenCalled()
    })
  })

  describe('extractText', () => {
    let tmpFile: string

    beforeEach(() => {
      tmpFile = path.join(os.tmpdir(), `filestorage-read-test-${uniqueId()}.md`)
      fs.writeFileSync(tmpFile, 'Hello 世界\nsecond line')
    })

    afterEach(() => {
      fs.rmSync(tmpFile, { force: true })
    })

    it('returns the content of a non-document file verbatim', async () => {
      await expect(fileStorage.extractText(tmpFile)).resolves.toBe('Hello 世界\nsecond line')
    })

    it('extracts document content from an uppercase DOCX extension', async () => {
      const documentPath = path.join(os.tmpdir(), `filestorage-read-test-${uniqueId()}.DOCX`)
      fs.writeFileSync(documentPath, 'not plain text')
      documentParserMocks.parseOfficeAsync.mockResolvedValueOnce('extracted document text')

      try {
        await expect(fileStorage.extractText(documentPath)).resolves.toBe('extracted document text')
      } finally {
        fs.rmSync(documentPath, { force: true })
      }
    })

    it('extracts document content from an uppercase DOC extension', async () => {
      const documentPath = path.join(os.tmpdir(), `filestorage-read-test-${uniqueId()}.DOC`)
      fs.writeFileSync(documentPath, 'not plain text')
      documentParserMocks.extractWord.mockResolvedValueOnce({
        getBody: () => 'extracted legacy document text',
        getTextboxes: () => '',
        getFootnotes: () => '',
        getEndnotes: () => ''
      })

      try {
        await expect(fileStorage.extractText(documentPath)).resolves.toBe('extracted legacy document text')
      } finally {
        fs.rmSync(documentPath, { force: true })
      }
    })
  })

  // Catches an inverted canceled/filePath check (cancel writing a file, confirm
  // returning false) and a lost 'base64' encoding (literal base64 text on disk).
  describe('saveImage', () => {
    it('returns false and writes nothing when the save dialog is canceled', async () => {
      vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: undefined } as never)

      await expect(fileStorage.saveImage(event, 'pic', 'data:image/png;base64,AAAA')).resolves.toBe(false)
    })

    it('decodes the base64 payload to disk and returns true on confirm', async () => {
      const tmpFile = path.join(os.tmpdir(), `测试-图片-${uniqueId()}.png`)
      vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: tmpFile })
      const payload = Buffer.from('fake-png-bytes').toString('base64')

      try {
        await expect(fileStorage.saveImage(event, 'pic', `data:image/png;base64,${payload}`)).resolves.toBe(true)
        expect(fs.readFileSync(tmpFile).equals(Buffer.from('fake-png-bytes'))).toBe(true)
      } finally {
        fs.rmSync(tmpFile, { force: true })
      }
    })

    it('parents the image save dialog to the caller window, keeping a Unicode file name', async () => {
      const ownerWindow = { isDestroyed: () => false } as Electron.BrowserWindow
      vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: undefined } as never)

      await expect(
        fileStorage.saveImage(mockSenderWindow(ownerWindow), '图片-导出', 'data:image/png;base64,AAAA')
      ).resolves.toBe(false)

      expect(dialog.showSaveDialog).toHaveBeenCalledWith(
        ownerWindow,
        expect.objectContaining({ defaultPath: '图片-导出.png' })
      )
    })

    it('falls back to an unparented dialog when the sender window is gone', async () => {
      vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: undefined } as never)

      await expect(
        fileStorage.saveImage(mockSenderWindow(null), '图片-导出', 'data:image/png;base64,AAAA')
      ).resolves.toBe(false)

      expect(dialog.showSaveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: '图片-导出.png' }))
    })
  })

  it('imports both native Markdown extensions without losing same-name files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-import-'))
    try {
      const names = [
        'manual.MD',
        'manual.MarkDown',
        'ignored.txt',
        'truncated.md',
        'minutes.md',
        'short.md',
        'mixed.md'
      ]
      const folder = path.join(root, 'source', 'manuals')
      fs.mkdirSync(folder, { recursive: true })
      const sources = names.map((name) => path.join(folder, name))
      fs.writeFileSync(sources[0], Buffer.from('\uFEFF' + names[0], 'utf16le'))
      fs.writeFileSync(sources[1], Buffer.from('\uFEFF' + names[1], 'utf16le').swap16())
      fs.writeFileSync(sources[2], names[2])
      fs.writeFileSync(sources[3], Buffer.from([0xff, 0xfe, 0x41]))
      const minutes = '# Café\nRésumé du projet : coût prévu, 20 €.'
      fs.writeFileSync(sources[4], iconv.encode(minutes, 'windows-1252'))
      fs.writeFileSync(sources[5], iconv.encode('# 项目\n', 'gbk'))
      fs.writeFileSync(sources[6], Buffer.from('23232052656e646572657220cffbb7d1d5df', 'hex'))

      const strictTarget = path.join(root, 'notes-strict')
      const strictResult = await fileStorage.batchUploadMarkdownFiles(event, sources, strictTarget)
      expect(strictResult).toMatchObject({ fileCount: 2, failedFiles: 4, skippedFiles: 1 })
      const strictOutput = fs
        .readdirSync(strictTarget, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
      expect(strictOutput.map((entry) => entry.name).sort()).toEqual(['manual.md', 'manual1.md'])
      expect(
        strictOutput.map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8')).sort()
      ).toEqual(names.slice(0, 2))

      const mixedBatchTarget = path.join(root, 'notes-mixed-batch')
      const mixedBatchResult = await fileStorage.batchUploadMarkdownFiles(event, sources, mixedBatchTarget, {
        4: 'windows-1252',
        5: 'gb18030',
        6: 'gb18030'
      })
      expect(mixedBatchResult).toMatchObject({ fileCount: 5, failedFiles: 1, skippedFiles: 1 })
      const mixedBatchOutput = fs
        .readdirSync(mixedBatchTarget, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
      expect(mixedBatchOutput.map((entry) => entry.name).sort()).toEqual([
        'manual.md',
        'manual1.md',
        'minutes.md',
        'mixed.md',
        'short.md'
      ])
      expect(
        mixedBatchOutput.map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8')).sort()
      ).toEqual([minutes, '# 项目\n', '## Renderer 消费者', ...names.slice(0, 2)])

      const partialConfirmedTarget = path.join(root, 'notes-partial-confirmed')
      const partialConfirmedResult = await fileStorage.batchUploadMarkdownFiles(
        event,
        [sources[4], sources[6]],
        partialConfirmedTarget,
        { 0: 'windows-1252' }
      )
      expect(partialConfirmedResult).toMatchObject({ fileCount: 1, failedFiles: 1, skippedFiles: 0 })
      const partialConfirmedOutput = fs
        .readdirSync(partialConfirmedTarget, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
      expect(partialConfirmedOutput.map((entry) => entry.name)).toEqual(['minutes.md'])
      expect(
        partialConfirmedOutput.map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8'))
      ).toEqual([minutes])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('shortens deduplicated note filenames to the filesystem limit instead of failing', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-import-length-'))
    try {
      const sourceDir = path.join(root, 'source')
      fs.mkdirSync(sourceDir, { recursive: true })
      const title = 'a'.repeat(FILE_NAME_MAX_LENGTH - '.md'.length)
      const source = path.join(sourceDir, `${title}.md`)
      fs.writeFileSync(source, '# long title note')
      const target = path.join(root, 'notes')

      const first = await fileStorage.batchUploadMarkdownFiles(event, [source], target)
      expect(first).toMatchObject({ fileCount: 1, failedFiles: 0 })

      const second = await fileStorage.batchUploadMarkdownFiles(event, [source], target)
      expect(second).toMatchObject({ fileCount: 1, failedFiles: 0 })

      const imported = fs
        .readdirSync(target, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
      expect(imported).toHaveLength(2)
      expect(imported.every((entry) => entry.name.length <= FILE_NAME_MAX_LENGTH)).toBe(true)
      expect(
        imported.every(
          (entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8') === '# long title note'
        )
      ).toBe(true)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  describe('fileNameGuard', () => {
    let tmpDir: string

    beforeEach(() => {
      tmpDir = path.join(os.tmpdir(), `filestorage-filenameguard-test-${uniqueId()}`)
      fs.mkdirSync(tmpDir, { recursive: true })
      fs.writeFileSync(path.join(tmpDir, 'a.md'), 'a')
      fs.writeFileSync(path.join(tmpDir, 'b.md'), 'b')
    })

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('reports that the requested name is already taken', async () => {
      const result = await fileStorage.fileNameGuard(event, tmpDir, 'b', true)
      expect(result.exists).toBe(true)
      // safeName stays the deduplicated suggestion for callers that want it
      expect(result.safeName).toBe('b1')
    })

    it('reports collisions after reserving the Markdown extension budget', async () => {
      const stem = 'a'.repeat(FILE_NAME_MAX_LENGTH - '.md'.length)
      fs.writeFileSync(path.join(tmpDir, `${stem}.md`), 'existing')
      const result = await fileStorage.fileNameGuard(event, tmpDir, `${stem}b`, true)
      expect(result.exists).toBe(true)
      expect(result.safeName).toBe(`${stem.slice(0, -1)}1`)
      expect(fs.readFileSync(path.join(tmpDir, `${stem}.md`), 'utf8')).toBe('existing')
    })

    it('keeps a nonempty stem when truncation removes its last non-dot character', async () => {
      const result = await fileStorage.fileNameGuard(
        event,
        tmpDir,
        `${'.'.repeat(FILE_NAME_MAX_LENGTH - '.md'.length)}x`,
        true
      )
      expect(result.safeName).not.toBe('')
      expect(result.safeName).not.toMatch(/^\./)
      expect(result.exists).toBe(false)
    })

    it('reports a fresh name as available and keeps it unchanged', async () => {
      const result = await fileStorage.fileNameGuard(event, tmpDir, 'fresh', true)
      expect(result.exists).toBe(false)
      expect(result.safeName).toBe('fresh')
    })

    it('applies the same rule to directories', async () => {
      fs.mkdirSync(path.join(tmpDir, 'folder'))
      const result = await fileStorage.fileNameGuard(event, tmpDir, 'folder', false)
      expect(result.exists).toBe(true)
      expect(result.safeName).toBe('folder1')
    })
  })
})

function uniqueId(): string {
  return `${process.pid}-${Math.floor(Math.random() * 1e9)}`
}
