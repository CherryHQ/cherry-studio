import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  addDir as AddDir,
  addDirInDirectory as AddDirInDirectory,
  addNote as AddNote,
  addNoteInDirectory as AddNoteInDirectory,
  ResolvedNotesPath
} from '../NotesService'

const mocks = vi.hoisted(() => ({
  error: vi.fn(),
  request: vi.fn(),
  warn: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ error: mocks.error, warn: mocks.warn })
  }
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (...args: unknown[]) => mocks.request(...args)
  }
}))

vi.mock('@renderer/utils/file', () => ({
  getFileDirectory: vi.fn(() => '/notes')
}))

let resolveNotesPath: (parentPath: string) => Promise<ResolvedNotesPath>

describe('renameNode', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['file', 'Existing.md', 'Existing.md', 'Existing.md'],
    ['file', 'Existing.md', 'Existing.MD', 'Existing.md'],
    ['file', 'New.md', 'Renamed.md', 'Renamed.md'],
    ['file', 'Existing.MD', 'Existing.md', 'Existing.MD'],
    ['file', 'Guide.md.md', 'Guide.md', 'Guide.md.md'],
    ['folder', 'New', 'Folder.md', 'Folder.md']
  ] as const)('handles a .md title when renaming a %s (%s)', async (type, sourceName, title, targetName) => {
    const { renameNode } = await import('../NotesService')
    const externalPath = `/notes/${sourceName}`
    const targetPath = `/notes/${targetName}`
    const files = new Map([[externalPath, 'Content']])
    mocks.request.mockImplementation(async (channel, path) => channel === 'file.has_exact_entry' && files.has(path))
    const rename = async (source: string, name: string) => {
      const content = files.get(source)
      if (content === undefined || files.has(name)) throw new Error('Invalid move')
      files.delete(source)
      files.set(name, content)
    }
    vi.stubGlobal('api', {
      file: {
        checkFileName: async (dir: string, name: string, isFile: boolean) => {
          const exists = files.has(`${dir}/${name}${isFile ? '.md' : ''}`)
          return { safeName: exists ? `${name}1` : name, exists }
        },
        rename: async (source: string, name: string) => rename(source, `/notes/${name}.md`),
        renameDir: async (source: string, name: string) => rename(source, `/notes/${name}`)
      }
    })
    const result = renameNode(
      {
        type,
        externalPath,
        id: externalPath,
        name: type === 'file' ? sourceName.slice(0, -3) : sourceName,
        treePath: `/${sourceName}`,
        createdAt: '',
        updatedAt: ''
      },
      title
    )

    await expect(result).resolves.toEqual({
      path: targetPath,
      name: type === 'file' ? targetName.slice(0, -3) : targetName
    })
    expect([...files]).toEqual([[targetPath, 'Content']])
  })

  it('does not report success when the directory cannot be checked', async () => {
    const { renameNode } = await import('../NotesService')
    mocks.request.mockRejectedValueOnce(new Error('Cannot read directory'))
    await expect(
      renameNode(
        {
          type: 'file',
          id: '/notes/Existing.MD',
          externalPath: '/notes/Existing.MD',
          name: 'Existing',
          treePath: '/Existing',
          createdAt: '',
          updatedAt: ''
        },
        'Existing.md'
      )
    ).rejects.toThrow('Cannot read directory')
  })

  it.each([
    ['Draft.md', 'Existing.md'],
    ['Existing.MD', 'Existing.md'],
    ['Existing.md', 'Existing.MD']
  ])('rejects renaming %s onto an occupied %s', async (sourceName, destination) => {
    const { renameNode } = await import('../NotesService')
    const externalPath = `/notes/${sourceName}`
    const files = new Map([
      [externalPath, 'Source'],
      [`/notes/${destination}`, 'Destination']
    ])
    mocks.request.mockImplementation(async (channel, path) => channel === 'file.has_exact_entry' && files.has(path))
    vi.stubGlobal('api', {
      file: {
        checkFileName: async (dir: string, name: string) => ({
          safeName: name,
          exists: files.has(`${dir}/${name}.md`)
        })
      }
    })

    await expect(
      renameNode(
        {
          type: 'file',
          externalPath,
          id: externalPath,
          name: sourceName.slice(0, -3),
          treePath: '/Draft',
          createdAt: '',
          updatedAt: ''
        },
        destination
      )
    ).rejects.toThrow('Target name already exists')
    expect([...files]).toEqual([
      [externalPath, 'Source'],
      [`/notes/${destination}`, 'Destination']
    ])
  })

  it.each(['file', 'folder'] as const)(
    'keeps a %s at its current path when the new name would hide it',
    async (type) => {
      const { HiddenNoteNameError, renameNode } = await import('../NotesService')
      const rename = vi.fn()
      vi.stubGlobal('api', {
        file: { checkFileName: async () => ({ safeName: '.NET', exists: false }), rename, renameDir: rename }
      })
      const externalPath = type === 'file' ? '/notes/Guide.md' : '/notes/Guide'
      const node = {
        type,
        externalPath,
        id: externalPath,
        name: 'Guide',
        treePath: '/Guide',
        createdAt: '',
        updatedAt: ''
      }

      await expect(renameNode(node, '.NET')).rejects.toBeInstanceOf(HiddenNoteNameError)
      expect(rename).not.toHaveBeenCalled()
    }
  )
})

