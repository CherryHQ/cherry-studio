import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { t } from 'i18next'
import { useSyncExternalStore } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@data/PreferenceService'
import { migrateNotesDirectoryWithUi } from '@renderer/components/notes/notesDirectoryMigration'
import { cacheService } from '@renderer/data/CacheService'
import { notesMigrationLock } from '@renderer/services/notesMigrationLock'
import * as NotesService from '@renderer/services/NotesService'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { NotesTreeNode, RenameNote } from '@renderer/types/note'

import type { NotesEditorLoading } from '../NotesEditor'

vi.mock('@data/PreferenceService', async (importOriginal) => {
  // Install the preload boundary before the real singleton starts listening.
  Object.assign(window.api, {
    preference: {
      get: vi.fn(async (key: string) => (key === 'feature.notes.path' ? storedNotesPath : undefined)),
      set: vi.fn(async (_key: string, value: string) => {
        storedNotesPath = value
      }),
      subscribe: vi.fn().mockResolvedValue(undefined),
      onChanged: vi.fn(() => vi.fn())
    }
  })
  return importOriginal()
})

const mocks = vi.hoisted(() => {
  const noteNode = {
    id: '/notes/note.md',
    name: 'note',
    type: 'file' as const,
    treePath: '/note',
    externalPath: '/notes/note.md',
    createdAt: '',
    updatedAt: '',
    isStarred: false
  }

  return {
    renameNote: undefined as RenameNote | undefined,
    moveNote: undefined as ((source: string, target: string, position: 'inside') => Promise<void>) | undefined,
    finishMutation: vi.fn(),
    prepareMutation: vi.fn(),
    renameEntry: vi.fn(),
    sessionStatus: String('ready'),
    sessionIsDirty: false,
    sessionIsSaving: false,
    sessionSaveError: undefined as Error | undefined,
    sessionConflict: false,
    sessionDraft: 'saved content',
    currentContent: 'saved content',
    richEditorContent: 'edited rich content',
    sourceEditorContent: 'edited source content',
    mountedEditor: 'source',
    editorReady: vi.fn(),
    sourceScrollToLine: vi.fn(),
    richScrollToLine: vi.fn(),
    getNode: vi.fn(),
    setDraft: vi.fn(),
    discardSession: vi.fn(),
    flushSession: vi.fn().mockResolvedValue(undefined),
    reloadSession: vi.fn().mockResolvedValue(undefined),
    keepDraftSession: vi.fn().mockResolvedValue(undefined),
    notifyExternalChange: vi.fn(),
    ipcRequest: vi.fn(),
    commandHandlers: new Map<string, { handler: () => void | Promise<void>; enabled: boolean }>(),
    isActiveTab: true,
    showWorkspace: false,
    printShortcutLabel: 'Ctrl+P',
    noteByPath: new Map(),
    patchNode: vi.fn(),
    removePath: vi.fn(),
    rewritePath: vi.fn(),
    setActiveFilePath: vi.fn(),
    setActiveFileRoot: vi.fn(),
    settings: {
      isFullWidth: true,
      fontFamily: 'default',
      fontSize: 16,
      showTableOfContents: false,
      defaultViewMode: 'edit',
      defaultEditMode: 'source',
      showTabStatus: true
    },
    sortTree: vi.fn((nodes) => nodes),
    t: (key: string, options?: { path?: string }) => (options?.path ? `${key} ${options.path}` : key),
    toggleShowWorkspace: vi.fn(),
    treeRoot: {},
    libraries: undefined as Map<string, NotesTreeNode[]> | undefined,
    treeVersion: 0,
    treeIsLoading: false,
    projectedNodes: [noteNode] as NotesTreeNode[],
    updateNotesPath: vi.fn(),
    updateSettings: vi.fn(),
    updateSortType: vi.fn(),
    notesPath: '/notes',
    activeFilePath: ['/notes/note.md'].at(0),
    activeFileRoot: undefined as string | undefined,
    noteNode
  }
})

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: mocks.t })
}))

vi.mock('i18next', () => {
  const i18n = {
    t: mocks.t,
    use: vi.fn(() => i18n),
    init: vi.fn(() => Promise.resolve(i18n))
  }

  return {
    default: i18n,
    t: i18n.t
  }
})

vi.mock('@cherrystudio/ui', async () => {
  const React = await import('react')
  const withoutDomOnlyProps = (props: Record<string, unknown>) => {
    const domProps = { ...props }
    delete domProps.active
    delete domProps.align
    delete domProps.asChild
    delete domProps.inset
    delete domProps.onCloseAutoFocus
    delete domProps.onOpenChange
    delete domProps.onSelect
    delete domProps.open
    delete domProps.side
    delete domProps.sideOffset
    return domProps
  }
  const passthrough =
    (tag: string) =>
    ({ children, ...props }: any) =>
      React.createElement(tag, withoutDomOnlyProps(props), children)

  return {
    Breadcrumb: passthrough('nav'),
    BreadcrumbItem: passthrough('span'),
    BreadcrumbList: passthrough('div'),
    BreadcrumbSeparator: passthrough('span'),
    Button: ({ children, onPress, ...props }: any) =>
      React.createElement('button', { ...withoutDomOnlyProps(props), onClick: onPress ?? props.onClick }, children),
    DropdownMenu: passthrough('div'),
    DropdownMenuContent: passthrough('div'),
    DropdownMenuItem: ({ children, onClick, onSelect, ...props }: any) =>
      React.createElement(
        'button',
        { ...withoutDomOnlyProps(props), type: 'button', role: 'menuitem', onClick: onSelect ?? onClick },
        children
      ),
    DropdownMenuPortal: ({ children }: any) => children,
    DropdownMenuSeparator: (props: any) => React.createElement('hr', withoutDomOnlyProps(props)),
    DropdownMenuShortcut: passthrough('span'),
    DropdownMenuSub: passthrough('div'),
    DropdownMenuSubContent: passthrough('div'),
    DropdownMenuSubTrigger: passthrough('div'),
    DropdownMenuTrigger: ({ children }: any) =>
      React.createElement('div', { 'data-testid': 'dropdown-menu-trigger' }, children),
    Input: ({ ref, ...props }: any & { ref?: React.RefObject<HTMLInputElement | null> }) =>
      React.createElement('input', { ...props, ref }),
    MenuDivider: (props: any) => React.createElement('hr', props),
    MenuItem: ({ icon, label, onClick, suffix, ...props }: any) =>
      React.createElement('button', { ...withoutDomOnlyProps(props), type: 'button', onClick }, icon, label, suffix),
    MenuList: passthrough('div'),
    Popover: passthrough('div'),
    PopoverContent: passthrough('div'),
    PopoverTrigger: ({ children }: any) => React.createElement('div', { 'data-testid': 'popover-trigger' }, children),
    RowFlex: passthrough('div'),
    Skeleton: (props: any) => React.createElement('div', { ...props, 'data-testid': 'skeleton' }),
    Tooltip: ({ children }: any) => children,
    ConfirmDialog: ({
      open,
      title,
      description,
      confirmText,
      confirmLoading,
      cancelText,
      onConfirm,
      onOpenChange
    }: any) =>
      open
        ? React.createElement(
            'div',
            { role: 'dialog' },
            React.createElement('div', null, title),
            React.createElement('div', null, description),
            React.createElement('button', { type: 'button', onClick: () => onOpenChange?.(false) }, cancelText),
            React.createElement(
              'button',
              {
                type: 'button',
                disabled: confirmLoading,
                // Mirrors the real ConfirmDialog: close after onConfirm unless it returns false.
                onClick: () =>
                  Promise.resolve(onConfirm?.()).then((result) => {
                    if (result !== false) onOpenChange?.(false)
                  })
              },
              confirmText
            )
          )
        : null
  }
})

vi.mock('@renderer/components/popups/ContentPopup', () => ({
  default: {
    show: vi.fn()
  }
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: mocks.ipcRequest,
    on: vi.fn(() => vi.fn())
  }
}))

const setCacheValue = (value: unknown) => {
  const next = typeof value === 'function' ? (value as (prev: unknown) => unknown)(mocks.activeFilePath) : value
  mocks.activeFilePath = next as string | undefined
  mocks.setActiveFilePath(next)
}
const setRootCacheValue = (value: unknown) => {
  const next = typeof value === 'function' ? (value as (prev: unknown) => unknown)(mocks.activeFileRoot) : value
  mocks.activeFileRoot = next as string | undefined
  mocks.setActiveFileRoot(next)
}

