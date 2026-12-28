import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  addDir,
  addDirInDirectory,
  addNote,
  addNoteInDirectory,
  delNode,
  HiddenNoteNameError
} from '@renderer/services/NotesService'
import type * as NotesServiceModule from '@renderer/services/NotesService'
import { toast } from '@renderer/services/toast'
import type { NotesTreeNode, RenameNote } from '@renderer/types/note'

const detailMocks = vi.hoisted(() => ({ open: vi.fn() }))

vi.mock('@renderer/services/AppErrorDetailService', () => ({
  buildInlineErrorDetailRequest: (input: unknown) => input
}))
vi.mock('@renderer/services/appErrorDetailOpen', () => ({
  openLoadedErrorDetail: (request: unknown) => detailMocks.open(request),
  showDetailOpenFailed: vi.fn()
}))

import type { NotesEditorLoading } from '../NotesEditor'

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
    deleteNode: undefined as ((nodeId: string) => Promise<void>) | undefined,
    moveNote: undefined as
      | ((source: string, target: string, position: 'before' | 'after' | 'inside') => Promise<void>)
      | undefined,
    finishMutation: vi.fn(),
    prepareMutation: vi.fn(),
    renameEntry: vi.fn(),
    sessionStatus: String('ready'),
    sessionIsDirty: false,
    sessionIsSaving: false,
    sessionSaveError: undefined as Error | undefined,
    metadataRecoveryPending: false,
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
    t: (key: string) => key,
    toggleShowWorkspace: vi.fn(),
    treeRoot: {},
    treeVersion: 0,
    treeIsLoading: false,
    projectedNodes: [noteNode] as NotesTreeNode[],
    updateNotesPath: vi.fn(),
    updateSettings: vi.fn(),
    updateSortType: vi.fn(),
    activeFilePath: ['/notes/note.md'].at(0),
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
    Alert: ({ children, role }: any) => React.createElement('div', { role: role ?? 'alert' }, children),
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

vi.mock('@renderer/data/hooks/useCache', () => ({
  useCache: () => [mocks.activeFilePath, mocks.setActiveFilePath]
}))

vi.mock('@renderer/hooks/useShowWorkspace', () => ({
  useShowWorkspace: () => ({
    showWorkspace: mocks.showWorkspace,
    toggleShowWorkspace: mocks.toggleShowWorkspace
  })
}))

vi.mock('@renderer/hooks/useNotesSettings', () => ({
  useNotesSettings: () => ({
    settings: mocks.settings,
    updateSettings: mocks.updateSettings,
    notesPath: '/notes',
    updateNotesPath: mocks.updateNotesPath,
    sortType: 'sort_a2z',
    updateSortType: mocks.updateSortType
  })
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
  useDirectoryTree: () => ({
    root: mocks.treeRoot,
    isLoading: mocks.treeIsLoading,
    error: null,
    version: mocks.treeVersion,
    treeId: 'notes-tree',
    getNode: mocks.getNode
  })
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
    metadataRecoveryPending: mocks.metadataRecoveryPending,
    unsupportedReason: mocks.sessionStatus === 'unsupported' ? 'size' : undefined,
    setDraft: mocks.setDraft,
    discard: mocks.discardSession,
    reload: mocks.reloadSession,
    keepDraft: mocks.keepDraftSession,
    flush: mocks.flushSession,
    notifyExternalChange: mocks.notifyExternalChange
  })
}))