describe('addDir', () => {
  let addDir: typeof AddDir

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.resetModules()
    ;({ addDir } = await import('../NotesService'))
  })

  afterEach(() => vi.unstubAllGlobals())

  it.each(['', '/protected-notes'])('falls back to the default notes root for preference %j', async (preference) => {
    mocks.request.mockImplementation(async (channel: string) => {
      if (channel === 'app.get_info') return { notesPath: '/default-notes' }
      if (channel === 'file.validate_notes_directory') return false
      throw new Error(`Unexpected IPC route: ${channel}`)
    })
    const checkFileName = vi.fn().mockResolvedValue({ safeName: 'Folder' })
    const mkdir = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('api', { file: { checkFileName, mkdir } })

    await expect(addDir('Folder', preference)).resolves.toEqual({
      path: '/default-notes/Folder',
      name: 'Folder'
    })
    expect(checkFileName).toHaveBeenCalledWith('/default-notes', 'Folder', false)
    expect(mkdir).toHaveBeenCalledExactlyOnceWith('/default-notes/Folder')
  })
})

describe('addDirInDirectory', () => {
  let addDirInDirectory: typeof AddDirInDirectory
  const checkFileName = vi.fn()
  const mkdir = vi.fn()

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.resetModules()
    ;({ addDirInDirectory } = await import('../NotesService'))
    checkFileName.mockReset().mockResolvedValue({ safeName: 'Folder' })
    mkdir.mockReset().mockResolvedValue(undefined)
    vi.stubGlobal('api', { file: { checkFileName, mkdir } })
  })

  afterEach(() => vi.unstubAllGlobals())

  it('creates a subfolder inside the specified directory and keeps an existing folder with the same name', async () => {
    mocks.request.mockImplementation(async (channel: string) => {
      if (channel === 'app.get_info') return { notesPath: '/default-notes' }
      if (channel === 'file.validate_notes_directory') return false
      throw new Error(`Unexpected IPC route: ${channel}`)
    })
    const directory = '/default-notes/Projects'
    const existing = new Set(['/default-notes/Projects/Untitled Folder'])
    const newPath = '/default-notes/Projects/Untitled Folder1'
    checkFileName.mockImplementation(async (dir: string, name: string) => ({
      safeName: existing.has(`${dir}/${name}`) ? `${name}1` : name
    }))
    mkdir.mockImplementation(async (path: string) => {
      existing.add(path)
    })

    await expect(addDirInDirectory('Untitled Folder', directory)).resolves.toEqual({
      path: newPath,
      name: 'Untitled Folder1'
    })
    expect(mocks.request).not.toHaveBeenCalled()
    expect(checkFileName).toHaveBeenCalledExactlyOnceWith(directory, 'Untitled Folder', false)
    expect(mkdir).toHaveBeenCalledExactlyOnceWith(newPath)
    expect(existing.has('/default-notes/Projects/Untitled Folder')).toBe(true)
  })

  it('propagates the mkdir error from the specified subdirectory', async () => {
    const error = new Error('Permission denied')
    mkdir.mockRejectedValueOnce(error)

    await expect(addDirInDirectory('Folder', '/default-notes/Projects')).rejects.toBe(error)
    expect(mkdir).toHaveBeenCalledExactlyOnceWith('/default-notes/Projects/Folder')
  })

  it.each(['', '   '])('rejects an empty directory %j before any file or IPC call', async (directory) => {
    await expect(addDirInDirectory('Folder', directory)).rejects.toThrow('Target notes directory is required')
    expect(checkFileName).not.toHaveBeenCalled()
    expect(mkdir).not.toHaveBeenCalled()
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it.each([
    ['C:\\Users\\Alice\\Notes\\Folder\\', 'C:/Users/Alice/Notes/Folder', 'C:/Users/Alice/Notes/Folder/Folder'],
    ['/', '/', '/Folder'],
    ['C:\\', 'C:/', 'C:/Folder'],
    ['C:/', 'C:/', 'C:/Folder'],
    ['\\\\server\\share\\', '//server/share', '//server/share/Folder'],
    ['\\\\server\\share\\Notes\\Sub\\', '//server/share/Notes/Sub', '//server/share/Notes/Sub/Folder']
  ])('uses the normalized directory for lookup and creation for %j', async (directory, basePath, folderPath) => {
    await expect(addDirInDirectory('Folder', directory)).resolves.toEqual({ path: folderPath, name: 'Folder' })
    expect(checkFileName).toHaveBeenCalledExactlyOnceWith(basePath, 'Folder', false)
    expect(mkdir).toHaveBeenCalledExactlyOnceWith(folderPath)
  })
})