vi.mock('@renderer/data/hooks/useCache', () => ({
  useCache: (key: string) =>
    key === 'notes.active_file_root' ? [mocks.activeFileRoot, setRootCacheValue] : [mocks.activeFilePath, setCacheValue]
}))

vi.mock('@renderer/hooks/useShowWorkspace', () => ({
  useShowWorkspace: () => ({
    showWorkspace: mocks.showWorkspace,
    toggleShowWorkspace: mocks.toggleShowWorkspace
  })
}))

vi.mock('@renderer/hooks/useNotesSettings', () => ({
  useNotesSettings: () => {
    const cachedPath = useSyncExternalStore(subscribeToNotesPath, () =>
      preferenceService.getCachedValue('feature.notes.path')
    )
    return {
      settings: mocks.settings,
      updateSettings: mocks.updateSettings,
      notesPath: mocks.libraries ? (cachedPath ?? '') : mocks.notesPath,
      updateNotesPath: mocks.updateNotesPath,
      sortType: 'sort_a2z',
      updateSortType: mocks.updateSortType
    }
  }
}))

vi.mock('@renderer/hooks/tab', () => ({
  useIsActiveTab: () => mocks.isActiveTab
}))

vi.mock('@renderer/hooks/command', () => ({
  useCommandHandler: (command: string, handler: () => void | Promise<void>, options?: { enabled?: boolean }) => {
    mocks.commandHandlers.set(command, {
      handler,
      enabled: options?.enabled !== false
    })
  },
  useResolvedCommand: (command: string) => ({
    id: command,
    label: command,
    enabled: true,
    shortcutLabel: command === 'app.print' ? mocks.printShortcutLabel : '',
    execute: vi.fn()
  })
}))

vi.mock('@renderer/hooks/useDirectoryTree', () => ({
  useDirectoryTree: (rootPath?: string) => {
    const missing = rootPath && mocks.libraries && !mocks.libraries.has(rootPath)
    return {
      root: rootPath && !missing ? (mocks.libraries?.get(rootPath) ?? mocks.treeRoot) : null,
      isLoading: mocks.treeIsLoading,
      error: missing ? new Error(`Cannot open ${rootPath}`) : null,
      version: mocks.treeVersion,
      treeId: 'notes-tree',
      getNode: mocks.getNode
    }
  }
}))

vi.mock('@renderer/hooks/useNote', () => ({
  useNote: () => ({
    noteByPath: mocks.noteByPath,
    patchNode: mocks.patchNode,
    removePath: mocks.removePath,
    rewritePath: mocks.rewritePath
  })
}))

vi.mock('@renderer/hooks/useFileEditSession', () => ({
  useFileEditSession: () => ({
    status: mocks.sessionStatus,
    sessionId: mocks.activeFilePath,
    documentEpoch: 1,
    readOnly: false,
    prepareMutation: mocks.prepareMutation,
    savedContent: mocks.sessionStatus === 'ready' ? mocks.currentContent : '',
    draft: mocks.sessionStatus === 'ready' ? mocks.sessionDraft : '',
    isDirty: mocks.sessionIsDirty,
    isSaving: mocks.sessionIsSaving,
    conflict: mocks.sessionConflict,
    saveError: mocks.sessionSaveError,
    metadataRecoveryPending: false,
    unsupportedReason: mocks.sessionStatus === 'unsupported' ? 'size' : undefined,
    setDraft: mocks.setDraft,
    discard: mocks.discardSession,
    reload: mocks.reloadSession,
    keepDraft: mocks.keepDraftSession,
    flush: mocks.flushSession,
    notifyExternalChange: mocks.notifyExternalChange
  })
}))

vi.mock('@renderer/services/NotesService', async (importOriginal) => {
  const original = await importOriginal<typeof NotesService>()
  return {
    ...original,
    projectNotesTree: vi.fn((root) => (mocks.libraries ? root : mocks.projectedNodes)),
    sortTree: mocks.sortTree,
    addDir: vi.fn(),
    addNote: vi.fn(),
    delNode: vi.fn(),
    renameNode: mocks.renameEntry,
    uploadNotes: vi.fn()
  }
})

vi.mock('../NotesEditor', async (importOriginal) => {
  const original = await importOriginal<{ NotesEditorLoading: typeof NotesEditorLoading }>()
  const React = await import('react')

  function MockNotesEditor({
    activeNodeId,
    codeEditorRef,
    currentContent,
    editorRef,
    onCreateNote,
    onMarkdownChange
  }: any) {
    React.useEffect(() => {
      if (!activeNodeId) {
        return
      }
      codeEditorRef.current =
        mocks.mountedEditor === 'rich'
          ? null
          : {
              getContent: () => mocks.sourceEditorContent,
              scrollToLine: mocks.sourceScrollToLine
            }
      editorRef.current =
        mocks.mountedEditor === 'source'
          ? null
          : {
              getContent: () => mocks.richEditorContent,
              getMarkdown: () => mocks.richEditorContent,
              setMarkdown: (content: string) => {
                mocks.richEditorContent = content
              },
              scrollToLine: mocks.richScrollToLine
            }
      if (mocks.mountedEditor !== 'rich') {
        onMarkdownChange(mocks.sourceEditorContent)
      } else {
        onMarkdownChange(mocks.richEditorContent)
      }
      mocks.editorReady()

      return () => {
        codeEditorRef.current = null
        editorRef.current = null
      }
    }, [activeNodeId, codeEditorRef, editorRef, onMarkdownChange])

    if (!activeNodeId) {
      return React.createElement(
        'div',
        { 'data-testid': 'notes-editor' },
        onCreateNote ? React.createElement('button', { type: 'button', onClick: onCreateNote }, 'notes.new_note') : null
      )
    }

    return React.createElement('div', {
      'data-active-node-id': activeNodeId,
      'data-current-content': currentContent,
      'data-testid': 'notes-editor'
    })
  }

  // Keep the real loading surface: the page's ready-gate contract is asserted against it.
  return { ...original, default: MockNotesEditor }
})

vi.mock('../NotesSettings', () => ({
  default: () => null
}))

vi.mock('../NotesSidebar', () => ({
  default: ({
    notesTree,
    onSelectNode,
    onRenameNode,
    onMoveNode,
    onLocateNoteLine
  }: {
    notesTree: NotesTreeNode[]
    onSelectNode: (node: NotesTreeNode) => void
    onRenameNode: RenameNote
    onMoveNode: NonNullable<typeof mocks.moveNote>
    onLocateNoteLine: (noteId: string, match: { lineNumber: number; lineContent: string }) => void
  }) => {
    mocks.renameNote = onRenameNode
    mocks.moveNote = onMoveNode
    if (mocks.libraries) {
      return notesTree.map((node) => (
        <button type="button" key={node.id} onClick={() => onSelectNode(node)}>
          {node.name}
        </button>
      ))
    }
    return (
      <>
        <button type="button" onClick={() => onSelectNode(mocks.noteNode)}>
          select current note
        </button>
        <button
          type="button"
          onClick={() =>
            onSelectNode({
              ...mocks.noteNode,
              id: '/notes/other.md',
              name: 'other',
              treePath: '/other',
              externalPath: '/notes/other.md'
            })
          }>
          select other note
        </button>
        <button
          type="button"
          onClick={() => onLocateNoteLine('/notes/note.md', { lineNumber: 12, lineContent: 'current hit' })}>
          locate current note line
        </button>
        <button
          type="button"
          onClick={() => onLocateNoteLine('/notes/other.md', { lineNumber: 7, lineContent: 'other hit' })}>
          locate other note line
        </button>
      </>
    )
  }
}))

import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'

import NotesPage from '../NotesPage'

async function renderReadyNotesPage() {
  const view = render(<NotesPage />)
  await waitFor(() => expect(screen.getByDisplayValue('note')).toBeInTheDocument())
  await waitFor(() => expect(mocks.editorReady).toHaveBeenCalled())
  return view
}

