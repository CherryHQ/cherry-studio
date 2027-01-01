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
    let tmpFile: string

    beforeEach(() => {
      tmpFile = path.join(os.tmpdir(), `filestorage-test-${uniqueId()}.txt`)
    })

    afterEach(() => {
      fs.rmSync(tmpFile, { force: true })
    })

    it('writes the given content', async () => {
      await fileStorage.writeFile(event, tmpFile, 'content')
      expect(fs.readFileSync(tmpFile, 'utf-8')).toBe('content')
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

  it('keeps imported notes visible when the source folder and filename start with dots', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-import-'))
    try {
      const source = path.join(root, '.NET', '.env.markdown')
      fs.mkdirSync(path.dirname(source))
      fs.writeFileSync(source, 'Configuration')
      const target = path.join(root, 'notes')

      await fileStorage.batchUploadMarkdownFiles(event, [source], target)

      const files = fs.readdirSync(target, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
      expect(files).toHaveLength(1)
      expect(path.basename(files[0].parentPath)).toBe('_.NET')
      expect(files[0].name).toBe('_.env.md')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps sibling .NET, _.NET, and Other directories separate regardless of input order', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-import-collision-'))
    try {
      const dotFile = path.join(root, 'bundle', '.NET', 'note.md')
      const underscoreFile = path.join(root, 'bundle', '_.NET', 'note.md')
      const otherFile = path.join(root, 'bundle', 'Other', 'note.md')
      for (const [filePath, body] of [
        [dotFile, '# from dot'],
        [underscoreFile, '# from underscore'],
        [otherFile, '# from other']
      ] as const) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        fs.writeFileSync(filePath, body)
      }

      for (const [label, sources] of [
        ['dot-first', [dotFile, underscoreFile, otherFile]],
        ['underscore-first', [underscoreFile, dotFile, otherFile]]
      ] as const) {
        const target = path.join(root, `notes-${label}`)
        const result = await fileStorage.batchUploadMarkdownFiles(event, [...sources], target)
        expect(result).toMatchObject({ fileCount: 3, failedFiles: 0, skippedFiles: 0 })

        const files = fs.readdirSync(target, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
        expect(files).toHaveLength(3)

        const byDir = new Map(
          files.map((entry) => [
            path.basename(entry.parentPath),
            fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8')
          ])
        )
        expect(byDir.size).toBe(3)
        expect(byDir.get('_.NET')).toBe('# from underscore')
        expect(byDir.get('_.NET1')).toBe('# from dot')
        expect(byDir.get('Other')).toBe('# from other')
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  const sigmaPrefix = 'a'.repeat(251)
  const sigmaSource = `.${sigmaPrefix}Σx`
  const sigmaLiteral = `_.${sigmaPrefix}σ`
  const sigmaTarget = `_.${sigmaPrefix}1`

  it.each([
    {
      operation: 'clamping to a trailing sigma',
      dot: sigmaSource,
      siblings: [sigmaLiteral, 'Other'],
      expected: sigmaTarget
    },
    {
      operation: 'clamping',
      dot: `.${'a'.repeat(248)}éx中`,
      siblings: [`_.${'a'.repeat(248)}e\u0301x`, 'Other'],
      expected: `_.${'a'.repeat(248)}éx1`
    },
    {
      operation: 'suffix allocation',
      dot: '.Café',
      siblings: ['_.Café', '_.Cafe\u03011'],
      expected: '_.Café2'
    }
  ])('keeps Unicode-equivalent siblings physically separate after $operation', async ({ dot, siblings, expected }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-import-unicode-'))
    try {
      const sources = [dot, ...siblings].map((name) => {
        const dir = path.join(root, 'bundle', name)
        fs.mkdirSync(dir, { recursive: true })
        const note = path.join(dir, 'note.md')
        fs.writeFileSync(note, name)
        return note
      })
      const target = path.join(root, 'notes')
      const result = await fileStorage.batchUploadMarkdownFiles(event, sources, target)

      expect(result).toEqual({ fileCount: 3, folderCount: 5, failedFiles: 0, skippedFiles: 0 })
      const entries = fs.readdirSync(target, { recursive: true, withFileTypes: true })
      expect(entries.filter((entry) => entry.isDirectory())).toHaveLength(result.folderCount)
      const parent = path.join(target, path.basename(root), 'bundle')
      expect(fs.readdirSync(parent)).toHaveLength(3)
      for (const name of [expected, ...siblings]) {
        expect(fs.readFileSync(path.join(parent, name, 'note.md'), 'utf8')).toBe(name === expected ? dot : name)
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps a clamped final sigma separate from an existing destination folder', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-import-existing-'))
    try {
      const source = path.join(root, 'bundle', sigmaSource, 'new.md')
      const target = path.join(root, 'notes')
      const parent = path.join(target, path.basename(root), 'bundle')
      const existing = path.join(parent, sigmaLiteral)
      fs.mkdirSync(path.dirname(source), { recursive: true })
      fs.writeFileSync(source, 'Imported')
      fs.mkdirSync(existing, { recursive: true })
      fs.writeFileSync(path.join(existing, 'original.md'), 'Original')

      const result = await fileStorage.batchUploadMarkdownFiles(event, [source], target)

      expect(result).toEqual({ fileCount: 1, folderCount: 3, failedFiles: 0, skippedFiles: 0 })
      const entries = fs.readdirSync(target, { recursive: true, withFileTypes: true })
      expect(entries.filter((entry) => entry.isDirectory())).toHaveLength(result.folderCount + 1)
      expect(fs.readdirSync(existing)).toEqual(['original.md'])
      expect(fs.readFileSync(path.join(parent, sigmaTarget, 'new.md'), 'utf8')).toBe('Imported')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('imports a 255-byte dot-prefixed directory alongside a regular note without ENAMETOOLONG', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-import-255-'))
    try {
      const longDotDir = `.${'a'.repeat(FILE_NAME_MAX_LENGTH - 1)}`
      const longNote = path.join(root, 'bundle', longDotDir, 'deep.md')
      const regularNote = path.join(root, 'bundle', 'Other', 'regular.md')
      fs.mkdirSync(path.dirname(longNote), { recursive: true })
      fs.mkdirSync(path.dirname(regularNote), { recursive: true })
      fs.writeFileSync(longNote, '# long dot folder')
      fs.writeFileSync(regularNote, '# regular folder')
      const target = path.join(root, 'notes')

      const result = await fileStorage.batchUploadMarkdownFiles(event, [longNote, regularNote], target)
      expect(result).toMatchObject({ fileCount: 2, failedFiles: 0, skippedFiles: 0 })

      const files = fs.readdirSync(target, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
      expect(files).toHaveLength(2)
      expect(files.every((entry) => Buffer.byteLength(path.basename(entry.parentPath), 'utf8') <= 255)).toBe(true)
      expect(files.map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8')).sort()).toEqual([
        '# long dot folder',
        '# regular folder'
      ])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('counts affected notes and imports healthy siblings when a writable destination cannot be listed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-import-permissions-'))
    const target = path.join(root, 'notes')
    const restricted = path.join(target, 'Bundle', 'Restricted')
    try {
      const sources = ['Restricted/.NET/0.md', 'Healthy/sub/1.md', 'Restricted/.NET/2.md'].map((relative) => {
        const source = path.join(root, 'Bundle', relative)
        fs.mkdirSync(path.dirname(source), { recursive: true })
        fs.writeFileSync(source, relative)
        return source
      })
      fs.mkdirSync(path.join(restricted, '_.NET'), { recursive: true })
      const canRestrict = process.platform !== 'win32' && process.getuid?.() !== 0
      if (canRestrict) {
        fs.chmodSync(restricted, 0o300)
      } else {
        vi.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(
          Object.assign(new Error('Permission denied'), { code: 'EACCES' })
        )
      }
      try {
        const result = await fileStorage.batchUploadMarkdownFiles(event, sources, target)
        expect(result).toEqual({ fileCount: 1, folderCount: 3, failedFiles: 2, skippedFiles: 0 })
      } finally {
        if (canRestrict) fs.chmodSync(restricted, 0o700)
      }
      expect(fs.readdirSync(restricted, { recursive: true })).toEqual(['_.NET'])
      expect(fs.readFileSync(path.join(target, 'Bundle', 'Healthy', 'sub', '1.md'), 'utf8')).toBe('Healthy/sub/1.md')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('counts folder creation failures accurately and continues importing remaining notes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-import-mkdir-fail-'))
    try {
      const badNote = path.join(root, 'bundle', 'Blocked', 'blocked.md')
      const goodNote = path.join(root, 'bundle', 'Healthy', 'healthy.md')
      fs.mkdirSync(path.dirname(badNote), { recursive: true })
      fs.mkdirSync(path.dirname(goodNote), { recursive: true })
      fs.writeFileSync(badNote, '# blocked')
      fs.writeFileSync(goodNote, '# healthy')
      const target = path.join(root, 'notes')

      const originalMkdir = fs.promises.mkdir.bind(fs.promises)
      const mkdirSpy = vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (dirPath, options) => {
        if (String(dirPath).endsWith(`${path.sep}Blocked`)) {
          const err = Object.assign(new Error('ENAMETOOLONG: name too long'), { code: 'ENAMETOOLONG' })
          throw err
        }
        return originalMkdir(dirPath, options)
      })

      try {
        const result = await fileStorage.batchUploadMarkdownFiles(event, [badNote, goodNote], target)
        expect(result).toMatchObject({ fileCount: 1, failedFiles: 1, skippedFiles: 0 })
        expect(result.folderCount).toBe(3) // root basename, bundle, Healthy (excluding Blocked)

        const files = fs.readdirSync(target, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
        expect(files).toHaveLength(1)
        expect(files[0].name).toBe('healthy.md')
      } finally {
        mkdirSpy.mockRestore()
      }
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