describe('addNote', () => {
  let addNote: typeof AddNote

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.resetModules()
    ;({ addNote } = await import('../NotesService'))
  })

  afterEach(() => vi.unstubAllGlobals())

  it('saves a dot-prefixed title under a visible name without overwriting an existing note', async () => {
    mocks.request.mockResolvedValue({ notesPath: '/notes' })
    const saved = new Map([['/notes/_.NET.md', 'Original']])
    vi.stubGlobal('api', {
      file: {
        checkFileName: async (dir: string, name: string) => ({
          safeName: saved.has(`${dir}/${name}.md`) ? `${name}1` : name
        }),
        write: (path: string, content: string) => saved.set(path, content)
      }
    })

    const note = await addNote('.NET', 'New selection', '/notes')

    expect(note.path).toBe('/notes/_.NET1.md')
    expect(saved.get(note.path)).toBe('New selection')
    expect(saved.get('/notes/_.NET.md')).toBe('Original')
  })

  it.each(['', '/protected-notes'])('falls back to the default notes root for preference %j', async (preference) => {
    mocks.request.mockImplementation(async (channel: string) => {
      if (channel === 'app.get_info') return { notesPath: '/default-notes' }
      if (channel === 'file.validate_notes_directory') return false
      throw new Error(`Unexpected IPC route: ${channel}`)
    })
    const checkFileName = vi.fn().mockResolvedValue({ safeName: 'Note' })
    const write = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('api', { file: { checkFileName, write } })

    await expect(addNote('Note', 'Content', preference)).resolves.toEqual({
      path: '/default-notes/Note.md',
      name: 'Note'
    })
    expect(checkFileName).toHaveBeenCalledWith('/default-notes', 'Note', true)
    expect(write).toHaveBeenCalledExactlyOnceWith('/default-notes/Note.md', 'Content')
  })
})

