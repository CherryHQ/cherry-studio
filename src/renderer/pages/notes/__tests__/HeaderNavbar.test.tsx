import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type HTMLAttributes, useRef } from 'react'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CommandHooks from '@renderer/hooks/command'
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
vi.mock('@renderer/hooks/command', async (importOriginal) => ({
  ...(await importOriginal<typeof CommandHooks>()),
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

import { CommandContextKeyProvider } from '@renderer/components/command/CommandContextKeyProvider'
import { CommandFocusScope } from '@renderer/components/command/CommandFocusScope'
import { CommandProvider } from '@renderer/components/command/CommandProvider'
import { useCommandHandler } from '@renderer/hooks/command'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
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

describe('HeaderNavbar menu keyboard exits', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    notesQueryMock.activeNode = undefined
  })

  async function openFonts(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: 'More' }))
    const font = screen.getByRole('menuitem', { name: 'Font settings' })
    act(() => font.focus())
    await user.keyboard('{ArrowRight}')
    expect(await screen.findByRole('menuitemradio', { name: 'Default font' })).toHaveFocus()
    return font
  }

  it.each([false, true])('dismisses both levels on Tab with directional focus (reverse=%s)', async (reverse) => {
    const user = userEvent.setup()
    render(
      <>
        <HeaderNavbar notesTree={[]} />
        <div style={{ display: 'none' }}>
          <button>Hidden after</button>
        </div>
        <button>After notes</button>
      </>
    )
    await openFonts(user)
    await user.keyboard(reverse ? '{Shift>}{Tab}{/Shift}' : '{Tab}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: reverse ? 'Show Sidebar' : 'After notes' })).toHaveFocus()
  })

  it.each([
    ['Ctrl+Tab', { ctrlKey: true }],
    ['Ctrl+Shift+Tab', { ctrlKey: true, shiftKey: true }]
  ])('lets %s reach the window shortcut dispatcher and keeps the menu open', async (_name, modifiers) => {
    const user = userEvent.setup()
    const onWindowKeyDown = vi.fn()
    render(<HeaderNavbar notesTree={[]} />)
    await openFonts(user)
    window.addEventListener('keydown', onWindowKeyDown)

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Tab', ...modifiers })
    window.removeEventListener('keydown', onWindowKeyDown)

    expect(onWindowKeyDown).toHaveBeenCalledTimes(1)
    expect(screen.getAllByRole('menu').length).toBeGreaterThan(0)
  })

  it('never lands on a Radix focus guard or the body when More is the last control and Tab is pressed', async () => {
    const user = userEvent.setup()
    render(<HeaderNavbar notesTree={[]} />)
    await user.click(screen.getByRole('button', { name: 'More' }))
    expect(document.querySelector('[data-radix-focus-guard]')).not.toBeNull()
    await user.keyboard('{Tab}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement?.hasAttribute('data-radix-focus-guard')).toBe(false)
    expect(document.activeElement?.isConnected).toBe(true)
  })

  it('does not reuse a stale Tab exit target when the menu is reopened and dismissed with Escape', async () => {
    const user = userEvent.setup()
    render(
      <>
        <HeaderNavbar notesTree={[]} />
        <button>After notes</button>
      </>
    )
    await user.click(screen.getByRole('button', { name: 'More' }))
    await user.keyboard('{Tab}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'More' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'More' })).toHaveFocus()
  })

  it('closes only the font submenu on Escape and returns focus to its trigger', async () => {
    const user = userEvent.setup()
    render(<HeaderNavbar notesTree={[]} />)
    const font = await openFonts(user)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menuitemradio', { name: 'Default font' })).not.toBeInTheDocument())
    expect(font).toHaveFocus()
    expect(screen.getByRole('menuitem', { name: 'Copy Content' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'More' })).toHaveFocus()
  })
})

describe('HeaderNavbar pointer-opened font submenu', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    notesQueryMock.activeNode = undefined
  })

  it('closes both menus with one Escape while focus is still on the Font settings row', async () => {
    const user = userEvent.setup()
    render(<HeaderNavbar notesTree={[]} />)
    await user.click(screen.getByRole('button', { name: 'More' }))
    const font = screen.getByRole('menuitem', { name: 'Font settings' })
    await user.click(font)
    expect(await screen.findByRole('menuitemradio', { name: 'Default font' })).toBeInTheDocument()
    act(() => font.focus())
    expect(font).toHaveFocus()

    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'More' })).toHaveFocus()
  })
})

