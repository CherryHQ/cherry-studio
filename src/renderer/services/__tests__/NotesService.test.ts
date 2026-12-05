import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ResolvedNotesPath } from '../NotesService'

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

describe('addNote', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('saves a dot-prefixed title under a visible name without overwriting an existing note', async () => {
    const { addNote } = await import('../NotesService')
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
    expect(saved.size).toBe(4)
    expect(new Set([saved.get('/notes/README.md'), saved.get('/notes/README1.md')])).toEqual(
      new Set(['README.md', 'README.markdown'])
    )
    expect(saved.get('/notes/guide/CHANGELOG.md')).toBe('guide/CHANGELOG.MD')
    expect(saved.get('/notes/guide/FAQ.md')).toBe('guide/FAQ.MarkDown')
  })

  it('rejects unverified GBK notes before writing and decodes them when an explicit encoding is given', async () => {
    const saved = new Map<string, string>()
    const file = {
      mkdir: vi.fn(),
      checkFileName: async (_dir: string, name: string) => ({ safeName: name }),
      write: async (path: string, content: string) => saved.set(path, content)
    }
    vi.stubGlobal('api', { file })

    const makeFile = (name: string, bytes: Uint8Array) => {
      const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      return Object.assign(new File([data], name), {
        arrayBuffer: async () => data,
        webkitRelativePath: ''
      })
    }

    const shortGbk = makeFile('short.md', Uint8Array.from([0x23, 0x20, 0xcf, 0xee, 0xc4, 0xbf, 0x0a]))
    const mixedGbk = makeFile(
      'mixed.md',
      Uint8Array.from([
        0x23, 0x23, 0x20, 0x52, 0x65, 0x6e, 0x64, 0x65, 0x72, 0x65, 0x72, 0x20, 0xcf, 0xfb, 0xb7, 0xd1, 0xd5, 0xdf
      ])
    )
    const { findNotesNeedingEncoding, uploadNotes } = await import('../NotesService')

    const pending = await findNotesNeedingEncoding([shortGbk, mixedGbk])
    expect(pending.map((item) => item.name)).toEqual(['short.md', 'mixed.md'])

    await expect(uploadNotes([shortGbk, mixedGbk], '/notes')).resolves.toMatchObject({
      fileCount: 0,
      failedFiles: 2,
      skippedFiles: 0
    })
    expect(saved.size).toBe(0)

    await expect(uploadNotes([shortGbk, mixedGbk], '/notes', 'gb18030')).resolves.toMatchObject({
      fileCount: 2,
      failedFiles: 0,
      skippedFiles: 0
    })
    expect(saved.get('/notes/short.md')).toBe('# 项目\n')
    expect(saved.get('/notes/mixed.md')).toBe('## Renderer 消费者')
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