describe('addNoteInDirectory', () => {
  let addNoteInDirectory: typeof AddNoteInDirectory
  const checkFileName = vi.fn()
  const write = vi.fn()

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.resetModules()
    ;({ addNoteInDirectory } = await import('../NotesService'))
    checkFileName.mockReset().mockResolvedValue({ safeName: 'Note' })
    write.mockReset().mockResolvedValue(undefined)
    vi.stubGlobal('api', { file: { checkFileName, write } })
  })

  afterEach(() => vi.unstubAllGlobals())

  it.each(['Untitled Note', 'Untitled Note.md', 'Untitled Note.MD'])(
    'creates a unique Markdown file for the title %s',
    async (title) => {
      mocks.request.mockImplementation(async (channel: string) => {
        if (channel === 'app.get_info') return { notesPath: '/default-notes' }
        if (channel === 'file.validate_notes_directory') return false
        throw new Error(`Unexpected IPC route: ${channel}`)
      })
      const directory = '/default-notes/Projects'
      const existingPath = '/default-notes/Projects/Untitled Note.md'
      const newPath = '/default-notes/Projects/Untitled Note1.md'
      const saved = new Map([[existingPath, 'Original']])
      checkFileName.mockImplementation(async (dir: string, name: string) => ({
        safeName: saved.has(`${dir}/${name}.md`) ? `${name}1` : name
      }))
      write.mockImplementation(async (path: string, content: string) => saved.set(path, content))

      await expect(addNoteInDirectory(title, 'Second', directory)).resolves.toEqual({
        path: newPath,
        name: 'Untitled Note1'
      })
      expect(mocks.request).not.toHaveBeenCalled()
      expect(checkFileName).toHaveBeenCalledExactlyOnceWith(directory, 'Untitled Note', true)
      expect(write).toHaveBeenCalledExactlyOnceWith(newPath, 'Second')
      expect(saved.get(existingPath)).toBe('Original')
    }
  )

  it('propagates the write error from the specified subdirectory', async () => {
    const error = new Error('Permission denied')
    write.mockRejectedValueOnce(error)

    await expect(addNoteInDirectory('Note', 'Content', '/default-notes/Projects')).rejects.toBe(error)
    expect(write).toHaveBeenCalledExactlyOnceWith('/default-notes/Projects/Note.md', 'Content')
  })

  it.each(['', '   '])('rejects an empty directory %j before any file or IPC call', async (directory) => {
    await expect(addNoteInDirectory('Note', 'Content', directory)).rejects.toThrow('Target notes directory is required')
    expect(checkFileName).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it.each([
    ['C:\\Users\\Alice\\Notes\\Folder\\', 'C:/Users/Alice/Notes/Folder', 'C:/Users/Alice/Notes/Folder/Note.md'],
    ['/', '/', '/Note.md'],
    ['C:\\', 'C:/', 'C:/Note.md'],
    ['C:/', 'C:/', 'C:/Note.md'],
    ['\\\\server\\share\\', '//server/share', '//server/share/Note.md'],
    ['\\\\server\\share\\Notes\\Sub\\', '//server/share/Notes/Sub', '//server/share/Notes/Sub/Note.md']
  ])('uses the normalized directory for lookup and writing for %j', async (directory, basePath, notePath) => {
    await expect(addNoteInDirectory('Note', 'Content', directory)).resolves.toEqual({ path: notePath, name: 'Note' })
    expect(checkFileName).toHaveBeenCalledExactlyOnceWith(basePath, 'Note', true)
    expect(write).toHaveBeenCalledExactlyOnceWith(notePath, 'Content')
  })
})