const PICK_DIRECTORY = 'settings.data.notes_relocation.select_title'
const MIGRATE_DIRECTORY = 'settings.data.notes_relocation.migrate'
const KEEP_DIRECTORY = 'notes.directory_unavailable_keep'
const INVALID_DIRECTORY = 'notes.settings.data.invalid_directory'
const CONFIGURED = '/unavailable'
const DEFAULT_ROOT = '/notes'
const REPLACEMENT = '/replacement'
const subscribeToNotesPath = preferenceService.subscribeChange('feature.notes.path')
let storedNotesPath: string | undefined

function noteIn(root: string, name: string): NotesTreeNode {
  const path = `${root}/${name}.md`
  return { ...mocks.noteNode, id: path, name, externalPath: path, treePath: `/${name}` }
}

async function setConfiguredPath(path: string | undefined) {
  mocks.notesPath = path ?? ''
  if (path === undefined) {
    storedNotesPath = undefined
    preferenceService.clearCache()
  } else {
    await preferenceService.set('feature.notes.path', path)
  }
}

async function setupLibraries(configured: string | undefined) {
  await setConfiguredPath(configured)
  mocks.activeFilePath = undefined
  mocks.showWorkspace = true
  mocks.libraries = new Map([
    [DEFAULT_ROOT, [noteIn(DEFAULT_ROOT, 'default library note')]],
    [REPLACEMENT, [noteIn(REPLACEMENT, 'existing replacement note')]]
  ])
  mocks.ipcRequest.mockImplementation(async (route: string, input: string) => {
    if (route === 'app.get_info') return { notesPath: DEFAULT_ROOT }
    if (route === 'file.validate_notes_directory') return input !== CONFIGURED && mocks.libraries!.has(input)
    throw new Error(`Unexpected request: ${route}`)
  })
}

const sourceStats = { fileCount: 1, markdownFileCount: 1, folderCount: 0, totalBytes: 8 }

