import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { HTMLAttributes } from 'react'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { NotesTreeNode } from '@renderer/types/note'

const workspaceMock = vi.hoisted(() => ({
  showWorkspace: false,
  toggleShowWorkspace: vi.fn()
}))
const notesQueryMock = vi.hoisted(() => ({ activeNode: undefined as NotesTreeNode | undefined }))

vi.mock('@cherrystudio/ui', async () => vi.importActual('@cherrystudio/ui'))
vi.mock('@renderer/components/Navbar', () => ({
  NavbarCenter: (props: HTMLAttributes<HTMLDivElement>) => <div {...props} />,
  NavbarHeader: (props: HTMLAttributes<HTMLElement>) => <header {...props} />,
  NavbarRight: (props: HTMLAttributes<HTMLDivElement>) => <div {...props} />
}))
vi.mock('@renderer/components/popups/ContentPopup', () => ({ default: { show: vi.fn() } }))
vi.mock('@renderer/hooks/command', () => ({
  useCommandHandler: vi.fn(),
  useResolvedCommand: () => ({ shortcutLabel: 'Ctrl+P' })
}))
vi.mock('@renderer/hooks/tab', () => ({ useIsActiveTab: () => true }))
vi.mock('@renderer/hooks/useNotesQuery', () => ({ useActiveNode: () => ({ activeNode: notesQueryMock.activeNode }) }))
vi.mock('@renderer/hooks/useNotesSettings', () => ({
  useNotesSettings: () => ({ settings: {}, updateSettings: vi.fn() })
}))
vi.mock('@renderer/hooks/useShowWorkspace', () => ({
  useShowWorkspace: () => workspaceMock
}))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))
vi.mock('@renderer/services/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }))
vi.mock('../NotesSettings', () => ({ default: () => null }))

import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import type { NoteRenameResult } from '@renderer/types/note'

import HeaderNavbar from '../HeaderNavbar'

let previousLanguage: string

beforeAll(async () => {
  previousLanguage = i18n.language
  await i18n.changeLanguage('en-US')
})

afterAll(async () => {
  await i18n.changeLanguage(previousLanguage)
})

describe('HeaderNavbar accessibility', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    workspaceMock.showWorkspace = false
    workspaceMock.toggleShowWorkspace.mockClear()
    notesQueryMock.activeNode = undefined
  })

  it('reflects sidebar visibility through the toggle state', () => {
    const { rerender } = render(<HeaderNavbar notesTree={[]} />)

    expect(screen.getByRole('button', { name: 'Show Sidebar' })).toHaveAttribute('aria-pressed', 'false')

    workspaceMock.showWorkspace = true
    rerender(<HeaderNavbar notesTree={[]} />)

    expect(screen.getByRole('button', { name: 'Hide Sidebar' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('opens parent folders in path order with Enter and Space before reaching the note title', async () => {
    const user = userEvent.setup()
    const note: NotesTreeNode = {
      id: 'plan',
      name: 'Plan.md',
      type: 'file',
      treePath: '/Projects/Release/Plan.md',
      externalPath: '/notes/Projects/Release/Plan.md',
      createdAt: '2026-09-03T00:00:00.000Z',
      updatedAt: '2026-09-03T00:00:00.000Z'
    }
    notesQueryMock.activeNode = note
    const paths: string[] = []
    render(<HeaderNavbar notesTree={[note]} onExpandPath={(path) => paths.push(path)} />)

    await user.tab()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Projects' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(paths).toEqual(['/Projects'])

    await user.tab()
    expect(screen.getByRole('button', { name: 'Release' })).toHaveFocus()
    await user.keyboard(' ')
    expect(paths).toEqual(['/Projects', '/Projects/Release'])
    await user.tab()
    expect(screen.getByRole('textbox')).toHaveFocus()
  })

  it('reflects the active note favorite state', () => {
    const note: NotesTreeNode = {
      id: 'note-1',
      name: 'note.md',
      type: 'file',
      treePath: '/note.md',
      externalPath: '/notes/note.md',
      isStarred: false,
      createdAt: '2026-09-03T00:00:00.000Z',
      updatedAt: '2026-09-03T00:00:00.000Z'
    }
    notesQueryMock.activeNode = note
    const { rerender } = render(<HeaderNavbar notesTree={[note]} onToggleStar={vi.fn()} />)

    expect(screen.getByRole('button', { name: 'Favorite note' })).toHaveAttribute('aria-pressed', 'false')

    notesQueryMock.activeNode = { ...note, isStarred: true }
    rerender(<HeaderNavbar notesTree={[note]} onToggleStar={vi.fn()} />)

    expect(screen.getByRole('button', { name: 'Unfavorite' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('restores keyboard focus to the named more button when its menu closes', async () => {
    const user = userEvent.setup()
    render(<HeaderNavbar notesTree={[]} />)
    const moreButton = screen.getByRole('button', { name: 'More' })

    await user.tab()
    await user.tab()
    expect(moreButton).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('menuitem', { name: 'Copy Content' })).toBeInTheDocument()

    await user.keyboard('{Escape}')
    expect(moreButton).toHaveFocus()
  })

  it('discards a title edit on Escape and still saves a later edit on blur', async () => {
    const note: NotesTreeNode = {
      id: '/notes/note.md',
      name: 'note',
      type: 'file',
      treePath: '/note',
      externalPath: '/notes/note.md',
      createdAt: '',
      updatedAt: ''
    }
    notesQueryMock.activeNode = note
    const onRenameNode = vi.fn(async (): Promise<NoteRenameResult> => ({ ok: true, name: 'Keep me' }))
    const user = userEvent.setup()
    render(<HeaderNavbar notesTree={[note]} activeFilePath={note.externalPath} onRenameNode={onRenameNode} />)
    const title = screen.getByRole('textbox')

    await user.clear(title)
    await user.type(title, 'Discard me')
    await user.keyboard('{Escape}')

    expect(title).toHaveValue('note')
    expect(title).not.toHaveFocus()
    expect(onRenameNode).not.toHaveBeenCalled()

    await user.clear(title)
    await user.type(title, 'Keep me')
    await user.tab()

    expect(onRenameNode).toHaveBeenCalledExactlyOnceWith(note.id, 'Keep me')
  })

  it.each([
    ['Enter', { isComposing: true }],
    ['Enter', { keyCode: 229 }],
    ['Escape', { isComposing: true }],
    ['Escape', { keyCode: 229 }]
  ] as const)('ignores %s during IME composition (%j)', async (key, imeEvent) => {
    const note: NotesTreeNode = {
      id: '/notes/note.md',
      name: 'note',
      type: 'file',
      treePath: '/note',
      externalPath: '/notes/note.md',
      createdAt: '',
      updatedAt: ''
    }
    notesQueryMock.activeNode = note
    const onRenameNode = vi.fn(async (): Promise<NoteRenameResult> => ({ ok: true, name: '笔记' }))
    const user = userEvent.setup()
    render(<HeaderNavbar notesTree={[note]} activeFilePath={note.externalPath} onRenameNode={onRenameNode} />)
    const title = screen.getByRole('textbox')

    await user.clear(title)
    await user.type(title, 'biji')
    fireEvent.keyDown(title, { key, ...imeEvent })

    expect(title).toHaveFocus()
    expect(title).toHaveValue('biji')
    expect(onRenameNode).not.toHaveBeenCalled()

    await user.clear(title)
    await user.type(title, '笔记')
    await user.keyboard('{Enter}')

    expect(onRenameNode).toHaveBeenCalledExactlyOnceWith(note.id, '笔记')
  })

  it.each([
    ['blur', true],
    ['blur', false],
    ['Enter', true],
    ['Enter', false]
  ] as const)('awaits rename through %s (ok=%s) without extra notifications', async (trigger, ok) => {
    const note: NotesTreeNode = {
      id: '/notes/note.md',
      name: 'note',
      type: 'file',
      treePath: '/note',
      externalPath: '/notes/note.md',
      createdAt: '',
      updatedAt: ''
    }
    notesQueryMock.activeNode = note
    let finish!: (outcome: NoteRenameResult) => void
    const pending = new Promise<NoteRenameResult>((resolve) => {
      finish = resolve
    })
    const onRenameNode = vi.fn(() => pending)
    const user = userEvent.setup()
    render(<HeaderNavbar notesTree={[note]} activeFilePath={note.externalPath} onRenameNode={onRenameNode} />)
    const input = screen.getByRole('textbox')
    await user.clear(input)
    await user.type(input, 'Roadmap')
    if (trigger === 'blur') await user.tab()
    else await user.keyboard('{Enter}')
    expect(onRenameNode).toHaveBeenCalledExactlyOnceWith(note.id, 'Roadmap')
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    await act(async () => {
      finish(ok ? { ok: true, name: 'Roadmap' } : { ok: false, reason: 'exists' })
      await pending
    })
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })
})