describe('uploadNotes', () => {
  const makeRelFile = (relPath: string, body: string) => {
    const name = relPath.slice(relPath.lastIndexOf('/') + 1)
    const data = new TextEncoder().encode(body).buffer
    return Object.assign(new File([data], name), {
      arrayBuffer: async () => data,
      webkitRelativePath: relPath
    })
  }

  beforeEach(() => {
    mocks.request.mockResolvedValue([])
  })
  afterEach(() => vi.unstubAllGlobals())

  it('imports picker and folder Markdown files under visible, distinct names with one .md suffix', async () => {
    const saved = new Map([['/notes/_.NET.md', 'Existing']])
    const file = {
      mkdir: vi.fn(),
      checkFileName: async (dir: string, name: string) => ({
        safeName: saved.has(`${dir}/${name}.md`) ? name + '1' : name
      }),
      write: async (path: string, content: string) => saved.set(path, content)
    }
    vi.stubGlobal('api', { file })
    const inputs = ['README.md', 'README.markdown', 'guide/.NET/CHANGELOG.MD', '.NET.MarkDown', 'skip.txt'].map(
      (path) => {
        const name = path.slice(path.lastIndexOf('/') + 1)
        const bytes = name === 'README.markdown' ? Buffer.from('\uFEFF' + path, 'utf16le') : Buffer.from(path)
        const data = Uint8Array.from(bytes).buffer
        return Object.assign(new File([data], name), {
          arrayBuffer: async () => data,
          webkitRelativePath: path.includes('/') ? path : ''
        })
      }
    )
    const { uploadNotes } = await import('../NotesService')
    await expect(uploadNotes(inputs, '/notes')).resolves.toMatchObject({
      fileCount: 4,
      skippedFiles: 1,
      failedFiles: 0
    })
    expect(saved.size).toBe(5)
    expect(saved.get('/notes/_.NET.md')).toBe('Existing')
    expect(saved.get('/notes/_.NET1.md')).toBe('.NET.MarkDown')
    expect(new Set([saved.get('/notes/README.md'), saved.get('/notes/README1.md')])).toEqual(
      new Set(['README.md', 'README.markdown'])
    )
    expect(saved.get('/notes/guide/_.NET/CHANGELOG.md')).toBe('guide/.NET/CHANGELOG.MD')
  })

  it('rejects unverified GBK notes before writing and decodes mixed batches using per-file encodings', async () => {
    const saved = new Map<string, string>()
    const file = {
      mkdir: vi.fn(),
      checkFileName: async (_dir: string, name: string) => ({ safeName: name }),
      write: async (path: string, content: string) => saved.set(path, content)
    }
    vi.stubGlobal('api', { file })

    const makeFile = (name: string, bytes: Uint8Array) => {
      const data = Uint8Array.from(bytes).buffer
      return Object.assign(new File([data], name), {
        arrayBuffer: async () => data,
        webkitRelativePath: ''
      })
    }

    const ignored = makeFile('ignored.txt', new TextEncoder().encode('ignored'))
    const shortGbk = makeFile('short.md', Uint8Array.from([0x23, 0x20, 0xcf, 0xee, 0xc4, 0xbf, 0x0a]))
    const mixedGbk = makeFile(
      'mixed.md',
      Uint8Array.from([
        0x23, 0x23, 0x20, 0x52, 0x65, 0x6e, 0x64, 0x65, 0x72, 0x65, 0x72, 0x20, 0xcf, 0xfb, 0xb7, 0xd1, 0xd5, 0xdf
      ])
    )
    const frenchWin1252 = makeFile(
      'minutes.md',
      Uint8Array.from([
        0x23, 0x20, 0x43, 0x61, 0x66, 0xe9, 0x0a, 0x52, 0xe9, 0x73, 0x75, 0x6d, 0xe9, 0x20, 0x64, 0x75, 0x20, 0x70,
        0x72, 0x6f, 0x6a, 0x65, 0x74, 0x20, 0x3a, 0x20, 0x63, 0x6f, 0xfb, 0x74, 0x20, 0x70, 0x72, 0xe9, 0x76, 0x75,
        0x2c, 0x20, 0x32, 0x30, 0x20, 0x80, 0x2e
      ])
    )
    const { findNotesNeedingEncoding, uploadNotes } = await import('../NotesService')

    const batch = [ignored, shortGbk, mixedGbk, frenchWin1252]
    const pending = await findNotesNeedingEncoding(batch)
    expect(pending.map(({ fileIndex, name }) => ({ fileIndex, name }))).toEqual([
      { fileIndex: 1, name: 'short.md' },
      { fileIndex: 2, name: 'mixed.md' },
      { fileIndex: 3, name: 'minutes.md' }
    ])

    await expect(uploadNotes(batch, '/notes')).resolves.toMatchObject({
      fileCount: 0,
      failedFiles: 3,
      skippedFiles: 1
    })
    expect(saved.size).toBe(0)

    await expect(
      uploadNotes(batch, '/notes', { 1: 'gb18030', 2: 'gb18030', 3: 'windows-1252' })
    ).resolves.toMatchObject({
      fileCount: 3,
      failedFiles: 0,
      skippedFiles: 1
    })
    expect(saved.get('/notes/short.md')).toBe('# 项目\n')
    expect(saved.get('/notes/mixed.md')).toBe('## Renderer 消费者')
    expect(saved.get('/notes/minutes.md')).toBe('# Café\nRésumé du projet : coût prévu, 20 €.')
  })

  it('continues importing readable files when one selected file rejects arrayBuffer during pre-scan', async () => {
    const saved = new Map<string, string>()
    const file = {
      mkdir: vi.fn(),
      checkFileName: async (_dir: string, name: string) => ({ safeName: name }),
      write: async (path: string, content: string) => saved.set(path, content)
    }
    vi.stubGlobal('api', { file })

    const unreadable = Object.assign(new File([''], 'broken.md'), {
      arrayBuffer: async () => {
        throw new Error('disk read error')
      },
      webkitRelativePath: ''
    })
    const validData = new TextEncoder().encode('# OK\n').buffer
    const readable = Object.assign(new File([validData], 'good.md'), {
      arrayBuffer: async () => validData,
      webkitRelativePath: ''
    })
    const { findNotesNeedingEncoding, uploadNotes } = await import('../NotesService')

    await expect(findNotesNeedingEncoding([unreadable, readable])).resolves.toEqual([])
    await expect(uploadNotes([unreadable, readable], '/notes')).resolves.toMatchObject({
      fileCount: 1,
      failedFiles: 1,
      skippedFiles: 0
    })
    expect(saved.get('/notes/good.md')).toBe('# OK\n')
  })

  it('keeps sibling .NET, _.NET, and Other directories separate in fallback uploads', async () => {
    const saved = new Map<string, string>()
    const createdDirs: string[] = []
    const file = {
      mkdir: vi.fn(async (dir: string) => {
        createdDirs.push(dir)
      }),
      checkFileName: async (_dir: string, name: string) => ({ safeName: name }),
      write: async (filePath: string, content: string) => saved.set(filePath, content)
    }
    vi.stubGlobal('api', { file })

    const inputs = [
      makeRelFile('bundle/.NET/note.md', '# from dot'),
      makeRelFile('bundle/_.NET/note.md', '# from underscore'),
      makeRelFile('bundle/Other/note.md', '# from other')
    ]
    const { uploadNotes } = await import('../NotesService')

    await expect(uploadNotes(inputs, '/notes')).resolves.toMatchObject({
      fileCount: 3,
      failedFiles: 0,
      skippedFiles: 0,
      folderCount: 4
    })
    expect(saved.get('/notes/bundle/_.NET/note.md')).toBe('# from underscore')
    expect(saved.get('/notes/bundle/_.NET1/note.md')).toBe('# from dot')
    expect(saved.get('/notes/bundle/Other/note.md')).toBe('# from other')
    expect(createdDirs).toEqual(
      expect.arrayContaining(['/notes/bundle', '/notes/bundle/_.NET', '/notes/bundle/_.NET1', '/notes/bundle/Other'])
    )
  })

  it.each([
    { kind: 'directory', source: '研'.repeat(86), occupied: '研'.repeat(85), expected: `${'研'.repeat(84)}1` },
    {
      kind: 'file',
      source: `${'研'.repeat(82)}Café.md中`,
      occupied: `${'研'.repeat(82)}CAFE\u0301.md`,
      expected: `${'研'.repeat(82)}Café.md1`
    }
  ])(
    'keeps a transformed fallback folder separate from an existing $kind',
    async ({ kind, source, occupied, expected }) => {
      const target = await mkdtemp(join(tmpdir(), 'notes-fallback-'))
      try {
        const parent = join(target, 'Bundle')
        const existing = join(parent, occupied)
        await mkdir(parent)
        if (kind === 'directory') await mkdir(existing)
        const original = kind === 'directory' ? join(existing, 'unrelated.md') : existing
        await writeFile(original, 'Original')
        mocks.request.mockImplementation(async (route, dir) => {
          if (route === 'file.list_note_import_entries') return readdir(dir)
          throw new Error(`Unexpected route: ${route}`)
        })
        vi.stubGlobal('api', {
          file: {
            mkdir: (dir: string) => mkdir(dir, { recursive: true }),
            checkFileName: async (_dir: string, name: string) => ({ safeName: name }),
            write: writeFile
          }
        })
        const file = makeRelFile(`Bundle/${source}/note.md`, 'Imported')
        const { uploadNotes } = await import('../NotesService')

        await expect(uploadNotes([file], target)).resolves.toMatchObject({
          fileCount: 1,
          folderCount: 2,
          failedFiles: 0,
          skippedFiles: 0
        })
        await expect(readFile(original, 'utf8')).resolves.toBe('Original')
        if (kind === 'directory') await expect(readdir(existing)).resolves.toEqual(['unrelated.md'])
        await expect(readFile(join(parent, expected, 'note.md'), 'utf8')).resolves.toBe('Imported')
      } finally {
        await rm(target, { recursive: true, force: true })
      }
    }
  )

  it('skips transformed subtrees before mkdir when the destination listing fails in fallback uploads', async () => {
    mocks.request.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { code: 'EACCES' }))
    const file = {
      mkdir: vi.fn(),
      checkFileName: async (_dir: string, name: string) => ({ safeName: name }),
      write: vi.fn()
    }
    vi.stubGlobal('api', { file })
    const inputs = [
      makeRelFile('Bundle/Restricted/.NET/0.md', 'Blocked'),
      makeRelFile('Bundle/Healthy/sub/1.md', 'Healthy'),
      makeRelFile('Bundle/Restricted/.NET/deep/2.md', 'Also blocked'),
      makeRelFile('Bundle/Restricted/.NET/skip.txt', 'Skipped')
    ]
    const { uploadNotes } = await import('../NotesService')

    await expect(uploadNotes(inputs, '/notes')).resolves.toMatchObject({
      totalFiles: 4,
      fileCount: 1,
      failedFiles: 2,
      skippedFiles: 1,
      folderCount: 3
    })
    expect(file.mkdir).not.toHaveBeenCalledWith(expect.stringContaining('/Restricted'))
    expect(file.write).toHaveBeenCalledExactlyOnceWith('/notes/Bundle/Healthy/sub/1.md', 'Healthy')
  })

  it('continues importing remaining notes in fallback uploads when one directory fails to create', async () => {
    const saved = new Map<string, string>()
    const file = {
      mkdir: vi.fn(async (dir: string) => {
        if (dir.endsWith('/Blocked')) {
          throw new Error('ENAMETOOLONG: name too long')
        }
      }),
      checkFileName: async (_dir: string, name: string) => ({ safeName: name }),
      write: async (filePath: string, content: string) => saved.set(filePath, content)
    }
    vi.stubGlobal('api', { file })

    const inputs = [
      makeRelFile('bundle/Blocked/deep/note.md', '# blocked'),
      makeRelFile('bundle/Healthy/note.md', '# healthy')
    ]
    const { uploadNotes } = await import('../NotesService')

    await expect(uploadNotes(inputs, '/notes')).resolves.toMatchObject({
      fileCount: 1,
      failedFiles: 1,
      skippedFiles: 0,
      folderCount: 2
    })
    expect(saved.size).toBe(1)
    expect(saved.get('/notes/bundle/Healthy/note.md')).toBe('# healthy')
  })
})