describe('NotesPage', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    mocks.finishMutation.mockReset().mockResolvedValue(undefined)
    mocks.prepareMutation.mockReset().mockImplementation(async () => ({ finish: mocks.finishMutation }))
    mocks.renameEntry.mockReset().mockResolvedValue({ path: '/notes/Roadmap.md', name: 'Roadmap' })
    mocks.rewritePath.mockReset().mockResolvedValue(undefined)
    mocks.renameNote = undefined
    mocks.moveNote = undefined
    mocks.sessionStatus = 'ready'
    mocks.sessionIsDirty = false
    mocks.sessionIsSaving = false
    mocks.sessionSaveError = undefined
    mocks.sessionConflict = false
    mocks.sessionDraft = 'saved content'
    mocks.currentContent = 'saved content'
    mocks.richEditorContent = 'edited rich content'
    mocks.sourceEditorContent = 'edited source content'
    mocks.mountedEditor = 'source'
    mocks.settings.defaultEditMode = 'source'
    mocks.settings.defaultViewMode = 'edit'
    mocks.ipcRequest.mockImplementation((route: string) => {
      if (route === 'app.get_info') return Promise.resolve({ notesPath: '/notes' })
      return Promise.resolve(true)
    })
    mocks.commandHandlers.clear()
    mocks.isActiveTab = true
    mocks.showWorkspace = false
    mocks.printShortcutLabel = 'Ctrl+P'
    mocks.treeVersion = 0
    mocks.treeIsLoading = false
    mocks.projectedNodes = [mocks.noteNode]
    mocks.activeFilePath = '/notes/note.md'
    mocks.libraries = undefined
    cacheService.deleteShared('notes.directory_root_transition')
    mocks.updateNotesPath.mockReset().mockImplementation(setConfiguredPath)
    vi.mocked(popup.confirm).mockReset().mockResolvedValue(true)

    Object.assign(window, {
      api: {
        preference: window.api.preference,
        export: {
          toWord: vi.fn().mockResolvedValue(undefined)
        },
        file: {
          checkFileName: vi.fn().mockResolvedValue({ safeName: 'note' }),
          write: vi.fn().mockResolvedValue(undefined),
          selectFolder: vi.fn().mockResolvedValue(null),
          move: vi.fn().mockResolvedValue(undefined),
          save: vi.fn().mockResolvedValue('/exports/note.md')
        }
      }
    })
    await setConfiguredPath(DEFAULT_ROOT)
  })

  it('uses the default library and keeps the original preference when the notice is dismissed', async () => {
    await setupLibraries(CONFIGURED)
    const { rerender } = render(<NotesPage />)

    const alert = await screen.findByRole('alert')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(alert).toHaveTextContent(CONFIGURED)
    expect(alert).toHaveTextContent(`notes.directory_unavailable_fallback ${DEFAULT_ROOT}`)
    expect(within(alert).getAllByRole('button')).toHaveLength(3)
    expect(within(alert).getByRole('button', { name: MIGRATE_DIRECTORY })).toBeEnabled()
    expect(within(alert).getByRole('button', { name: PICK_DIRECTORY })).toBeEnabled()
    const note = await screen.findByRole('button', { name: 'default library note' })
    fireEvent.click(note)
    rerender(<NotesPage />)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', '/notes/default library note.md')

    fireEvent.click(within(alert).getByRole('button', { name: KEEP_DIRECTORY }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fireEvent.click(note)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', '/notes/default library note.md')
    expect(preferenceService.getCachedValue('feature.notes.path')).toBe(CONFIGURED)
    expect(mocks.updateNotesPath).not.toHaveBeenCalled()
    expect(toast.warning).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalledWith('notes.tree_load_failed')
  })

  it('opens an available configured library without a notice', async () => {
    await setupLibraries(REPLACEMENT)
    const { rerender } = render(<NotesPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'existing replacement note' }))
    rerender(<NotesPage />)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute(
      'data-active-node-id',
      '/replacement/existing replacement note.md'
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(mocks.updateNotesPath).not.toHaveBeenCalled()
  })

  it('keeps the open note and selection until a valid replacement is saved', async () => {
    await setupLibraries(CONFIGURED)
    const user = userEvent.setup()
    const pendingSave = Promise.withResolvers<void>()
    mocks.libraries!.set(CONFIGURED, [noteIn(CONFIGURED, 'source note')])
    vi.mocked(window.api.file.selectFolder)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('/missing')
      .mockResolvedValue(REPLACEMENT)
    vi.mocked(window.api.preference.set).mockClear().mockReturnValueOnce(pendingSave.promise)
    const { rerender } = render(<NotesPage />)
    await user.click(await screen.findByRole('button', { name: 'default library note' }))
    rerender(<NotesPage />)
    const originalNote = '/notes/default library note.md'
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', originalNote)

    const pick = await screen.findByRole('button', { name: PICK_DIRECTORY })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await user.click(pick)
      expect(pick).toBeEnabled()
      expect(preferenceService.getCachedValue('feature.notes.path')).toBe(CONFIGURED)
    }
    expect(toast.error).toHaveBeenCalledWith(INVALID_DIRECTORY)
    expect(window.api.preference.set).not.toHaveBeenCalled()

    await user.click(pick)
    await waitFor(() => expect(window.api.preference.set).toHaveBeenCalledWith('feature.notes.path', REPLACEMENT))
    await act(async () => {})
    expect(pick).toBeDisabled()
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', originalNote)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-current-content', 'saved content')
    expect(mocks.activeFilePath).toBe(originalNote)
    expect(screen.queryByRole('button', { name: 'existing replacement note' })).not.toBeInTheDocument()

    await act(async () => pendingSave.reject(new Error('save failed')))
    expect(toast.error).toHaveBeenCalledWith('notes.settings.save_failed')
    expect(pick).toBeEnabled()
    expect(preferenceService.getCachedValue('feature.notes.path')).toBe(CONFIGURED)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', originalNote)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-current-content', 'saved content')
    expect(mocks.activeFilePath).toBe(originalNote)
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith(undefined)

    await user.click(pick)
    fireEvent.click(await screen.findByRole('button', { name: 'existing replacement note' }))
    rerender(<NotesPage />)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute(
      'data-active-node-id',
      '/replacement/existing replacement note.md'
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(mocks.libraries!.get(REPLACEMENT)).toEqual([noteIn(REPLACEMENT, 'existing replacement note')])
    expect(mocks.libraries!.get(CONFIGURED)).toEqual([noteIn(CONFIGURED, 'source note')])
    expect(cacheService.getShared('notes.directory_root_transition')).toBeUndefined()
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('app.notes_relocation.migrate', expect.anything())
    expect(window.api.file.write).not.toHaveBeenCalled()
  })

  it('discards a picker result when main changed the path before the cache was notified', async () => {
    await setupLibraries(CONFIGURED)
    const picker = Promise.withResolvers<string>()
    vi.mocked(window.api.file.selectFolder).mockReturnValue(picker.promise)
    vi.mocked(window.api.preference.set).mockClear()
    render(<NotesPage />)
    const pick = await screen.findByRole('button', { name: PICK_DIRECTORY })
    fireEvent.click(pick)
    expect(pick).toBeDisabled()

    storedNotesPath = DEFAULT_ROOT
    expect(preferenceService.getCachedValue('feature.notes.path')).toBe(CONFIGURED)
    await act(async () => picker.resolve(REPLACEMENT))

    expect(window.api.preference.set).not.toHaveBeenCalled()
    expect(storedNotesPath).toBe(DEFAULT_ROOT)
    expect(preferenceService.getCachedValue('feature.notes.path')).toBe(CONFIGURED)
    expect(pick).toBeEnabled()
  })

  it('accepts the default directory explicitly even though it cannot be selected as a custom directory', async () => {
    await setupLibraries(CONFIGURED)
    vi.mocked(window.api.file.selectFolder).mockResolvedValue(DEFAULT_ROOT)
    const { rerender } = render(<NotesPage />)

    const pick = await screen.findByRole('button', { name: PICK_DIRECTORY })
    await act(async () => fireEvent.click(pick))
    rerender(<NotesPage />)

    expect(await screen.findByRole('button', { name: 'default library note' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(preferenceService.getCachedValue('feature.notes.path')).toBe(DEFAULT_ROOT)
  })

  it.each(['configuration change', 'migration lock'])('drops a picker result after a %s', async (change) => {
    await setupLibraries(CONFIGURED)
    const picker = Promise.withResolvers<string>()
    vi.mocked(window.api.file.selectFolder).mockReturnValue(picker.promise)
    const { rerender } = render(<NotesPage />)
    const pick = await screen.findByRole('button', { name: PICK_DIRECTORY })
    fireEvent.click(pick)
    expect(pick).toBeDisabled()

    if (change === 'configuration change') {
      await setConfiguredPath(DEFAULT_ROOT)
      rerender(<NotesPage />)
    } else {
      notesMigrationLock.begin()
    }
    vi.mocked(window.api.preference.set).mockClear()
    try {
      await act(async () => picker.resolve(REPLACEMENT))
      expect(mocks.updateNotesPath).not.toHaveBeenCalled()
      expect(window.api.preference.set).not.toHaveBeenCalled()
      expect(preferenceService.getCachedValue('feature.notes.path')).toBe(
        change === 'configuration change' ? DEFAULT_ROOT : CONFIGURED
      )
    } finally {
      notesMigrationLock.reset()
    }
  })

  it('initializes a loaded empty preference to the default root', async () => {
    await setupLibraries('')
    const { rerender } = render(<NotesPage />)
    await waitFor(() => expect(preferenceService.getCachedValue('feature.notes.path')).toBe(DEFAULT_ROOT))
    rerender(<NotesPage />)
    expect(await screen.findByRole('button', { name: 'default library note' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('waits for the stored preference before treating an empty value as first launch', async () => {
    await setupLibraries(undefined)
    const { rerender } = render(<NotesPage />)
    await act(async () => {})
    expect(screen.queryByRole('button', { name: 'default library note' })).not.toBeInTheDocument()
    await setConfiguredPath(REPLACEMENT)
    rerender(<NotesPage />)

    expect(await screen.findByRole('button', { name: 'existing replacement note' })).toBeInTheDocument()
    expect(preferenceService.getCachedValue('feature.notes.path')).toBe(REPLACEMENT)
    expect(mocks.updateNotesPath).not.toHaveBeenCalled()
  })

  it('does not write an old empty read over a path chosen while initialization awaits main', async () => {
    await setupLibraries('')
    await preferenceService.ensureFreshSubscription('feature.notes.path')
    const oldRead = Promise.withResolvers<string>()
    vi.mocked(window.api.preference.get).mockClear().mockReturnValueOnce(oldRead.promise)
    const { rerender } = render(<NotesPage />)
    await waitFor(() => expect(window.api.preference.get).toHaveBeenCalledWith('feature.notes.path'))

    await act(async () => {
      await setConfiguredPath(REPLACEMENT)
      rerender(<NotesPage />)
      oldRead.resolve('')
    })
    expect(await screen.findByRole('button', { name: 'existing replacement note' })).toBeInTheDocument()
    expect(mocks.updateNotesPath).not.toHaveBeenCalled()
  })

  it('discards an unavailable result that arrives after a newer configured library', async () => {
    await setupLibraries(CONFIGURED)
    const oldValidation = Promise.withResolvers<boolean>()
    const request = mocks.ipcRequest.getMockImplementation()!
    mocks.ipcRequest.mockImplementation((route: string, input: string) =>
      route === 'file.validate_notes_directory' && input === CONFIGURED ? oldValidation.promise : request(route, input)
    )
    const { rerender } = render(<NotesPage />)
    await waitFor(() => expect(mocks.ipcRequest).toHaveBeenCalledWith('file.validate_notes_directory', CONFIGURED))

    await setConfiguredPath(REPLACEMENT)
    rerender(<NotesPage />)
    await screen.findByRole('button', { name: 'existing replacement note' })
    await act(async () => oldValidation.resolve(false))
    expect(screen.getByRole('button', { name: 'existing replacement note' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'default library note' })).not.toBeInTheDocument()
    expect(mocks.updateNotesPath).not.toHaveBeenCalled()
  })

  it('shows a tree failure for the actual fallback library', async () => {
    await setupLibraries(CONFIGURED)
    mocks.libraries!.delete(DEFAULT_ROOT)
    render(<NotesPage />)

    await screen.findByRole('alert')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('notes.tree_load_failed'))
  })

  it.each(['picker', 'merge', 'confirmation', 'inspect', 'copy', 'success'])(
    'runs the migration from the configured directory through %s',
    async (outcome) => {
      await setupLibraries(CONFIGURED)
      vi.mocked(window.api.file.selectFolder).mockResolvedValue(outcome === 'picker' ? null : REPLACEMENT)

      const request = mocks.ipcRequest.getMockImplementation()!
      mocks.ipcRequest.mockImplementation(async (route: string, input: string) => {
        if (route === 'app.notes_relocation.inspect') {
          return outcome === 'inspect'
            ? { valid: false, reason: 'source_missing' }
            : {
                valid: true,
                sourceRealPath: CONFIGURED,
                source: sourceStats,
                target: sourceStats,
                targetHasFiles: true
              }
        }
        if (route === 'app.notes_relocation.migrate') {
          if (outcome === 'copy') throw new Error('copy failed')
          mocks.libraries!.get(REPLACEMENT)!.push(noteIn(REPLACEMENT, 'migrated original note'))
          return { sessionId: 'recovery' }
        }
        if (route === 'app.notes_relocation.commit') {
          expect(preferenceService.getCachedValue('feature.notes.path')).toBe(REPLACEMENT)
          return
        }
        return request(route, input)
      })
      vi.mocked(popup.confirm).mockImplementation(async ({ title }) =>
        title === 'settings.data.notes_relocation.merge.title' ? outcome !== 'merge' : outcome !== 'confirmation'
      )

      const { rerender } = render(<NotesPage />)
      const migrate = await screen.findByRole('button', { name: MIGRATE_DIRECTORY })
      await act(async () => fireEvent.click(migrate))
      if (outcome === 'confirmation' || outcome === 'copy' || outcome === 'success') {
        const finalConfirm = vi.mocked(popup.confirm).mock.lastCall?.[0]
        const confirmation = render(<>{finalConfirm?.content}</>)
        const from = confirmation.getByText('settings.data.notes_relocation.confirm.from').parentElement!
        expect(within(from).getByText(CONFIGURED)).toBeInTheDocument()
        confirmation.unmount()
      }
      if (outcome === 'success') {
        expect(preferenceService.getCachedValue('feature.notes.path')).toBe(REPLACEMENT)
        expect(mocks.ipcRequest).toHaveBeenCalledWith('app.notes_relocation.commit', { sessionId: 'recovery' })
        rerender(<NotesPage />)
        fireEvent.click(await screen.findByRole('button', { name: 'migrated original note' }))
        rerender(<NotesPage />)
        expect(screen.getByTestId('notes-editor')).toHaveAttribute(
          'data-active-node-id',
          '/replacement/migrated original note.md'
        )
      } else {
        expect(preferenceService.getCachedValue('feature.notes.path')).toBe(CONFIGURED)
        expect(mocks.updateNotesPath).not.toHaveBeenCalled()
        expect(migrate).toBeEnabled()
        expect(mocks.libraries!.get(REPLACEMENT)).toEqual([noteIn(REPLACEMENT, 'existing replacement note')])
      }
      if (outcome === 'copy' || outcome === 'success') {
        expect(mocks.ipcRequest).toHaveBeenCalledWith('app.notes_relocation.migrate', {
          sourcePath: CONFIGURED,
          targetPath: REPLACEMENT,
          merge: true,
          expectedSourceRealPath: CONFIGURED
        })
      } else {
        expect(mocks.ipcRequest).not.toHaveBeenCalledWith('app.notes_relocation.migrate', expect.anything())
      }
    }
  )

  it('supports the Settings caller migrating from the resolved default directory', async () => {
    await setupLibraries(CONFIGURED)
    const request = mocks.ipcRequest.getMockImplementation()!
    mocks.ipcRequest.mockImplementation(async (route: string, input: string) => {
      if (route === 'app.notes_relocation.inspect') {
        return { valid: true, sourceRealPath: DEFAULT_ROOT, source: sourceStats, targetHasFiles: false }
      }
      if (route === 'app.notes_relocation.migrate') return { sessionId: 'settings' }
      if (route === 'app.notes_relocation.commit') return
      return request(route, input)
    })

    await migrateNotesDirectoryWithUi({
      t,
      sourcePath: DEFAULT_ROOT,
      configuredNotesPath: CONFIGURED,
      targetPath: REPLACEMENT,
      onSuccess: mocks.updateNotesPath
    })

    expect(mocks.ipcRequest).toHaveBeenCalledWith('app.notes_relocation.migrate', {
      sourcePath: DEFAULT_ROOT,
      targetPath: REPLACEMENT,
      expectedSourceRealPath: DEFAULT_ROOT,
      merge: false
    })
    expect(preferenceService.getCachedValue('feature.notes.path')).toBe(REPLACEMENT)
  })

  it.each([
    ['notes.exportToPDF', 'print.export_pdf'],
    ['notes.print', 'print.print']
  ])('uses current source editor content for %s', async (label, route) => {
    await renderReadyNotesPage()

    fireEvent.click(screen.getByTestId('dropdown-menu-trigger'))
    fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(`^${label}`) }))

    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith(route, {
        title: 'note',
        markdown: mocks.sourceEditorContent,
        sourcePath: '/notes/note.md'
      })
    })
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith(
      route,
      expect.objectContaining({
        markdown: mocks.currentContent
      })
    )
  })

  it('offers Save a copy for a retired-root save error and discards only after the export completes', async () => {
    mocks.sessionSaveError = new IpcError(fileErrorCodes.EDIT_RETIRED_ROOT, 'retired root')
    await renderReadyNotesPage()

    expect(screen.getByText('notes.save_failure.retired_root')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'common.retry' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'notes.save_copy' }))
    await waitFor(() => expect(window.api.file.save).toHaveBeenCalledWith('note.md', mocks.sessionDraft))
    await waitFor(() => expect(mocks.discardSession).toHaveBeenCalled())
  })

  it('offers both retry and Save a copy for an unresolved-root save error', async () => {
    mocks.sessionSaveError = new IpcError(fileErrorCodes.EDIT_ROOT_UNRESOLVED, 'unresolved')
    await renderReadyNotesPage()

    expect(screen.getByText('notes.save_failure.root_unresolved')).toBeInTheDocument()
    expect(screen.queryByText('notes.save_failure.retired_root')).not.toBeInTheDocument()

    // Retry stays meaningful: a later canonical read may resolve the root.
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    await waitFor(() => expect(mocks.flushSession).toHaveBeenCalled())

    fireEvent.click(screen.getByRole('button', { name: 'notes.save_copy' }))
    await waitFor(() => expect(window.api.file.save).toHaveBeenCalledWith('note.md', mocks.sessionDraft))
  })

  it('reports only the export when a copy succeeded but the session discard failed', async () => {
    mocks.sessionSaveError = new IpcError(fileErrorCodes.EDIT_RETIRED_ROOT, 'retired root')
    mocks.discardSession.mockRejectedValueOnce(new Error('lease stuck'))
    await renderReadyNotesPage()

    fireEvent.click(screen.getByRole('button', { name: 'notes.save_copy' }))
    await waitFor(() => expect(mocks.discardSession).toHaveBeenCalled())
    expect(window.api.file.save).toHaveBeenCalledWith('note.md', mocks.sessionDraft)
  })

  it('keeps the draft when the retired-root copy export is cancelled', async () => {
    mocks.sessionSaveError = new IpcError(fileErrorCodes.EDIT_RETIRED_ROOT, 'retired root')
    ;(window.api.file.save as ReturnType<typeof vi.fn>).mockResolvedValue(null)
    await renderReadyNotesPage()

    fireEvent.click(screen.getByRole('button', { name: 'notes.save_copy' }))
    await waitFor(() => expect(window.api.file.save).toHaveBeenCalled())
    expect(mocks.discardSession).not.toHaveBeenCalled()
  })

  it('opens a requested saved note once its directory-tree entry arrives', async () => {
    const onNoteOpened = vi.fn()
    const { rerender } = render(<NotesPage notePath="/notes/Topic (1).md" onNoteOpened={onNoteOpened} />)
    await waitFor(() => expect(mocks.editorReady).toHaveBeenCalled())
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()

    mocks.projectedNodes = [
      mocks.noteNode,
      { ...mocks.noteNode, id: '/notes/Topic (1).md', externalPath: '/notes/Topic (1).md', name: 'Topic (1)' }
    ]
    mocks.treeVersion += 1
    rerender(<NotesPage notePath="/notes/Topic (1).md" onNoteOpened={onNoteOpened} />)
    await waitFor(() => expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/notes/Topic (1).md'))
    expect(onNoteOpened).toHaveBeenCalled()
    expect(mocks.discardSession).not.toHaveBeenCalled()
  })

  it('does not open an arbitrary path outside the notes tree', async () => {
    render(<NotesPage notePath="/outside/private.md" />)
    await waitFor(() => expect(mocks.editorReady).toHaveBeenCalled())
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()
  })

  it('cancels an unavailable note request when the user selects a different note', async () => {
    const user = userEvent.setup()
    mocks.showWorkspace = true
    const onNoteOpened = vi.fn()
    render(<NotesPage notePath="/notes/missing.md" onNoteOpened={onNoteOpened} />)
    await waitFor(() => expect(mocks.editorReady).toHaveBeenCalled())
    await user.click(screen.getByRole('button', { name: 'select current note' }))
    expect(onNoteOpened).toHaveBeenCalled()
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()
  })

  it('applies a new note request to an already mounted page after composition ends', async () => {
    const { rerender } = await renderReadyNotesPage()
    const editor = screen.getByTestId('notes-editor')
    fireEvent.compositionStart(editor)
    mocks.projectedNodes = [
      mocks.noteNode,
      { ...mocks.noteNode, id: '/notes/other.md', externalPath: '/notes/other.md', name: 'other' }
    ]
    mocks.treeVersion += 1
    rerender(<NotesPage notePath="/notes/other.md" />)
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()
    fireEvent.compositionEnd(editor)
    await waitFor(() => expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/notes/other.md'))
    expect(mocks.discardSession).not.toHaveBeenCalled()
  })

  it.each([
    ['notes.exportToPDF', 'print.export_pdf'],
    ['notes.print', 'print.print']
  ])(
    'uses current rich editor markdown for %s when source is the default but rich editor is mounted',
    async (label, route) => {
      mocks.settings.defaultEditMode = 'source'
      mocks.mountedEditor = 'rich'
      const editedRichContent = 'edited rich content after switching view'

      await renderReadyNotesPage()

      mocks.richEditorContent = editedRichContent
      fireEvent.click(screen.getByTestId('dropdown-menu-trigger'))
      fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(`^${label}`) }))

      await waitFor(() => {
        expect(mocks.ipcRequest).toHaveBeenCalledWith(route, {
          title: 'note',
          markdown: editedRichContent,
          sourcePath: '/notes/note.md'
        })
      })
      expect(mocks.ipcRequest).not.toHaveBeenCalledWith(
        route,
        expect.objectContaining({
          markdown: mocks.currentContent
        })
      )
    }
  )

  it('does not export stale saved content when the rich editor has been cleared', async () => {
    mocks.settings.defaultEditMode = 'preview'
    mocks.mountedEditor = 'rich'
    mocks.richEditorContent = mocks.currentContent

    await renderReadyNotesPage()

    mocks.richEditorContent = ''
    fireEvent.click(screen.getByTestId('dropdown-menu-trigger'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'notes.exportToPDF' }))

    await waitFor(() => {
      expect(toast.warning).toHaveBeenCalledWith('notes.no_content_to_export')
    })
    expect(mocks.ipcRequest).not.toHaveBeenCalled()
  })

  it('does not retain stale rich editor content when the ready draft becomes empty', async () => {
    mocks.settings.defaultEditMode = 'preview'
    mocks.mountedEditor = 'rich'
    mocks.sessionDraft = 'previous note content'
    mocks.richEditorContent = mocks.sessionDraft
    const { rerender } = await renderReadyNotesPage()

    mocks.sessionDraft = ''
    mocks.richEditorContent = ''
    rerender(<NotesPage />)
    await waitFor(() => expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-current-content', ''))

    fireEvent.click(screen.getByTestId('dropdown-menu-trigger'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'notes.exportToPDF' }))

    await waitFor(() => {
      expect(toast.warning).toHaveBeenCalledWith('notes.no_content_to_export')
    })
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('print.export_pdf', expect.anything())
  })

  it('routes the app.print command through the current source editor content', async () => {
    await renderReadyNotesPage()

    let command: { handler: () => void | Promise<void>; enabled: boolean } | undefined
    await waitFor(() => {
      command = mocks.commandHandlers.get('app.print')
      expect(command?.enabled).toBe(true)
    })

    await command?.handler()

    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith('print.print', {
        title: 'note',
        markdown: mocks.sourceEditorContent,
        sourcePath: '/notes/note.md'
      })
    })
  })

  it('keeps the app.print command disabled for inactive tabs', async () => {
    mocks.isActiveTab = false

    render(<NotesPage />)

    await waitFor(() => expect(screen.getByDisplayValue('note')).toBeInTheDocument())
    await waitFor(() => {
      expect(mocks.commandHandlers.get('app.print')?.enabled).toBe(false)
    })
  })

  it('blocks editing and surfaces a load failure for unsupported note files', async () => {
    // Oversize / non-UTF-8 / mixed-line-ending notes must not render as an
    // editable blank document (regression guard for the unsupported status).
    mocks.sessionStatus = 'unsupported'

    render(<NotesPage />)

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('notes.load_failed'))
  })

  it('does not mount the note editor until the file session is ready', async () => {
    mocks.sessionStatus = 'loading'
    const { rerender } = render(<NotesPage />)

    expect(await screen.findByRole('status')).toHaveTextContent('common.loading')

    expect(screen.queryByTestId('notes-editor')).not.toBeInTheDocument()
    expect(mocks.editorReady).not.toHaveBeenCalled()
    expect(mocks.setDraft).not.toHaveBeenCalled()

    mocks.sessionStatus = 'ready'
    rerender(<NotesPage />)

    await waitFor(() => expect(screen.getByTestId('notes-editor')).toBeInTheDocument())
  })

  it.each(['saving', 'failed'])('switches a dirty note while its save is %s without discarding', async (state) => {
    mocks.sessionIsDirty = true
    mocks.sessionIsSaving = state === 'saving'
    mocks.sessionSaveError = state === 'failed' ? new Error('disk full') : undefined
    mocks.sessionDraft = 'unsaved draft'
    mocks.showWorkspace = true
    mocks.flushSession.mockImplementation(() => new Promise(() => {}))
    const user = userEvent.setup()
    await renderReadyNotesPage()
    await user.click(screen.getByRole('button', { name: 'select other note' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/notes/other.md')
    expect(mocks.discardSession).not.toHaveBeenCalled()
  })

  it('scrolls the mounted rich editor to a search match in the current note', async () => {
    mocks.showWorkspace = true
    mocks.mountedEditor = 'rich'
    mocks.settings.defaultEditMode = 'preview'
    const user = userEvent.setup()
    await renderReadyNotesPage()

    await user.click(screen.getByRole('button', { name: 'locate current note line' }))

    expect(mocks.richScrollToLine).toHaveBeenCalledWith(12, { highlight: true, lineContent: 'current hit' })
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()
  })

  it('opens another note and scrolls to the search match once its content loads', async () => {
    const otherNode = {
      ...mocks.noteNode,
      id: '/notes/other.md',
      name: 'other',
      treePath: '/other',
      externalPath: '/notes/other.md'
    }
    mocks.projectedNodes = [mocks.noteNode, otherNode]
    mocks.showWorkspace = true
    const user = userEvent.setup()
    const { rerender } = await renderReadyNotesPage()

    await user.click(screen.getByRole('button', { name: 'locate other note line' }))

    expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/notes/other.md')
    expect(mocks.sourceScrollToLine).not.toHaveBeenCalled()

    mocks.activeFilePath = '/notes/other.md'
    rerender(<NotesPage />)

    await waitFor(() => expect(mocks.sourceScrollToLine).toHaveBeenCalledWith(7, { highlight: true }))
  })

  it('keeps the composing editor mounted until composition ends', async () => {
    mocks.showWorkspace = true
    const user = userEvent.setup()
    await renderReadyNotesPage()
    const editor = screen.getByTestId('notes-editor')
    fireEvent.compositionStart(editor)
    await user.click(screen.getByRole('button', { name: 'select other note' }))
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith('/notes/other.md')
    fireEvent.compositionEnd(editor)
    await user.click(screen.getByRole('button', { name: 'select other note' }))
    expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/notes/other.md')
  })

  it('does not prompt or discard when reselecting the current dirty note', async () => {
    mocks.sessionIsDirty = true
    mocks.sessionDraft = 'unsaved draft'
    mocks.showWorkspace = true

    await renderReadyNotesPage()
    fireEvent.click(screen.getByRole('button', { name: 'select current note' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(mocks.discardSession).not.toHaveBeenCalled()
    expect(mocks.flushSession).not.toHaveBeenCalled()
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith('/notes/note.md')
  })

  it('keeps the draft when the conflict dialog is dismissed without reloading', async () => {
    mocks.sessionConflict = true

    await renderReadyNotesPage()
    expect(screen.getByRole('dialog')).toHaveTextContent('notes.conflict.title')

    fireEvent.click(screen.getByRole('button', { name: 'notes.conflict.keep_draft' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(mocks.keepDraftSession).toHaveBeenCalledOnce()
    expect(mocks.reloadSession).not.toHaveBeenCalled()
  })

  it('reopens the conflict dialog when keeping the draft fails', async () => {
    mocks.sessionConflict = true
    const failure = new Error('baseline read failed')
    mocks.keepDraftSession.mockImplementationOnce(() => {
      // The manager publishes the failure on the session snapshot.
      mocks.sessionSaveError = failure
      return Promise.reject(failure)
    })

    await renderReadyNotesPage()
    fireEvent.click(screen.getByRole('button', { name: 'notes.conflict.keep_draft' }))
    expect(mocks.keepDraftSession).toHaveBeenCalledOnce()

    // The failure rerender still reports the conflict, which re-opens the dialog.
    await act(async () => {})
    expect(screen.getByRole('dialog')).toHaveTextContent('notes.conflict.title')
  })

  it('reloads the disk version without keeping the draft when reload is chosen', async () => {
    mocks.sessionConflict = true

    await renderReadyNotesPage()
    fireEvent.click(screen.getByRole('button', { name: 'notes.conflict.reload' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(mocks.reloadSession).toHaveBeenCalledOnce()
    // Flush the microtask that would run a stray keepDraft if the guard regressed.
    await act(async () => {})
    expect(mocks.keepDraftSession).not.toHaveBeenCalled()
  })

  it('keeps a dirty draft accessible when the active file is removed', async () => {
    mocks.sessionIsDirty = true
    mocks.sessionDraft = 'recoverable draft'
    const { rerender } = await renderReadyNotesPage()

    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-current-content', 'recoverable draft')

    mocks.projectedNodes = []
    mocks.treeVersion += 1
    rerender(<NotesPage />)

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('notes.file_removed_draft'))
    expect(screen.getByRole('alert')).toHaveTextContent('notes.file_removed_draft')
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', '/notes/note.md')
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-current-content', 'recoverable draft')

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-current-content', 'recoverable draft')
    expect(mocks.discardSession).not.toHaveBeenCalled()
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith(undefined)
  })

  it('creates an untitled note from the empty editor using the canonical create flow', async () => {
    mocks.activeFilePath = undefined
    mocks.projectedNodes = []
    vi.mocked(NotesService.addNote).mockResolvedValue({ path: '/notes/Untitled Note.md', name: 'Untitled Note' })

    render(<NotesPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'notes.new_note' }))

    await waitFor(() => {
      expect(NotesService.addNote).toHaveBeenCalledWith('notes.untitled_note', '', '/notes')
    })
    await waitFor(() => {
      expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/notes/Untitled Note.md')
    })
  })

  it('follows the active note into the new directory after a notes-root change', async () => {
    const oldNode = { ...mocks.noteNode, externalPath: '/old/notes/note.md', treePath: '/note' }
    mocks.activeFilePath = '/old/notes/note.md'
    mocks.notesPath = '/old/notes'
    mocks.projectedNodes = [oldNode]
    const { rerender } = await renderReadyNotesPage()
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()

    const newNode = { ...mocks.noteNode, externalPath: '/new/notes/note.md', treePath: '/note' }
    cacheService.setShared('notes.directory_root_transition', {
      roots: ['/old/notes', '/new/notes']
    })
    mocks.notesPath = '/new/notes'
    mocks.projectedNodes = [newNode]
    rerender(<NotesPage />)

    await waitFor(() => expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/new/notes/note.md'))
    // the selection follows the migration instead of being cleared
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith(undefined)
  })

  it('follows the active note across a second migration from the intermediate root', async () => {
    // This window already applied A→B, so its selection sits in B while the
    // shared chain has moved on to C.
    cacheService.setShared('notes.directory_root_transition', {
      roots: ['/a/notes', '/b/notes', '/c/notes']
    })
    mocks.activeFilePath = '/b/notes/note.md'
    mocks.notesPath = '/b/notes'
    mocks.projectedNodes = [{ ...mocks.noteNode, externalPath: '/b/notes/note.md', treePath: '/note' }]
    const { rerender } = await renderReadyNotesPage()

    mocks.notesPath = '/c/notes'
    mocks.projectedNodes = [{ ...mocks.noteNode, externalPath: '/c/notes/note.md', treePath: '/note' }]
    rerender(<NotesPage />)

    await waitFor(() => expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/c/notes/note.md'))
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith(undefined)
  })

  it('maps the selection from its owning root when historical roots overlap (A > B > A/nested > C)', async () => {
    // Regression: every hop was valid pairwise, so the chain retains
    // overlapping roots. The selection sits directly in A/nested (the root
    // this window last saw), so it must follow to C/note.md - a first-prefix
    // match on A would misroute it to C/nested/note.md and clear it.
    cacheService.setShared('notes.directory_root_transition', {
      roots: ['/a', '/b', '/a/nested', '/c']
    })
    mocks.activeFilePath = '/a/nested/note.md'
    mocks.notesPath = '/a/nested'
    mocks.projectedNodes = [{ ...mocks.noteNode, externalPath: '/a/nested/note.md', treePath: '/note' }]
    const { rerender } = await renderReadyNotesPage()

    mocks.notesPath = '/c'
    mocks.projectedNodes = [{ ...mocks.noteNode, externalPath: '/c/note.md', treePath: '/note' }]
    rerender(<NotesPage />)

    await waitFor(() => expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/c/note.md'))
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith('/c/nested/note.md')
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith(undefined)
  })

  it('still follows a selection rooted at an older chain root whose path nests a later root', async () => {
    // The window last saw root A, so a selection at A/nested/deep.md belongs
    // to generation A and maps relative-path-preserving to C/nested/deep.md.
    cacheService.setShared('notes.directory_root_transition', {
      roots: ['/a', '/b', '/a/nested', '/c']
    })
    mocks.activeFilePath = '/a/nested/deep.md'
    mocks.notesPath = '/a'
    mocks.projectedNodes = [{ ...mocks.noteNode, externalPath: '/a/nested/deep.md', treePath: '/nested/deep' }]
    const { rerender } = await renderReadyNotesPage()

    mocks.notesPath = '/c'
    mocks.projectedNodes = [{ ...mocks.noteNode, externalPath: '/c/nested/deep.md', treePath: '/nested/deep' }]
    rerender(<NotesPage />)

    await waitFor(() => expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/c/nested/deep.md'))
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith(undefined)
  })

  it('maps a remembered selection from its recorded root on a live-root mount when both candidate notes exist', async () => {
    // Settings migration ran while this page was unmounted: the window mounts
    // already at the live root, with only the remembered selection + its
    // recorded owning root to go on. Both candidate notes exist, so a
    // prefix guess would silently open the wrong one.
    cacheService.setShared('notes.directory_root_transition', {
      roots: ['/a', '/b', '/a/nested', '/c']
    })
    mocks.activeFilePath = '/a/nested/note.md'
    mocks.activeFileRoot = '/a/nested'
    mocks.notesPath = '/c'
    mocks.projectedNodes = [
      { ...mocks.noteNode, id: '/c/note.md', externalPath: '/c/note.md', treePath: '/note' },
      { ...mocks.noteNode, id: '/c/nested/note.md', externalPath: '/c/nested/note.md', treePath: '/nested/note' }
    ]
    await renderReadyNotesPage()

    await waitFor(() => expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/c/note.md'))
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith('/c/nested/note.md')
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith(undefined)
  })

  it('clears rather than guess when historical roots overlap and no owning root is recorded', async () => {
    // Legacy remembered selection without a recorded root, mounting at the
    // live root: two chain roots contain the path and both candidate notes
    // exist, so no mapping is safe - the selection must clear, not follow a
    // guess.
    cacheService.setShared('notes.directory_root_transition', {
      roots: ['/a', '/b', '/a/nested', '/c']
    })
    mocks.activeFilePath = '/a/nested/note.md'
    mocks.activeFileRoot = undefined
    mocks.notesPath = '/c'
    mocks.projectedNodes = [
      { ...mocks.noteNode, id: '/c/note.md', externalPath: '/c/note.md', treePath: '/note' },
      { ...mocks.noteNode, id: '/c/nested/note.md', externalPath: '/c/nested/note.md', treePath: '/nested/note' }
    ]
    // No node resolves the remembered selection, so the editor never loads -
    // render directly instead of waiting for readiness.
    render(<NotesPage />)

    await waitFor(() => expect(mocks.setActiveFilePath).toHaveBeenCalledWith(undefined))
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith('/c/note.md')
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith('/c/nested/note.md')
  })

  it('ignores a cached transition when the active file is outside every migrated root', async () => {
    // A reset to the default root (or a fallback) is not a migration, so the
    // selection must clear instead of being rewritten onto the live library.
    cacheService.setShared('notes.directory_root_transition', {
      roots: ['/a/notes', '/b/notes']
    })
    mocks.activeFilePath = '/elsewhere/unrelated.md'
    mocks.notesPath = '/elsewhere'
    mocks.projectedNodes = [{ ...mocks.noteNode, externalPath: '/elsewhere/unrelated.md', treePath: '/unrelated' }]
    const { rerender } = await renderReadyNotesPage()

    mocks.notesPath = '/b/notes'
    mocks.projectedNodes = []
    rerender(<NotesPage />)

    await waitFor(() => expect(mocks.setActiveFilePath).toHaveBeenCalledWith(undefined))
  })

  it('clears the active note when the notes root changes without the same relative note', async () => {
    mocks.activeFilePath = '/old/notes/note.md'
    mocks.notesPath = '/old/notes'
    mocks.projectedNodes = [{ ...mocks.noteNode, externalPath: '/old/notes/note.md', treePath: '/note' }]
    const { rerender } = await renderReadyNotesPage()

    mocks.notesPath = '/new/notes'
    mocks.projectedNodes = []
    rerender(<NotesPage />)

    await waitFor(() => expect(mocks.setActiveFilePath).toHaveBeenCalledWith(undefined))
  })

  // Exercise the page callback itself so failures cannot be hidden by the entry-point hooks.
  async function rename(newName = 'Roadmap', nodeId = mocks.noteNode.id) {
    mocks.showWorkspace = true
    await renderReadyNotesPage()
    let outcome: Awaited<ReturnType<RenameNote>> | undefined
    await act(async () => {
      outcome = await mocks.renameNote!(nodeId, newName)
    })
    return outcome
  }

  it('explains why the requested title would disappear from Notes', async () => {
    mocks.renameEntry.mockRejectedValue(new NotesService.HiddenNoteNameError())
    expect(await rename('.NET')).toEqual({ ok: false, reason: 'failed' })
    expect(toast.error).toHaveBeenCalledWith('notes.rename_hidden_name')
    expect(mocks.rewritePath).not.toHaveBeenCalled()
  })

  it('returns the actual renamed stem only after cleanup and active-path updates settle', async () => {
    mocks.showWorkspace = true
    let finish!: () => void
    const cleanup = new Promise<void>((resolve) => {
      finish = resolve
    })
    mocks.finishMutation.mockReturnValue(cleanup)
    // The service may sanitize a manual name; the public result must use its actual stem.
    mocks.renameEntry.mockResolvedValue({ path: '/notes/Roadmap.md', name: 'Roadmap' })
    await renderReadyNotesPage()
    let settled = false
    let operation!: ReturnType<RenameNote>
    await act(async () => {
      operation = mocks.renameNote!(mocks.noteNode.id, 'Roadmap?')
      void operation.then(() => {
        settled = true
      })
    })
    expect(settled).toBe(false)
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith('/notes/Roadmap.md')
    await act(async () => {
      finish()
      expect(await operation).toEqual({ ok: true, name: 'Roadmap' })
    })
    expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/notes/Roadmap.md')
    expect(mocks.rewritePath).toHaveBeenCalledWith('/notes/note.md', '/notes/Roadmap.md', false)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', { ok: false, reason: 'failed' }, 'notes.rename_failed'],
    ['unchanged', { ok: true, name: 'note' }, null]
  ] as const)('resolves a %s node without preparing a mutation', async (path, expected, error) => {
    expect(await rename('note', path === 'missing' ? '/notes/missing.md' : mocks.noteNode.id)).toEqual(expected)
    expect(mocks.prepareMutation).not.toHaveBeenCalled()
    expect(mocks.renameEntry).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(error ? 1 : 0)
    if (error) expect(toast.error).toHaveBeenCalledWith(error)
  })

  it.each(['missing', 'unchanged', 'metadata', 'cleanup'])(
    'releases rename suppression after %s so a watcher removal clears selection',
    async (path) => {
      mocks.showWorkspace = true
      const { rerender } = await renderReadyNotesPage()
      if (path === 'metadata') mocks.rewritePath.mockRejectedValue(new Error('metadata failed'))
      if (path === 'cleanup') mocks.finishMutation.mockRejectedValue(new Error('cleanup failed'))
      await act(async () => {
        await mocks.renameNote!(
          path === 'missing' ? '/notes/missing.md' : mocks.noteNode.id,
          path === 'unchanged' ? 'note' : 'Roadmap'
        )
      })
      mocks.projectedNodes = []
      mocks.treeVersion += 1
      rerender(<NotesPage />)
      await waitFor(() => expect(mocks.setActiveFilePath).toHaveBeenCalledWith(undefined))
    }
  )

  it('keeps the moved note selected until the tree projects its new path', async () => {
    const folder = {
      ...mocks.noteNode,
      id: '/notes/folder',
      name: 'folder',
      type: 'folder' as const,
      treePath: '/folder',
      externalPath: '/notes/folder',
      children: []
    }
    mocks.projectedNodes = [mocks.noteNode, folder]
    mocks.showWorkspace = true
    mocks.patchNode.mockResolvedValue(undefined)
    const { rerender } = await renderReadyNotesPage()
    const destination = '/notes/folder/note.md'

    await act(async () => mocks.moveNote!(mocks.noteNode.id, folder.id, 'inside'))
    expect(mocks.setActiveFilePath).toHaveBeenCalledWith(destination)
    mocks.activeFilePath = destination
    mocks.projectedNodes = [folder]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith(undefined)

    const movedNote = { ...mocks.noteNode, id: destination, externalPath: destination, treePath: '/folder/note' }
    mocks.projectedNodes = [{ ...folder, children: [movedNote] }]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    await waitFor(() => expect(screen.getByDisplayValue('note')).toBeInTheDocument())

    mocks.projectedNodes = [folder]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    await waitFor(() => expect(mocks.setActiveFilePath).toHaveBeenCalledWith(undefined))
  })

  it('lets a verified root transition supersede a pending moved-path guard', async () => {
    const folder = {
      ...mocks.noteNode,
      id: '/notes/folder',
      name: 'folder',
      type: 'folder' as const,
      treePath: '/folder',
      externalPath: '/notes/folder',
      children: []
    }
    mocks.projectedNodes = [mocks.noteNode, folder]
    mocks.showWorkspace = true
    mocks.patchNode.mockResolvedValue(undefined)
    const { rerender } = await renderReadyNotesPage()
    const destination = '/notes/folder/note.md'

    await act(async () => mocks.moveNote!(mocks.noteNode.id, folder.id, 'inside'))
    expect(mocks.setActiveFilePath).toHaveBeenCalledWith(destination)
    mocks.activeFilePath = destination
    mocks.setActiveFilePath.mockClear()

    // The root switches before the old tree ever projects the moved note.
    const migrated = {
      ...mocks.noteNode,
      id: '/new/notes/folder/note.md',
      externalPath: '/new/notes/folder/note.md',
      treePath: '/folder/note'
    }
    cacheService.setShared('notes.directory_root_transition', { roots: ['/notes', '/new/notes'] })
    mocks.notesPath = '/new/notes'
    mocks.projectedNodes = [
      {
        ...folder,
        id: '/new/notes/folder',
        externalPath: '/new/notes/folder',
        children: [migrated]
      }
    ]
    mocks.treeVersion += 1
    rerender(<NotesPage />)

    await waitFor(() => expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/new/notes/folder/note.md'))
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith(undefined)
  })

  it.each([
    'collision',
    'preparation',
    'rename',
    'metadata',
    'metadata and rollback',
    'cleanup',
    'collision and cleanup',
    'metadata and cleanup'
  ])('resolves %s failure with exactly one owned error', async (failure) => {
    if (failure.includes('collision'))
      mocks.renameEntry.mockRejectedValue(new Error('Target name already exists: Roadmap'))
    if (failure === 'preparation') mocks.prepareMutation.mockRejectedValue(new Error('draft flush failed'))
    if (failure === 'rename') mocks.renameEntry.mockRejectedValue(new Error('permission denied'))
    if (failure.includes('metadata')) mocks.rewritePath.mockRejectedValue(new Error('metadata unavailable'))
    if (failure.includes('cleanup')) mocks.finishMutation.mockRejectedValue(new Error('cleanup failed'))
    if (failure === 'metadata and rollback') {
      vi.mocked(window.api.file.move).mockRejectedValue(new Error('rollback failed'))
    }
    const outcome = await rename()
    expect(outcome).toEqual({ ok: false, reason: failure.includes('collision') ? 'exists' : 'failed' })
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      failure.includes('collision')
        ? 'notes.target_name_exists'
        : failure.includes('metadata')
          ? 'notes.metadata_sync_failed'
          : 'notes.rename_failed'
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(mocks.setActiveFilePath).not.toHaveBeenCalledWith('/notes/Roadmap.md')
    if (failure !== 'preparation') expect(mocks.finishMutation).toHaveBeenCalled()
    if (failure.includes('metadata')) {
      expect(window.api.file.move).toHaveBeenCalledWith('/notes/Roadmap.md', '/notes/note.md')
    }
  })
})
