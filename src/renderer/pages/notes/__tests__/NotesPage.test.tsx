import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { addNote, delNode, HiddenNoteNameError } from '@renderer/services/NotesService'
import { toast } from '@renderer/services/toast'
import type { NotesTreeNode, RenameNote } from '@renderer/types/note'

import type { NotesEditorLoading } from '../NotesEditor'

const otherNotePath = '/notes/other.md'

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
    deleteNote: undefined as ((id: string) => Promise<void>) | undefined,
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

vi.mock('@renderer/services/NotesService', async (importOriginal) => ({
  HiddenNoteNameError: (await importOriginal<{ HiddenNoteNameError: typeof HiddenNoteNameError }>())
    .HiddenNoteNameError,
  projectNotesTree: vi.fn(() => mocks.projectedNodes),
  sortTree: mocks.sortTree,
  addDir: vi.fn(),
  addNote: vi.fn(),
  delNode: vi.fn(),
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
    onSelectNode,
    onDeleteNode,
    onRenameNode,
    onMoveNode,
    onLocateNoteLine
  }: {
    onSelectNode: (node: typeof mocks.noteNode) => void
    onDeleteNode: NonNullable<typeof mocks.deleteNote>
    onRenameNode: RenameNote
    onMoveNode: NonNullable<typeof mocks.moveNote>
    onLocateNoteLine: (noteId: string, match: { lineNumber: number; lineContent: string }) => void
  }) => {
    mocks.renameNote = onRenameNode
    mocks.deleteNote = onDeleteNode
    mocks.moveNote = onMoveNode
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

import NotesPage from '../NotesPage'

const otherNote = {
  ...mocks.noteNode,
  id: otherNotePath,
  name: 'other',
  treePath: '/other',
  externalPath: otherNotePath
}
const folder: NotesTreeNode = {
  ...mocks.noteNode,
  id: '/notes/folder',
  name: 'folder',
  type: 'folder',
  treePath: '/folder',
  externalPath: '/notes/folder',
  children: []
}
const nestedNote = {
  ...mocks.noteNode,
  id: '/notes/folder/note.md',
  treePath: '/folder/note',
  externalPath: '/notes/folder/note.md'
}
const folderOtherNote = {
  ...otherNote,
  id: '/notes/folder-other.md',
  name: 'folder-other',
  externalPath: '/notes/folder-other.md',
  treePath: '/folder-other'
}

async function renderReadyNotesPage() {
  const view = render(<NotesPage />)
  await waitFor(() => expect(screen.getByDisplayValue('note')).toBeInTheDocument())
  await waitFor(() => expect(mocks.editorReady).toHaveBeenCalled())
  return view
}

function LayoutCommitHarness({ notePath, onCommit }: { notePath?: string; onCommit?: () => void }) {
  useLayoutEffect(() => {
    onCommit?.()
  }, [notePath, onCommit])
  return <NotesPage notePath={notePath} />
}

describe('NotesPage print payloads', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.setActiveFilePath.mockReset()
    mocks.finishMutation.mockReset().mockResolvedValue(undefined)
    mocks.prepareMutation.mockReset().mockImplementation(async () => ({ finish: mocks.finishMutation }))
    mocks.renameEntry.mockReset().mockResolvedValue({ path: '/notes/Roadmap.md', name: 'Roadmap' })
    mocks.rewritePath.mockReset().mockResolvedValue(undefined)
    mocks.renameNote = undefined
    mocks.deleteNote = undefined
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
    mocks.treeRoot = {}
    mocks.treeVersion = 0
    mocks.treeIsLoading = false
    mocks.projectedNodes = [mocks.noteNode]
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
          move: vi.fn().mockResolvedValue(undefined)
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

  it.each([
    { placement: 'root', rootFiles: [otherNote], expected: otherNote },
    { placement: 'nested', rootFiles: [], expected: nestedNote }
  ])('opens the first $placement note once a ready tree has files', async ({ rootFiles, expected }) => {
    mocks.activeFilePath = undefined
    mocks.treeIsLoading = true
    mocks.projectedNodes = []
    const { rerender } = render(<NotesPage />)
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()

    mocks.treeIsLoading = false
    mocks.projectedNodes = [folder]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'notes.new_note' })).toBeInTheDocument()

    mocks.projectedNodes = [{ ...folder, children: [nestedNote] }, ...rootFiles]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    expect(mocks.setActiveFilePath.mock.calls).toEqual([[expected.externalPath]])
    mocks.activeFilePath = expected.externalPath
    rerender(<NotesPage />)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', expected.id)

    mocks.projectedNodes = [{ ...folder, children: [nestedNote] }, mocks.noteNode, ...rootFiles]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', expected.id)
    expect(mocks.setActiveFilePath.mock.calls).toEqual([[expected.externalPath]])
  })

  it('opens only the requested saved note once its directory-tree entry arrives', async () => {
    mocks.activeFilePath = undefined
    mocks.projectedNodes = []
    const onNoteOpened = vi.fn()
    const { rerender } = render(<NotesPage notePath={otherNotePath} onNoteOpened={onNoteOpened} />)

    mocks.projectedNodes = [mocks.noteNode]
    mocks.treeVersion += 1
    rerender(<NotesPage notePath={otherNotePath} onNoteOpened={onNoteOpened} />)
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()
    expect(onNoteOpened).not.toHaveBeenCalled()

    mocks.projectedNodes = [mocks.noteNode, otherNote]
    mocks.treeVersion += 1
    rerender(<NotesPage notePath={otherNotePath} onNoteOpened={onNoteOpened} />)
    expect(new Set(mocks.setActiveFilePath.mock.calls.map(([path]) => path))).toEqual(new Set([otherNotePath]))
    expect(onNoteOpened).toHaveBeenCalled()
    mocks.activeFilePath = otherNotePath
    rerender(<NotesPage />)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', otherNotePath)
    expect(mocks.discardSession).not.toHaveBeenCalled()
  })

  it('does not open an arbitrary path outside the notes tree', async () => {
    render(<NotesPage notePath="/outside/private.md" />)
    await waitFor(() => expect(mocks.editorReady).toHaveBeenCalled())
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()
  })

  it('opens the first note after a pending missing notePath clears', () => {
    mocks.activeFilePath = undefined
    mocks.projectedNodes = [{ ...folder, children: [nestedNote] }, otherNote]
    const { rerender } = render(<NotesPage notePath="/notes/missing.md" />)
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'notes.new_note' })).toBeInTheDocument()

    rerender(<NotesPage />)
    expect(mocks.setActiveFilePath).toHaveBeenCalledExactlyOnceWith(otherNotePath)
    mocks.activeFilePath = otherNotePath
    rerender(<NotesPage />)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', otherNotePath)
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

  it('opens a surviving note when the active clean file is removed', async () => {
    mocks.projectedNodes = [mocks.noteNode, otherNote]
    const { rerender } = await renderReadyNotesPage()
    mocks.setActiveFilePath.mockImplementationOnce((path) => {
      mocks.activeFilePath = path
    })

    mocks.projectedNodes = [otherNote]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    expect(mocks.setActiveFilePath.mock.calls).toEqual([[otherNotePath]])
    rerender(<NotesPage />)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', otherNotePath)
  })

  it.each([
    {
      deletion: 'the active root file with nested and root survivors',
      deleted: mocks.noteNode,
      active: mocks.noteNode,
      initialNodes: [{ ...folder, children: [nestedNote] }, mocks.noteNode, otherNote],
      remainingNodes: [{ ...folder, children: [nestedNote] }, otherNote],
      expected: otherNote
    },
    {
      deletion: 'the active root file with only a nested survivor',
      deleted: mocks.noteNode,
      active: mocks.noteNode,
      initialNodes: [{ ...folder, children: [nestedNote] }, mocks.noteNode],
      remainingNodes: [{ ...folder, children: [nestedNote] }],
      expected: nestedNote
    },
    {
      deletion: 'the last file',
      deleted: mocks.noteNode,
      active: mocks.noteNode,
      initialNodes: [mocks.noteNode],
      remainingNodes: [],
      expected: undefined
    },
    {
      deletion: 'a folder containing the active note',
      deleted: { ...folder, children: [nestedNote] },
      active: nestedNote,
      initialNodes: [{ ...folder, children: [nestedNote] }, folderOtherNote],
      remainingNodes: [folderOtherNote],
      expected: folderOtherNote
    }
  ])(
    'keeps a valid selection while the watcher catches up after deleting $deletion',
    async ({ deleted, active, initialNodes, remainingNodes, expected }) => {
      mocks.showWorkspace = true
      mocks.activeFilePath = active.externalPath
      mocks.projectedNodes = initialNodes
      const { rerender } = await renderReadyNotesPage()
      mocks.setActiveFilePath.mockImplementationOnce((update) => {
        mocks.activeFilePath = typeof update === 'function' ? update(mocks.activeFilePath) : update
      })

      await act(async () => mocks.deleteNote!(deleted.id))
      expect(delNode).toHaveBeenCalledWith(expect.objectContaining({ id: deleted.id }))
      expect(mocks.finishMutation).toHaveBeenCalledWith({ displacedPaths: [deleted.externalPath] })
      expect(mocks.activeFilePath).toBe(expected?.externalPath)
      rerender(<NotesPage />)

      mocks.projectedNodes = remainingNodes
      mocks.treeVersion += 1
      rerender(<NotesPage />)
      expect(mocks.setActiveFilePath).toHaveBeenCalledOnce()
      if (expected) {
        expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', expected.id)
      } else {
        expect(screen.getByRole('button', { name: 'notes.new_note' })).toBeInTheDocument()
      }
    }
  )

  it.each([
    { change: 'a survivor arrives', initialNodes: [mocks.noteNode], notePath: undefined, expected: otherNotePath },
    {
      change: 'a pending notePath arrives',
      initialNodes: [mocks.noteNode, otherNote],
      notePath: '/notes/requested.md',
      expected: undefined
    }
  ])(
    'resolves the delete survivor from the latest committed tree and notePath when $change',
    async ({ initialNodes, notePath, expected }) => {
      mocks.showWorkspace = true
      mocks.projectedNodes = initialNodes
      const deletion = Promise.withResolvers<Awaited<ReturnType<typeof delNode>>>()
      vi.mocked(delNode).mockReturnValueOnce(deletion.promise)
      const { rerender } = await renderReadyNotesPage()
      mocks.setActiveFilePath.mockImplementation((update) => {
        mocks.activeFilePath = typeof update === 'function' ? update(mocks.activeFilePath) : update
      })

      let operation!: Promise<void>
      await act(async () => {
        operation = mocks.deleteNote!(mocks.noteNode.id)
      })
      await waitFor(() => expect(delNode).toHaveBeenCalledOnce())

      if (notePath) {
        rerender(<NotesPage notePath={notePath} />)
      } else {
        mocks.projectedNodes = [mocks.noteNode, otherNote]
        mocks.treeVersion += 1
        rerender(<NotesPage />)
      }

      await act(async () => {
        deletion.resolve(undefined)
        await operation
      })
      expect(mocks.setActiveFilePath).toHaveBeenCalledOnce()
      expect(mocks.activeFilePath).toBe(expected)
      if (expected) {
        mocks.projectedNodes = [otherNote]
        mocks.treeVersion += 1
        rerender(<NotesPage />)
        expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', expected)
      } else {
        rerender(<NotesPage notePath={notePath} />)
        expect(mocks.setActiveFilePath).toHaveBeenCalledOnce()
        expect(screen.getByRole('button', { name: 'notes.new_note' })).toBeInTheDocument()

        mocks.projectedNodes = [otherNote]
        mocks.treeVersion += 1
        rerender(<NotesPage notePath={notePath} />)
        expect(mocks.setActiveFilePath).toHaveBeenCalledOnce()
        expect(screen.getByRole('button', { name: 'notes.new_note' })).toBeInTheDocument()

        rerender(<NotesPage />)
        expect(mocks.setActiveFilePath).toHaveBeenCalledTimes(2)
        expect(mocks.setActiveFilePath).toHaveBeenNthCalledWith(2, otherNotePath)
        expect(mocks.activeFilePath).toBe(otherNotePath)
        rerender(<NotesPage />)
        expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', otherNotePath)
      }
    }
  )

  it('re-arms survivor seeding only after watcher catch-up when a pending notePath clears early', async () => {
    mocks.showWorkspace = true
    mocks.projectedNodes = [mocks.noteNode, otherNote]
    mocks.setActiveFilePath.mockImplementation((update) => {
      mocks.activeFilePath = typeof update === 'function' ? update(mocks.activeFilePath) : update
    })
    const { rerender } = render(<NotesPage notePath="/notes/missing.md" />)
    await waitFor(() => expect(screen.getByDisplayValue('note')).toBeInTheDocument())
    await waitFor(() => expect(mocks.editorReady).toHaveBeenCalled())

    await act(async () => mocks.deleteNote!(mocks.noteNode.id))
    expect(mocks.setActiveFilePath).toHaveBeenCalledOnce()
    expect(mocks.activeFilePath).toBeUndefined()

    rerender(<NotesPage />)
    expect(mocks.setActiveFilePath).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'notes.new_note' })).toBeInTheDocument()

    mocks.projectedNodes = [otherNote]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    expect(mocks.setActiveFilePath).toHaveBeenCalledTimes(2)
    expect(mocks.setActiveFilePath).toHaveBeenNthCalledWith(2, otherNotePath)
    expect(mocks.activeFilePath).toBe(otherNotePath)
    rerender(<NotesPage />)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', otherNotePath)
  })

  it('reads a newly committed notePath before passive effects flush when delete resolves', async () => {
    mocks.showWorkspace = true
    mocks.projectedNodes = [mocks.noteNode, otherNote]
    const deletion = Promise.withResolvers<Awaited<ReturnType<typeof delNode>>>()
    vi.mocked(delNode).mockReturnValueOnce(deletion.promise)
    mocks.setActiveFilePath.mockImplementation((update) => {
      mocks.activeFilePath = typeof update === 'function' ? update(mocks.activeFilePath) : update
    })

    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<LayoutCommitHarness />)
      })
      await waitFor(() => expect(mocks.editorReady).toHaveBeenCalled())

      let operation!: Promise<void>
      await act(async () => {
        operation = mocks.deleteNote!(mocks.noteNode.id)
      })
      await waitFor(() => expect(delNode).toHaveBeenCalledOnce())

      const reactActGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
      const previousActEnvironment = reactActGlobal.IS_REACT_ACT_ENVIRONMENT
      try {
        // act would flush passive effects before the delete continuation runs.
        reactActGlobal.IS_REACT_ACT_ENVIRONMENT = false
        root.render(<LayoutCommitHarness notePath="/notes/requested.md" onCommit={() => deletion.resolve(undefined)} />)
        await operation
      } finally {
        reactActGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
      }

      expect(mocks.setActiveFilePath).toHaveBeenCalledOnce()
      expect(mocks.activeFilePath).toBeUndefined()
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('does not reselect a deleted last file across a watcher reconnect', async () => {
    mocks.showWorkspace = true
    const { rerender } = await renderReadyNotesPage()
    mocks.setActiveFilePath.mockImplementation((update) => {
      mocks.activeFilePath = typeof update === 'function' ? update(mocks.activeFilePath) : update
    })

    await act(async () => mocks.deleteNote!(mocks.noteNode.id))
    expect(mocks.activeFilePath).toBeUndefined()
    rerender(<NotesPage />)

    mocks.treeIsLoading = true
    rerender(<NotesPage />)
    mocks.treeRoot = {}
    mocks.projectedNodes = []
    mocks.treeIsLoading = false
    rerender(<NotesPage />)
    expect(mocks.setActiveFilePath).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'notes.new_note' })).toBeInTheDocument()

    mocks.projectedNodes = [otherNote]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    expect(mocks.setActiveFilePath).toHaveBeenCalledTimes(2)
    expect(mocks.setActiveFilePath).toHaveBeenNthCalledWith(2, otherNotePath)
  })

  it('keeps a dirty draft accessible when the active file is removed', async () => {
    mocks.sessionIsDirty = true
    mocks.sessionDraft = 'recoverable draft'
    mocks.projectedNodes = [mocks.noteNode, otherNote]
    const { rerender } = await renderReadyNotesPage()

    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-current-content', 'recoverable draft')

    mocks.projectedNodes = [otherNote]
    mocks.treeVersion += 1
    rerender(<NotesPage />)

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('notes.file_removed_draft'))
    expect(screen.getByRole('alert')).toHaveTextContent('notes.file_removed_draft')
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', '/notes/note.md')
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-current-content', 'recoverable draft')

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-current-content', 'recoverable draft')
    expect(mocks.discardSession).not.toHaveBeenCalled()
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()
  })

  it('creates a note after interrupted empty-state composition and allows the next switch', async () => {
    const user = userEvent.setup()
    const createdNotePath = '/notes/Untitled Note.md'
    mocks.showWorkspace = true
    mocks.activeFilePath = undefined
    mocks.projectedNodes = []
    vi.mocked(addNote).mockResolvedValue({ path: createdNotePath, name: 'Untitled Note' })

    const { rerender } = render(<NotesPage />)

    fireEvent.compositionStart(screen.getByRole('button', { name: 'select current note' }))
    await user.click(screen.getByRole('button', { name: 'notes.new_note' }))

    expect(addNote).toHaveBeenCalledExactlyOnceWith('notes.untitled_note', '', '/notes')
    expect(mocks.setActiveFilePath.mock.calls).toEqual([[createdNotePath]])
    mocks.activeFilePath = createdNotePath
    mocks.projectedNodes = [
      otherNote,
      {
        ...mocks.noteNode,
        id: createdNotePath,
        externalPath: createdNotePath,
        name: 'Untitled Note',
        treePath: '/Untitled Note'
      }
    ]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', createdNotePath)

    await user.click(screen.getByRole('button', { name: 'select other note' }))
    expect(mocks.setActiveFilePath.mock.calls).toEqual([[createdNotePath], [otherNotePath]])
    mocks.activeFilePath = otherNotePath
    rerender(<NotesPage />)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', otherNotePath)
  })

  it('opens the first note after a failed create when files arrived mid-flight', async () => {
    mocks.activeFilePath = undefined
    mocks.projectedNodes = []
    const creation = Promise.withResolvers<Awaited<ReturnType<typeof addNote>>>()
    vi.mocked(addNote).mockReturnValueOnce(creation.promise)
    const { rerender } = render(<NotesPage />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'notes.new_note' }))
    })
    expect(addNote).toHaveBeenCalledOnce()
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()

    mocks.projectedNodes = [otherNote]
    mocks.treeVersion += 1
    rerender(<NotesPage />)
    expect(mocks.setActiveFilePath).not.toHaveBeenCalled()

    await act(async () => {
      creation.reject(new Error('create failed'))
    })
    expect(toast.error).toHaveBeenCalledWith('notes.create_note_failed')
    expect(mocks.setActiveFilePath).toHaveBeenCalledExactlyOnceWith(otherNotePath)
    mocks.activeFilePath = otherNotePath
    rerender(<NotesPage />)
    expect(screen.getByTestId('notes-editor')).toHaveAttribute('data-active-node-id', otherNotePath)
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
    expect(window.api.file.checkFileName).not.toHaveBeenCalled()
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