describe('resolveNotesPath', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    vi.resetModules()
    mocks.request.mockImplementation((channel: string) => {
      if (channel === 'app.get_info') return Promise.resolve({ notesPath: '/default-notes' })
      throw new Error(`Unexpected IPC route: ${channel}`)
    })
    ;({ resolveNotesPath } = await import('../NotesService'))
  })

  it('keeps a valid configured Notes path through the typed file route', async () => {
    mocks.request.mockImplementation((channel: string) => {
      if (channel === 'app.get_info') return Promise.resolve({ notesPath: '/default-notes' })
      if (channel === 'file.validate_notes_directory') return Promise.resolve(true)
      throw new Error(`Unexpected IPC route: ${channel}`)
    })

    await expect(resolveNotesPath('/configured-notes')).resolves.toEqual({
      path: '/configured-notes',
      isFallback: false
    })
    expect(mocks.request).toHaveBeenNthCalledWith(1, 'app.get_info')
    expect(mocks.request).toHaveBeenNthCalledWith(2, 'file.validate_notes_directory', '/configured-notes')
  })

  it('falls back to the default Notes directory when typed validation rejects a configured path', async () => {
    mocks.request.mockImplementation((channel: string) => {
      if (channel === 'app.get_info') return Promise.resolve({ notesPath: '/default-notes' })
      if (channel === 'file.validate_notes_directory') return Promise.resolve(false)
      throw new Error(`Unexpected IPC route: ${channel}`)
    })

    await expect(resolveNotesPath('/invalid-notes')).resolves.toEqual({
      path: '/default-notes',
      isFallback: true
    })
    expect(mocks.request).toHaveBeenNthCalledWith(2, 'file.validate_notes_directory', '/invalid-notes')
  })
})