vi.mock('@renderer/services/NotesService', async (importOriginal) => ({
  ...(await importOriginal<typeof NotesServiceModule>()),
  projectNotesTree: vi.fn(() => mocks.projectedNodes),
  sortTree: mocks.sortTree,
  addDir: vi.fn(),
  addDirInDirectory: vi.fn(),
  addNote: vi.fn(),
  addNoteInDirectory: vi.fn(),
  delNode: vi.fn(),
  findNotesNeedingEncoding: vi.fn(async () => []),
  renameNode: mocks.renameEntry,
  resolveNotesPath: vi.fn(async (path: string) => ({ path, isFallback: false })),
  uploadNotes: vi.fn()
}))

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
    selectedFolderId,
    onCreateFolder,
    onCreateNote,
    onSelectNode,
    onRenameNode,
    onDeleteNode,
    onMoveNode,
    onLocateNoteLine
  }: {
    notesTree: NotesTreeNode[]
    selectedFolderId: string | null
    onCreateFolder: (name: string, targetFolderId?: string) => void
    onCreateNote: (name: string) => void
    onSelectNode: (node: NotesTreeNode) => void
    onRenameNode: RenameNote
    onDeleteNode: NonNullable<typeof mocks.deleteNode>
    onMoveNode: NonNullable<typeof mocks.moveNote>
    onLocateNoteLine: (noteId: string, match: { lineNumber: number; lineContent: string }) => void
  }) => {
    mocks.renameNote = onRenameNode
    mocks.deleteNode = onDeleteNode
    mocks.moveNote = onMoveNode
    const flattenFolders = (nodes: NotesTreeNode[]): NotesTreeNode[] =>
      nodes.flatMap((node) => (node.type === 'folder' ? [node, ...flattenFolders(node.children ?? [])] : []))
    return (
      <>
        <button type="button" onClick={() => onCreateFolder('notes.untitled_folder')}>
          sidebar new folder
        </button>
        <button type="button" onClick={() => onCreateNote('notes.untitled_note')}>
          sidebar new note
        </button>
        {flattenFolders(notesTree).map((folder) => (
          <div key={folder.id}>
            <button
              type="button"
              aria-expanded={folder.expanded}
              aria-pressed={selectedFolderId === folder.id}
              onClick={() => onSelectNode(folder)}>
              {folder.name}
            </button>
            <button type="button" onClick={() => onCreateFolder('notes.untitled_folder', folder.id)}>
              {`new folder in ${folder.name}`}
            </button>
          </div>
        ))}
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

import NotesPage from '../NotesPage'

async function renderReadyNotesPage() {
  const view = render(<NotesPage />)
  await waitFor(() => expect(screen.getByDisplayValue('note')).toBeInTheDocument())
  await waitFor(() => expect(mocks.editorReady).toHaveBeenCalled())
  return view
}

describe('NotesPage print payloads', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(addDir).mockReset()
    vi.mocked(addDirInDirectory).mockReset()
    vi.mocked(addNoteInDirectory).mockReset()
    vi.mocked(delNode).mockReset().mockResolvedValue(undefined)
    mocks.finishMutation.mockReset().mockResolvedValue(undefined)
    mocks.prepareMutation.mockReset().mockImplementation(async () => ({ finish: mocks.finishMutation }))
    mocks.renameEntry.mockReset().mockResolvedValue({ path: '/notes/Roadmap.md', name: 'Roadmap' })
    mocks.rewritePath.mockReset().mockResolvedValue(undefined)
    mocks.removePath.mockReset().mockResolvedValue(undefined)
    mocks.renameNote = undefined
    mocks.deleteNode = undefined
    mocks.moveNote = undefined
    mocks.sessionStatus = 'ready'
    mocks.sessionIsDirty = false
    mocks.sessionIsSaving = false
    mocks.sessionSaveError = undefined
    mocks.metadataRecoveryPending = false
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
    mocks.noteByPath.clear()
    mocks.activeFilePath = '/notes/note.md'

    Object.assign(window, {
      api: {
        export: {
          toWord: vi.fn().mockResolvedValue(undefined)
        },
        file: {
          checkFileName: vi.fn().mockResolvedValue({ safeName: 'note' }),
          write: vi.fn().mockResolvedValue(undefined),
          listDirectory: vi.fn().mockResolvedValue([]),
          move: vi.fn().mockResolvedValue(undefined),
          moveDir: vi.fn().mockResolvedValue(undefined)
        }
      }
    })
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
    vi.mocked(addNote).mockResolvedValue({ path: '/notes/Untitled Note.md', name: 'Untitled Note' })

    render(<NotesPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'notes.new_note' }))

    await waitFor(() => {
      expect(addNote).toHaveBeenCalledWith('notes.untitled_note', '', '/notes')
    })
    await waitFor(() => {
      expect(mocks.setActiveFilePath).toHaveBeenCalledWith('/notes/Untitled Note.md')
    })
  })

  it('keeps a file-write failure retryable and preserves the original cause', async () => {
    const cause = new Error('disk full')
    mocks.sessionSaveError = cause
    const { rerender } = render(<NotesPage />)

    expect(await screen.findByRole('alert')).toHaveTextContent('notes.save_failure.description')
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    expect(mocks.flushSession).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'common.detail' }))
    await waitFor(() => expect(detailMocks.open).toHaveBeenCalled())
    expect(detailMocks.open).toHaveBeenCalledWith(
      expect.objectContaining({
        error: cause,
        message: 'notes.save_failure.description',
        source: 'notes',
        operation: 'notes.file.write'
      })
    )
    // The note path is a home-directory path; it must stay out of the uploadable snapshot.
    expect(detailMocks.open.mock.calls[0][0].recordId).toBeUndefined()

    detailMocks.open.mockClear()
    rerender(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: 'common.detail' }))
    await waitFor(() => expect(detailMocks.open).toHaveBeenCalled())
    expect(detailMocks.open.mock.calls[0][0].error).toBe(cause)
  })

  it('shows metadata recovery details without a retry', async () => {
    const cause = new Error('metadata pending')
    mocks.sessionSaveError = cause
    mocks.metadataRecoveryPending = true
    render(<NotesPage />)

    expect(await screen.findByRole('alert')).toHaveTextContent('notes.save_failure.metadata_pending')
    expect(screen.queryByRole('button', { name: 'common.retry' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'common.detail' }))
    await waitFor(() =>
      expect(detailMocks.open).toHaveBeenCalledWith(
        expect.objectContaining({
          error: cause,
          message: 'notes.save_failure.metadata_pending',
          source: 'notes',
          operation: 'notes.metadata.recover'
        })
      )
    )
  })

  const projectsFolder: NotesTreeNode = {
    ...mocks.noteNode,
    id: '/notes/Projects',
    name: 'Projects',
    type: 'folder',
    treePath: '/Projects',
    externalPath: '/notes/Projects',
    children: []
  }

  async function selectProjectsFolder() {
    mocks.showWorkspace = true
    mocks.projectedNodes = [mocks.noteNode, projectsFolder]
    mocks.noteByPath.set(projectsFolder.externalPath, { path: projectsFolder.externalPath, isExpanded: true })
    mocks.patchNode.mockResolvedValue(undefined)
    vi.mocked(addNote).mockResolvedValue({ path: '/notes/Untitled Note.md', name: 'Untitled Note' })
    const user = userEvent.setup()
    const view = await renderReadyNotesPage()
    const folderButton = await screen.findByRole('button', { name: 'Projects' })
    await user.click(folderButton)
    expect(folderButton).toHaveAttribute('aria-pressed', 'true')
    return { ...view, user, folderButton }
  }

  it('creates a note inside the selected folder and opens it', async () => {
    const notePath = '/notes/Projects/Untitled Note.md'
    vi.mocked(addNoteInDirectory).mockResolvedValueOnce({ path: notePath, name: 'Untitled Note' })
    const { user, folderButton } = await selectProjectsFolder()
    expect(folderButton).toHaveAttribute('aria-expanded', 'false')

    await user.click(screen.getByRole('button', { name: 'sidebar new note' }))

    expect(addNoteInDirectory).toHaveBeenCalledWith('notes.untitled_note', '', projectsFolder.externalPath)
    expect(addNote).not.toHaveBeenCalled()
    expect(folderButton).toHaveAttribute('aria-expanded', 'true')
    expect(mocks.setActiveFilePath).toHaveBeenCalledWith(notePath)
    expect(folderButton).toHaveAttribute('aria-pressed', 'false')
  })

  it('shows a failure when writing to the selected folder fails', async () => {
    vi.mocked(addNoteInDirectory).mockRejectedValueOnce(new Error('Permission denied'))
    const { user, folderButton } = await selectProjectsFolder()

    await user.click(screen.getByRole('button', { name: 'sidebar new note' }))

    expect(addNoteInDirectory).toHaveBeenCalledWith('notes.untitled_note', '', projectsFolder.externalPath)
    expect(toast.error).toHaveBeenCalledWith('notes.create_note_failed')
    expect(addNote).not.toHaveBeenCalled()
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()
    expect(folderButton).toHaveAttribute('aria-pressed', 'true')
  })

  it('shows a failure when the selected folder disappears after a tree refresh', async () => {
    const { user, rerender } = await selectProjectsFolder()
    mocks.projectedNodes = [mocks.noteNode]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    expect(screen.queryByRole('button', { name: 'Projects' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'sidebar new note' }))

    expect(toast.error).toHaveBeenCalledWith('notes.create_note_failed')
    expect(addNoteInDirectory).not.toHaveBeenCalled()
    expect(addNote).not.toHaveBeenCalled()
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()
  })

  it('creates a folder inside the selected folder and expands it', async () => {
    vi.mocked(addDirInDirectory).mockResolvedValueOnce({
      path: '/notes/Projects/Untitled Folder',
      name: 'Untitled Folder'
    })
    const { user, folderButton } = await selectProjectsFolder()
    expect(folderButton).toHaveAttribute('aria-expanded', 'false')

    await user.click(screen.getByRole('button', { name: 'sidebar new folder' }))

    expect(addDirInDirectory).toHaveBeenCalledWith('notes.untitled_folder', projectsFolder.externalPath)
    expect(addDir).not.toHaveBeenCalled()
    expect(folderButton).toHaveAttribute('aria-expanded', 'true')
  })

  it('creates a folder inside an explicit target folder', async () => {
    mocks.showWorkspace = true
    mocks.projectedNodes = [mocks.noteNode, projectsFolder]
    mocks.patchNode.mockResolvedValue(undefined)
    vi.mocked(addDirInDirectory).mockResolvedValueOnce({
      path: '/notes/Projects/Untitled Folder',
      name: 'Untitled Folder'
    })
    const user = userEvent.setup()
    await renderReadyNotesPage()
    const folderButton = await screen.findByRole('button', { name: 'Projects' })
    expect(folderButton).toHaveAttribute('aria-expanded', 'false')
    expect(folderButton).toHaveAttribute('aria-pressed', 'false')

    await user.click(screen.getByRole('button', { name: 'new folder in Projects' }))

    expect(addDirInDirectory).toHaveBeenCalledWith('notes.untitled_folder', projectsFolder.externalPath)
    expect(addDir).not.toHaveBeenCalled()
    expect(folderButton).toHaveAttribute('aria-expanded', 'true')
  })

  it('creates a folder at the notes root when no folder is selected', async () => {
    mocks.showWorkspace = true
    mocks.projectedNodes = [mocks.noteNode, projectsFolder]
    vi.mocked(addDir).mockResolvedValueOnce({ path: '/notes/Untitled Folder', name: 'Untitled Folder' })
    const user = userEvent.setup()
    await renderReadyNotesPage()

    await user.click(screen.getByRole('button', { name: 'sidebar new folder' }))

    expect(addDir).toHaveBeenCalledWith('notes.untitled_folder', '/notes')
    expect(addDirInDirectory).not.toHaveBeenCalled()
  })

  it('shows a failure when creating a folder inside the selected folder fails', async () => {
    vi.mocked(addDirInDirectory).mockRejectedValueOnce(new Error('Permission denied'))
    const { user } = await selectProjectsFolder()

    await user.click(screen.getByRole('button', { name: 'sidebar new folder' }))

    expect(addDirInDirectory).toHaveBeenCalledWith('notes.untitled_folder', projectsFolder.externalPath)
    expect(toast.error).toHaveBeenCalledWith('notes.create_folder_failed')
    expect(addDir).not.toHaveBeenCalled()
  })

  it('shows a failure when the selected folder disappears before creating a subfolder', async () => {
    const { user, rerender } = await selectProjectsFolder()
    mocks.projectedNodes = [mocks.noteNode]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    expect(screen.queryByRole('button', { name: 'Projects' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'sidebar new folder' }))

    expect(toast.error).toHaveBeenCalledWith('notes.create_folder_failed')
    expect(addDirInDirectory).not.toHaveBeenCalled()
    expect(addDir).not.toHaveBeenCalled()
  })

  it('creates a root folder after renaming the selected folder until the renamed folder is selected', async () => {
    const archiveFolder = {
      ...projectsFolder,
      id: '/notes/Archive',
      name: 'Archive',
      treePath: '/Archive',
      externalPath: '/notes/Archive'
    }
    mocks.renameEntry.mockResolvedValueOnce({ path: archiveFolder.externalPath, name: archiveFolder.name })
    const { user, rerender } = await selectProjectsFolder()

    await act(async () => {
      expect(await mocks.renameNote!(projectsFolder.id, archiveFolder.name)).toEqual({ ok: true, name: 'Archive' })
    })
    mocks.projectedNodes = [mocks.noteNode, archiveFolder]
    mocks.treeVersion += 1
    rerender(<NotesPage />)

    const newFolderButton = screen.getByRole('button', { name: 'sidebar new folder' })
    await user.click(newFolderButton)

    expect.soft(addDir).toHaveBeenCalledWith('notes.untitled_folder', '/notes')
    expect(addDirInDirectory).not.toHaveBeenCalled()
    expect.soft(toast.error).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Archive' }))
    await user.click(newFolderButton)

    expect(addDirInDirectory).toHaveBeenCalledWith('notes.untitled_folder', archiveFolder.externalPath)
  })

  it('creates a root folder after deleting the selected folder before the tree refreshes', async () => {
    const { user, folderButton } = await selectProjectsFolder()

    await act(async () => {
      await mocks.deleteNode!(projectsFolder.id)
    })
    expect(delNode).toHaveBeenCalledWith(expect.objectContaining({ id: projectsFolder.id }))
    expect(folderButton).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'sidebar new folder' }))

    expect.soft(addDir).toHaveBeenCalledWith('notes.untitled_folder', '/notes')
    expect.soft(addDirInDirectory).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('preserves the selected folder after a rename conflict and successful sibling mutations', async () => {
    const siblingFolder = {
      ...projectsFolder,
      id: '/notes/Projects2',
      name: 'Projects2',
      treePath: '/Projects2',
      externalPath: '/notes/Projects2'
    }
    const { user, rerender, folderButton } = await selectProjectsFolder()
    mocks.projectedNodes = [mocks.noteNode, projectsFolder, siblingFolder]
    mocks.treeVersion += 1
    rerender(<NotesPage />)

    mocks.renameEntry.mockRejectedValueOnce(new Error('Target name already exists'))
    await act(async () => {
      expect(await mocks.renameNote!(projectsFolder.id, siblingFolder.name)).toEqual({ ok: false, reason: 'exists' })
    })
    const renamedSibling = {
      ...siblingFolder,
      id: '/notes/Projects3',
      name: 'Projects3',
      treePath: '/Projects3',
      externalPath: '/notes/Projects3'
    }
    mocks.renameEntry.mockResolvedValueOnce({ path: renamedSibling.externalPath, name: renamedSibling.name })
    await act(async () => {
      expect(await mocks.renameNote!(siblingFolder.id, renamedSibling.name)).toEqual({ ok: true, name: 'Projects3' })
    })
    mocks.projectedNodes = [mocks.noteNode, projectsFolder, renamedSibling]
    mocks.treeVersion += 1
    rerender(<NotesPage />)

    await act(async () => {
      await mocks.deleteNode!(renamedSibling.id)
    })
    expect(delNode).toHaveBeenCalledWith(expect.objectContaining({ id: renamedSibling.id }))
    expect(folderButton).toHaveAttribute('aria-pressed', 'true')

    await user.click(screen.getByRole('button', { name: 'sidebar new folder' }))

    expect(addDirInDirectory).toHaveBeenCalledWith('notes.untitled_folder', projectsFolder.externalPath)
    expect(addDir).not.toHaveBeenCalled()
  })

  it('creates at the root after moving the selected folder until the moved folder is re-selected', async () => {
    const archiveFolder: NotesTreeNode = {
      ...projectsFolder,
      id: '/notes/Archive',
      name: 'Archive',
      treePath: '/Archive',
      externalPath: '/notes/Archive',
      children: []
    }
    const movedProjects: NotesTreeNode = {
      ...projectsFolder,
      id: '/notes/Archive/Projects',
      treePath: '/Archive/Projects',
      externalPath: '/notes/Archive/Projects',
      children: []
    }
    const { user, rerender } = await selectProjectsFolder()
    mocks.projectedNodes = [mocks.noteNode, projectsFolder, archiveFolder]
    mocks.treeVersion += 1
    rerender(<NotesPage />)

    vi.mocked(window.api.file.checkFileName).mockResolvedValueOnce({ safeName: 'Projects' })
    await act(async () => {
      await mocks.moveNote!(projectsFolder.id, archiveFolder.id, 'inside')
    })
    expect(window.api.file.moveDir).toHaveBeenCalledWith(projectsFolder.externalPath, movedProjects.externalPath)

    mocks.projectedNodes = [mocks.noteNode, { ...archiveFolder, children: [movedProjects] }]
    mocks.treeVersion += 1
    rerender(<NotesPage />)

    const newFolderButton = screen.getByRole('button', { name: 'sidebar new folder' })
    await user.click(newFolderButton)

    expect(addDir).toHaveBeenCalledWith('notes.untitled_folder', '/notes')
    expect(addDirInDirectory).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'sidebar new note' }))

    expect(addNote).toHaveBeenCalledWith('notes.untitled_note', '', '/notes')
    expect(addNoteInDirectory).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Projects' }))
    await user.click(newFolderButton)

    expect(addDirInDirectory).toHaveBeenCalledWith('notes.untitled_folder', movedProjects.externalPath)
  })

  it('creates a root folder after moving an ancestor of the selected folder', async () => {
    const subFolder: NotesTreeNode = {
      ...projectsFolder,
      id: '/notes/Projects/Sub',
      name: 'Sub',
      treePath: '/Projects/Sub',
      externalPath: '/notes/Projects/Sub',
      children: []
    }
    const projectsWithSub: NotesTreeNode = { ...projectsFolder, children: [subFolder] }
    const archiveFolder: NotesTreeNode = {
      ...projectsFolder,
      id: '/notes/Archive',
      name: 'Archive',
      treePath: '/Archive',
      externalPath: '/notes/Archive',
      children: []
    }
    const movedSub: NotesTreeNode = {
      ...subFolder,
      id: '/notes/Archive/Projects/Sub',
      treePath: '/Archive/Projects/Sub',
      externalPath: '/notes/Archive/Projects/Sub'
    }
    const movedProjects: NotesTreeNode = {
      ...projectsFolder,
      id: '/notes/Archive/Projects',
      treePath: '/Archive/Projects',
      externalPath: '/notes/Archive/Projects',
      children: [movedSub]
    }
    mocks.showWorkspace = true
    mocks.projectedNodes = [mocks.noteNode, projectsWithSub, archiveFolder]
    mocks.patchNode.mockResolvedValue(undefined)
    const user = userEvent.setup()
    const { rerender } = await renderReadyNotesPage()

    const subButton = await screen.findByRole('button', { name: 'Sub' })
    await user.click(subButton)
    expect(subButton).toHaveAttribute('aria-pressed', 'true')

    vi.mocked(window.api.file.checkFileName).mockResolvedValueOnce({ safeName: 'Projects' })
    await act(async () => {
      await mocks.moveNote!(projectsWithSub.id, archiveFolder.id, 'inside')
    })

    mocks.projectedNodes = [mocks.noteNode, { ...archiveFolder, children: [movedProjects] }]
    mocks.treeVersion += 1
    rerender(<NotesPage />)

    await user.click(screen.getByRole('button', { name: 'sidebar new folder' }))

    expect(addDir).toHaveBeenCalledWith('notes.untitled_folder', '/notes')
    expect(addDirInDirectory).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('preserves the selected folder across a rolled-back move and an unrelated sibling move', async () => {
    const siblingFolder: NotesTreeNode = {
      ...projectsFolder,
      id: '/notes/Projects2',
      name: 'Projects2',
      treePath: '/Projects2',
      externalPath: '/notes/Projects2',
      children: []
    }
    const archiveFolder: NotesTreeNode = {
      ...projectsFolder,
      id: '/notes/Archive',
      name: 'Archive',
      treePath: '/Archive',
      externalPath: '/notes/Archive',
      children: []
    }
    const movedSibling: NotesTreeNode = {
      ...siblingFolder,
      id: '/notes/Archive/Projects2',
      treePath: '/Archive/Projects2',
      externalPath: '/notes/Archive/Projects2'
    }
    const { user, rerender, folderButton } = await selectProjectsFolder()
    mocks.projectedNodes = [mocks.noteNode, projectsFolder, siblingFolder, archiveFolder]
    mocks.treeVersion += 1
    rerender(<NotesPage />)

    vi.mocked(window.api.file.checkFileName).mockResolvedValueOnce({ safeName: 'Projects' })
    mocks.rewritePath.mockRejectedValueOnce(new Error('metadata failed'))
    await act(async () => {
      await mocks.moveNote!(projectsFolder.id, archiveFolder.id, 'inside')
    })
    expect(toast.error).toHaveBeenCalledWith('notes.metadata_sync_failed')
    expect(folderButton).toHaveAttribute('aria-pressed', 'true')

    vi.mocked(window.api.file.checkFileName).mockResolvedValueOnce({ safeName: 'Projects2' })
    await act(async () => {
      await mocks.moveNote!(siblingFolder.id, archiveFolder.id, 'inside')
    })
    mocks.projectedNodes = [mocks.noteNode, projectsFolder, { ...archiveFolder, children: [movedSibling] }]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    expect(folderButton).toHaveAttribute('aria-pressed', 'true')

    await user.click(screen.getByRole('button', { name: 'sidebar new folder' }))

    expect(addDirInDirectory).toHaveBeenCalledWith('notes.untitled_folder', projectsFolder.externalPath)
    expect(addDir).not.toHaveBeenCalled()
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
    mocks.renameEntry.mockRejectedValue(new HiddenNoteNameError())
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

  it.each([false, true])(
    'finishes an unchanged filename before reporting success (cleanup fails=%s)',
    async (fails) => {
      mocks.renameEntry.mockResolvedValue({ path: '/notes/note.md', name: 'note' })
      let finish!: () => void
      const cleanup = new Promise<void>((resolve, reject) => {
        finish = () => (fails ? reject(new Error('cleanup failed')) : resolve())
      })
      mocks.finishMutation.mockReturnValue(cleanup)
      mocks.showWorkspace = true
      await renderReadyNotesPage()
      let operation!: ReturnType<RenameNote>
      let settled = false
      await act(async () => {
        operation = mocks.renameNote!(mocks.noteNode.id, 'note.md')
        void operation.then(() => {
          settled = true
        })
      })
      expect(settled).toBe(false)
      await act(async () => {
        finish()
        expect(await operation).toEqual(fails ? { ok: false, reason: 'failed' } : { ok: true, name: 'note' })
      })
      expect(mocks.rewritePath).not.toHaveBeenCalled()
      expect(mocks.ipcRequest.mock.calls.filter(([route]) => route === 'file.tree.rename')).toEqual([])
      expect(mocks.setActiveFilePath).not.toHaveBeenCalled()
      expect(toast.error).toHaveBeenCalledTimes(fails ? 1 : 0)
    }
  )

  it('reports a collision when an uppercase-extension note targets an existing lowercase filename', async () => {
    const node = { ...mocks.noteNode, id: '/notes/Existing.MD', name: 'Existing', externalPath: '/notes/Existing.MD' }
    mocks.projectedNodes = [
      mocks.noteNode,
      node,
      { ...node, id: '/notes/Existing.md', externalPath: '/notes/Existing.md' }
    ]
    mocks.renameEntry.mockRejectedValue(new Error('Target name already exists: Existing'))
    expect(await rename('Existing.md', node.id)).toEqual({ ok: false, reason: 'exists' })
    expect(mocks.rewritePath).not.toHaveBeenCalled()
  })

  it('preserves a double-suffix note when its current title is entered through the header', async () => {
    const node = { ...mocks.noteNode, id: '/notes/Guide.md.md', name: 'Guide.md', externalPath: '/notes/Guide.md.md' }
    mocks.projectedNodes = [node]
    mocks.activeFilePath = node.externalPath
    render(<NotesPage />)
    const input = await screen.findByDisplayValue('Guide')
    const user = userEvent.setup()
    await user.clear(input)
    await user.type(input, 'Guide.md{Enter}')
    expect(input).toHaveValue('Guide.md')
    expect(mocks.renameEntry).not.toHaveBeenCalled()
    expect(mocks.prepareMutation).not.toHaveBeenCalled()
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

  it.each(['missing', 'unchanged', 'metadata', 'cleanup', 'same-path', 'same-path cleanup'])(
    'releases rename suppression after %s so a watcher removal clears selection',
    async (path) => {
      mocks.showWorkspace = true
      const { rerender } = await renderReadyNotesPage()
      if (path === 'metadata') mocks.rewritePath.mockRejectedValue(new Error('metadata failed'))
      if (path.includes('same-path')) mocks.renameEntry.mockResolvedValue({ path: '/notes/note.md', name: 'note' })
      if (path.includes('cleanup')) mocks.finishMutation.mockRejectedValue(new Error('cleanup failed'))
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

  it.each(['file', 'folder'] as const)('leaves a %s in place when dropped onto its current folder', async (type) => {
    const path = type === 'file' ? '/notes/projects/weekly.md' : '/notes/projects/weekly'
    const source = {
      ...mocks.noteNode,
      id: path,
      externalPath: path,
      treePath: '/projects/weekly',
      name: 'weekly',
      type
    }
    const parent = {
      ...mocks.noteNode,
      id: '/notes/projects',
      externalPath: '/notes/projects',
      treePath: '/projects',
      name: 'projects',
      type: 'folder' as const,
      children: [source]
    }
    mocks.projectedNodes = [parent, mocks.noteNode]
    mocks.showWorkspace = true
    await renderReadyNotesPage()

    await act(async () => mocks.moveNote!(source.id, parent.id, 'inside'))
    expect(toast.warning).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(window.api.file.checkFileName).not.toHaveBeenCalled()
    expect(mocks.prepareMutation).not.toHaveBeenCalled()
  })

  it.each([
    ['inside', 'folder'],
    ['before', 'folder'],
    ['after', 'folder'],
    ['before', 'file'],
    ['after', 'file']
  ] as const)('warns without moving a folder dropped %s a descendant %s', async (position, targetType) => {
    const leaf = {
      ...mocks.noteNode,
      id: '/notes/projects/weekly/deep.md',
      externalPath: '/notes/projects/weekly/deep.md',
      treePath: '/projects/weekly/deep',
      name: 'deep'
    }
    const nested = {
      ...mocks.noteNode,
      id: '/notes/projects/weekly',
      externalPath: '/notes/projects/weekly',
      treePath: '/projects/weekly',
      name: 'weekly',
      type: 'folder' as const,
      children: [leaf]
    }
    const parent = {
      ...nested,
      id: '/notes/projects',
      externalPath: '/notes/projects',
      treePath: '/projects',
      name: 'projects',
      children: [nested]
    }
    mocks.projectedNodes = [parent, mocks.noteNode]
    mocks.showWorkspace = true
    await renderReadyNotesPage()
    vi.mocked(window.api.file.moveDir).mockRejectedValueOnce(new Error('EINVAL'))

    const target = targetType === 'folder' ? nested : leaf
    await act(async () => mocks.moveNote!(parent.id, target.id, position))

    expect(toast.warning).toHaveBeenCalledExactlyOnceWith('notes.move_into_subtree_rejected')
    expect(toast.error).not.toHaveBeenCalled()
    expect(window.api.file.checkFileName).not.toHaveBeenCalled()
    expect(window.api.file.moveDir).not.toHaveBeenCalled()
    expect(mocks.prepareMutation).not.toHaveBeenCalled()
  })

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
