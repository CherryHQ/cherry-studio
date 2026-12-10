import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  addDir as AddDir,
  addDirInDirectory as AddDirInDirectory,
  addNote as AddNote,
  addNoteInDirectory as AddNoteInDirectory,
  ResolvedNotesPath
} from '../NotesService'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  warn: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ warn: mocks.warn })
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

  it('writes to the specified subdirectory and keeps the existing note with the same name', async () => {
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

    await expect(addNoteInDirectory('Untitled Note', 'Second', directory)).resolves.toEqual({
      path: newPath,
      name: 'Untitled Note1'
    })
    expect(mocks.request).not.toHaveBeenCalled()
    expect(checkFileName).toHaveBeenCalledExactlyOnceWith(directory, 'Untitled Note', true)
    expect(write).toHaveBeenCalledExactlyOnceWith(newPath, 'Second')
    expect(saved.get(existingPath)).toBe('Original')
  })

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
  afterEach(() => vi.unstubAllGlobals())

  it('imports picker and folder Markdown files with one .md suffix and keeps both same-name notes', async () => {
    const saved = new Map<string, string>()
    const file = {
      mkdir: vi.fn(),
      checkFileName: async (dir: string, name: string) => ({
        safeName: saved.has(`${dir}/${name}.md`) ? name + '1' : name
      }),
      write: async (path: string, content: string) => saved.set(path, content)
    }
    vi.stubGlobal('api', { file })
    const inputs = ['README.md', 'README.markdown', 'guide/CHANGELOG.MD', 'guide/FAQ.MarkDown', 'skip.txt'].map(
      (path) => {
        const name = path.slice(path.lastIndexOf('/') + 1)
        return Object.assign(new File([path], name), {
          text: async () => path,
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
    expect(saved.size).toBe(4)
    expect(new Set([saved.get('/notes/README.md'), saved.get('/notes/README1.md')])).toEqual(
      new Set(['README.md', 'README.markdown'])
    )
    expect(saved.get('/notes/guide/CHANGELOG.md')).toBe('guide/CHANGELOG.MD')
    expect(saved.get('/notes/guide/FAQ.md')).toBe('guide/FAQ.MarkDown')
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

describe('addNote reuse of identical content', () => {
  let addNote: typeof AddNote
  let addNoteInDirectory: typeof AddNoteInDirectory
  const checkFileName = vi.fn()
  const write = vi.fn()
  const read = vi.fn()

  /** Exact enumeration via the schema-backed route, independent of probe order. */
  const withDirectoryListing = (saved: Map<string, string>) => {
    mocks.request.mockImplementation(async (route: string, dir?: string) => {
      if (route === 'file.list_notes_names')
        return [...saved.keys()]
          .filter((path) => dir && path.startsWith(`${dir}/`))
          .map((path) => path.slice(path.lastIndexOf('/') + 1))
      return undefined
    })
    return saved
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.resetModules()
    ;({ addNote, addNoteInDirectory } = await import('../NotesService'))
    checkFileName.mockReset()
    write.mockReset().mockResolvedValue(undefined)
    read.mockReset()
    mocks.request.mockReset()
    vi.stubGlobal('api', { file: { checkFileName, write }, fs: { read } })
  })

  afterEach(() => vi.unstubAllGlobals())

  /** Mimic the guard: the requested name is taken, so it suggests a suffixed name. */
  const takenBy = (existingPath: string, content: string) => {
    const saved = new Map([[existingPath, content]])
    checkFileName.mockImplementation(async (dir: string, name: string) => ({
      safeName: saved.has(`${dir}/${name}.md`) ? `${name}1` : name,
      requestedName: name,
      exists: saved.has(`${dir}/${name}.md`)
    }))
    read.mockImplementation(async (path: string) => saved.get(path))
    write.mockImplementation(async (path: string, value: string) => void saved.set(path, value))
    return withDirectoryListing(saved)
  }

  it('reuses the existing note when the same content is saved again', async () => {
    const saved = takenBy('/notes/Review.md', 'Same body')

    await expect(addNoteInDirectory('Review', 'Same body', '/notes', { reuseIdenticalContent: true })).resolves.toEqual(
      {
        path: '/notes/Review.md',
        name: 'Review',
        reused: true
      }
    )
    expect(write).not.toHaveBeenCalled()
    expect(saved.size).toBe(1)
  })

  it('forwards the option through addNote', async () => {
    takenBy('/notes/Review.md', 'Same body')
    const names = mocks.request.getMockImplementation()
    mocks.request.mockImplementation(async (channel: string, dir?: string) => {
      if (channel === 'app.get_info') return { notesPath: '/notes' }
      if (channel === 'file.validate_notes_directory') return true
      return names?.(channel, dir)
    })

    await expect(addNote('Review', 'Same body', '/notes', { reuseIdenticalContent: true })).resolves.toEqual({
      path: '/notes/Review.md',
      name: 'Review',
      reused: true
    })
    expect(write).not.toHaveBeenCalled()
  })

  it('writes a new copy when the existing note holds different content', async () => {
    const saved = takenBy('/notes/Review.md', 'Older body')

    await expect(addNoteInDirectory('Review', 'New body', '/notes', { reuseIdenticalContent: true })).resolves.toEqual({
      path: '/notes/Review1.md',
      name: 'Review1'
    })
    expect(saved.get('/notes/Review.md')).toBe('Older body')
    expect(saved.get('/notes/Review1.md')).toBe('New body')
  })

  it('does not read existing notes unless reuse is requested', async () => {
    takenBy('/notes/Review.md', 'Same body')

    await expect(addNoteInDirectory('Review', 'Same body', '/notes')).resolves.toEqual({
      path: '/notes/Review1.md',
      name: 'Review1'
    })
    expect(read).not.toHaveBeenCalled()
  })

  it('never reuses an empty note', async () => {
    takenBy('/notes/Untitled.md', '')

    await expect(addNoteInDirectory('Untitled', '', '/notes', { reuseIdenticalContent: true })).resolves.toEqual({
      path: '/notes/Untitled1.md',
      name: 'Untitled1'
    })
    expect(read).not.toHaveBeenCalled()
  })

  /** Mimic `getName`: scan `stem`, `stem1`, … for the first free name. */
  const savedNotes = (entries: Record<string, string>) => {
    const saved = new Map(Object.entries(entries))
    checkFileName.mockImplementation(async (dir: string, name: string) => {
      let candidate = name
      let suffix = 1
      while (saved.has(`${dir}/${candidate}.md`)) candidate = `${name}${suffix++}`
      return { safeName: candidate, requestedName: name, exists: saved.has(`${dir}/${name}.md`) }
    })
    read.mockImplementation(async (path: string) => saved.get(path))
    write.mockImplementation(async (path: string, value: string) => void saved.set(path, value))
    return withDirectoryListing(saved)
  }

  it('reuses a numbered copy when the base name holds different content', async () => {
    const saved = savedNotes({ '/notes/Review.md': 'Older body', '/notes/Review1.md': 'Current body' })

    await expect(
      addNoteInDirectory('Review', 'Current body', '/notes', { reuseIdenticalContent: true })
    ).resolves.toEqual({ path: '/notes/Review1.md', name: 'Review1', reused: true })
    expect(write).not.toHaveBeenCalled()
    expect(saved.size).toBe(2)
  })

  it('reuses a numbered copy after two sequential saves of the same reply', async () => {
    const saved = savedNotes({ '/notes/Review.md': 'Older body' })

    const first = await addNoteInDirectory('Review', 'Current body', '/notes', { reuseIdenticalContent: true })
    expect(first).toEqual({ path: '/notes/Review1.md', name: 'Review1' })
    const second = await addNoteInDirectory('Review', 'Current body', '/notes', { reuseIdenticalContent: true })
    expect(second).toEqual({ path: '/notes/Review1.md', name: 'Review1', reused: true })
    expect(saved.size).toBe(2)
  })

  it('reuses a numbered note past a gap left by a deleted copy', async () => {
    // Review1.md was deleted, so `getName` offers Review1 again; the matching
    // copy is Review2.md and must still be found.
    const saved = savedNotes({ '/notes/Review.md': 'Older body', '/notes/Review2.md': 'Current body' })

    await expect(
      addNoteInDirectory('Review', 'Current body', '/notes', { reuseIdenticalContent: true })
    ).resolves.toEqual({ path: '/notes/Review2.md', name: 'Review2', reused: true })
    expect(write).not.toHaveBeenCalled()
    expect(saved.size).toBe(2)
  })

  it('does not reuse a renamed stem0 note that getName could never allocate', async () => {
    savedNotes({ '/notes/Review0.md': 'Same body' })

    await expect(addNoteInDirectory('Review', 'Same body', '/notes', { reuseIdenticalContent: true })).resolves.toEqual(
      {
        path: '/notes/Review.md',
        name: 'Review'
      }
    )
    expect(write).toHaveBeenCalledWith('/notes/Review.md', 'Same body')
  })

  it('finds a matching note even when a .gitignored file is absent from search results', async () => {
    // The exact IPC enumeration sees every file; only the legacy ripgrep
    // listing would omit Review.md here.
    const saved = savedNotes({ '/notes/Review.md': 'Same body' })

    await expect(addNoteInDirectory('Review', 'Same body', '/notes', { reuseIdenticalContent: true })).resolves.toEqual(
      {
        path: '/notes/Review.md',
        name: 'Review',
        reused: true
      }
    )
    expect(write).not.toHaveBeenCalled()
    expect(saved.size).toBe(1)
  })

  it('reuses a dot-prefixed note under its visible underscore name', async () => {
    const saved = savedNotes({ '/notes/_.NET.md': 'Same body' })

    await expect(addNoteInDirectory('.NET', 'Same body', '/notes', { reuseIdenticalContent: true })).resolves.toEqual({
      path: '/notes/_.NET.md',
      name: '_.NET',
      reused: true
    })
    expect(write).not.toHaveBeenCalled()
    expect(saved.size).toBe(1)
  })
})