describe('HeaderNavbar print shortcut in a keyboard layer', () => {
  it('prints exactly once from More without allowing unrelated commands', async () => {
    const user = userEvent.setup()
    notesQueryMock.activeNode = {
      id: 'note-1',
      name: 'note.md',
      type: 'file',
      treePath: '/note.md',
      externalPath: '/notes/note.md',
      createdAt: '',
      updatedAt: ''
    }
    vi.mocked(ipcApi.request).mockClear()
    const unrelated = vi.fn()
    function UnrelatedCommand() {
      useCommandHandler('topic.create', unrelated)
      return null
    }
    render(
      <CommandContextKeyProvider>
        <CommandProvider>
          <UnrelatedCommand />
          <HeaderNavbar notesTree={[]} getCurrentNoteContent={() => 'Note content'} />
        </CommandProvider>
      </CommandContextKeyProvider>
    )
    await user.click(screen.getByRole('button', { name: 'More' }))
    const copy = screen.getByRole('menuitem', { name: 'Copy Content' })
    act(() => copy.focus())
    await user.keyboard('{Control>}p{/Control}')
    await user.keyboard('{Control>}n{/Control}')
    expect(unrelated).not.toHaveBeenCalled()
    expect(ipcApi.request).toHaveBeenCalledExactlyOnceWith('print.print', {
      title: 'note',
      markdown: 'Note content',
      sourcePath: '/notes/note.md'
    })
  })

  it('prints exactly once while the Font settings submenu is open', async () => {
    const user = userEvent.setup()
    notesQueryMock.activeNode = {
      id: 'note-1',
      name: 'note.md',
      type: 'file',
      treePath: '/note.md',
      externalPath: '/notes/note.md',
      createdAt: '',
      updatedAt: ''
    }
    vi.mocked(ipcApi.request).mockClear()
    render(
      <CommandContextKeyProvider>
        <CommandProvider>
          <HeaderNavbar notesTree={[]} getCurrentNoteContent={() => 'Note content'} />
        </CommandProvider>
      </CommandContextKeyProvider>
    )
    await user.click(screen.getByRole('button', { name: 'More' }))
    const font = screen.getByRole('menuitem', { name: 'Font settings' })
    act(() => font.focus())
    await user.keyboard('{ArrowRight}')
    expect(await screen.findByRole('menuitemradio', { name: 'Default font' })).toHaveFocus()
    await user.keyboard('{Control>}p{/Control}')
    expect(ipcApi.request).toHaveBeenCalledExactlyOnceWith('print.print', {
      title: 'note',
      markdown: 'Note content',
      sourcePath: '/notes/note.md'
    })
  })

  it('prints exactly once from More when the Notes tab is a CommandFocusScope', async () => {
    const user = userEvent.setup()
    notesQueryMock.activeNode = {
      id: 'note-1',
      name: 'note.md',
      type: 'file',
      treePath: '/note.md',
      externalPath: '/notes/note.md',
      createdAt: '',
      updatedAt: ''
    }
    vi.mocked(ipcApi.request).mockClear()
    const unrelated = vi.fn()
    function UnrelatedCommand() {
      useCommandHandler('topic.create', unrelated)
      return null
    }
    function TabScope() {
      const rootRef = useRef<HTMLDivElement>(null)
      return (
        <div ref={rootRef}>
          <CommandFocusScope rootRef={rootRef}>
            <UnrelatedCommand />
            <HeaderNavbar notesTree={[]} getCurrentNoteContent={() => 'Note content'} />
          </CommandFocusScope>
        </div>
      )
    }
    render(
      <CommandContextKeyProvider>
        <CommandProvider>
          <TabScope />
        </CommandProvider>
      </CommandContextKeyProvider>
    )
    await user.click(screen.getByRole('button', { name: 'More' }))
    act(() => screen.getByRole('menuitem', { name: 'Copy Content' }).focus())
    await user.keyboard('{Control>}p{/Control}')
    await user.keyboard('{Control>}n{/Control}')
    expect(unrelated).not.toHaveBeenCalled()
    expect(ipcApi.request).toHaveBeenCalledExactlyOnceWith('print.print', {
      title: 'note',
      markdown: 'Note content',
      sourcePath: '/notes/note.md'
    })
  })
})
