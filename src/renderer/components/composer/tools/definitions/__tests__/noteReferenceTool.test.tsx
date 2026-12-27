import { act, render, waitFor } from '@testing-library/react'
import { flushSync } from 'react-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ComposerLayerActiveProvider } from '@renderer/components/composer/ComposerContext'
import { ComposerPanelSymbol } from '@renderer/components/composer/quickPanel'
import type { ComposerToolLauncher } from '@renderer/components/composer/toolLauncher'
import type { QuickPanelContextType } from '@renderer/components/QuickPanel'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'

const mocks = vi.hoisted(() => ({
  createTree: vi.fn(),
  disposeTree: vi.fn(),
  files: [] as ComposerAttachment[],
  open: vi.fn(),
  openRoute: vi.fn(),
  registerLaunchers: vi.fn<(launchers: ComposerToolLauncher[], footerActions?: unknown[]) => () => void>(
    () => () => undefined
  ),
  validatePath: vi.fn(),
  notesPath: '/notes',
  setFiles: vi.fn(),
  symbol: 'notes',
  updateList: vi.fn()
}))

vi.mock('@renderer/services/mainWindowNavigation', () => ({
  openRoute: (...args: unknown[]) => mocks.openRoute(...args)
}))

vi.mock('@renderer/components/QuickPanel', () => ({
  useQuickPanelSession: () => ({
    isVisible: Boolean(mocks.symbol),
    symbol: mocks.symbol,
    updateList: mocks.updateList
  })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (route: string, input: { rootPath: string; treeId: string }) => {
      if (route === 'app.get_info') return Promise.resolve({ notesPath: '/fallback' })
      if (route === 'file.validate_notes_directory') return mocks.validatePath(input)
      if (route === 'file.tree.create') return mocks.createTree(input.rootPath)
      if (route === 'file.tree.activate') return Promise.resolve(true)
      if (route === 'file.tree.dispose') return mocks.disposeTree(input.treeId)
      throw new Error(`Unexpected route ${route}`)
    },
    on: () => () => undefined
  }
}))

vi.mock('@renderer/hooks/useNotesSettings', () => ({
  useNotesSettings: () => ({ notesPath: mocks.notesPath })
}))

import { noteToComposerAttachment } from '../noteReference'
import { NoteReferenceComposerRuntime } from '../noteReferenceTool'

const t = ((key: string) => key) as any

function findCurrentNote() {
  return mocks.updateList.mock.calls.at(-1)?.[0].find((item: { label: string }) => item.label === 'Daily note')
}

function findNotesLauncher() {
  const launchers = mocks.registerLaunchers.mock.calls.at(-1)?.[0]
  return launchers?.find((launcher) => launcher.panelSymbol === ComposerPanelSymbol.Notes)
}

function openNotesMenu() {
  const quickPanel = { open: (options) => mocks.open(options) } as QuickPanelContextType
  act(() => findNotesLauncher()?.action?.({ quickPanel, source: 'root-panel' }))
}

function createRuntimeView(setFiles = mocks.setFiles) {
  return (
    <NoteReferenceComposerRuntime
      context={
        {
          actions: { setFiles },
          launcher: { registerLaunchers: mocks.registerLaunchers },
          state: { files: mocks.files },
          t
        } as any
      }
    />
  )
}

function renderRuntime() {
  return render(createRuntimeView())
}

describe('noteReferenceTool', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.files = []
    mocks.notesPath = '/notes'
    mocks.symbol = ComposerPanelSymbol.Notes
    mocks.createTree.mockImplementation(async (path: string) => {
      const basename =
        path === '/fallback' ? 'Fallback note.md' : path === '/second-notes' ? 'Other note.md' : 'Daily note.md'
      const file = { kind: 'file', path: path + '/' + basename, basename }
      return {
        treeId: path,
        revision: 0,
        snapshot: { kind: 'directory', path, basename: 'notes', children: { [basename]: file } }
      }
    })
    mocks.disposeTree.mockResolvedValue(undefined)
    mocks.validatePath.mockReset().mockResolvedValue(true)
    mocks.setFiles.mockImplementation((updater) => {
      mocks.files = typeof updater === 'function' ? updater(mocks.files) : updater
    })
  })

  it('opens notes management from the registered footer action', async () => {
    renderRuntime()
    const footerAction = mocks.registerLaunchers.mock.calls.at(-1)?.[1]?.[0] as { action: () => void }
    await act(async () => footerAction.action())
    expect(mocks.openRoute).toHaveBeenCalledWith('/app/notes')
  })

  it('adds a selected note through the existing composer attachment state', async () => {
    renderRuntime()

    openNotesMenu()

    await waitFor(() => expect(mocks.updateList.mock.calls.at(-1)?.[0][0]?.action).toBeTypeOf('function'))
    const item = mocks.updateList.mock.calls.at(-1)?.[0][0]
    void act(() => item.action?.({} as any))

    expect(mocks.files).toEqual([
      expect.objectContaining({
        name: 'Daily note.md',
        origin_name: 'Daily note.md',
        path: '/notes/Daily note.md',
        ext: '.md',
        size: 0,
        type: 'text',
        fileTokenSourceId: expect.any(String)
      })
    ])
  })

  it('adds notes to the active editor even if a hidden draft finishes loading later', async () => {
    const setDraftFiles = vi.fn()
    const pending = Promise.withResolvers<boolean>()
    mocks.validatePath.mockReturnValueOnce(pending.promise)
    render(
      <>
        <ComposerLayerActiveProvider value={false}>{createRuntimeView(setDraftFiles)}</ComposerLayerActiveProvider>
        {createRuntimeView()}
      </>
    )

    // Let any competing editor request settle before releasing the first directory check.
    await act(async () => undefined)
    await act(async () => pending.resolve(true))
    await waitFor(() => expect(findCurrentNote()?.action).toBeTypeOf('function'))
    await act(async () => findCurrentNote().action({}))

    expect(setDraftFiles).not.toHaveBeenCalled()
    expect(mocks.files).toMatchObject([{ path: '/notes/Daily note.md' }])
  })

  it('keeps the live notes tree while rechecking the same directory on reopen', async () => {
    const view = renderRuntime()
    await waitFor(() => expect(findCurrentNote()?.action).toBeTypeOf('function'))
    mocks.symbol = ''
    view.rerender(createRuntimeView())
    const recheck = Promise.withResolvers<boolean>()
    mocks.validatePath.mockReturnValueOnce(recheck.promise)
    mocks.symbol = ComposerPanelSymbol.Notes
    view.rerender(createRuntimeView())
    await waitFor(() => expect(mocks.validatePath).toHaveBeenCalledTimes(2))
    expect(findCurrentNote()?.action).toBeUndefined()
    expect(mocks.updateList.mock.calls.at(-1)?.[0]).toMatchObject([
      { disabled: true, label: 'chat.input.note_reference.loading' }
    ])
    expect(mocks.disposeTree).not.toHaveBeenCalledWith('/notes')
    expect(mocks.createTree).toHaveBeenCalledTimes(1)
    recheck.resolve(false)
    await waitFor(() => expect(mocks.updateList.mock.calls.at(-1)?.[0]).toMatchObject([{ label: 'Fallback note' }]))
    expect(mocks.disposeTree).toHaveBeenCalledWith('/notes')
  })

  it('retries a failed default directory when entering Notes from root search', async () => {
    mocks.notesPath = ''
    mocks.symbol = ComposerPanelSymbol.Root
    mocks.createTree.mockRejectedValueOnce(new Error('Directory unavailable'))
    const view = renderRuntime()
    await waitFor(() =>
      expect(findNotesLauncher()?.rootSearchItems).toMatchObject([
        { disabled: true, label: 'chat.input.note_reference.load_failed' }
      ])
    )

    openNotesMenu()
    mocks.symbol = ComposerPanelSymbol.Notes
    await act(async () => {
      // oxlint-disable-next-line @eslint-react/dom-no-flush-sync -- Commit the click before the cached path resolves.
      flushSync(() => view.rerender(createRuntimeView()))
      await new Promise(requestAnimationFrame)
    })
    await waitFor(() =>
      expect(mocks.updateList.mock.calls.at(-1)?.[0]).toMatchObject([{ label: 'Fallback note', disabled: false }])
    )
  })

  it('uses the recovered notes directory when moving from the root to the notes menu', async () => {
    mocks.symbol = ComposerPanelSymbol.Root
    mocks.validatePath.mockResolvedValueOnce(false)
    const view = renderRuntime()
    await waitFor(() =>
      expect(findNotesLauncher()?.rootSearchItems).toMatchObject([{ label: 'Fallback note', disabled: false }])
    )

    openNotesMenu()
    expect(mocks.open.mock.calls.at(-1)?.[0].list).toMatchObject([
      { disabled: true, label: 'chat.input.note_reference.loading' }
    ])
    mocks.symbol = ComposerPanelSymbol.Notes
    view.rerender(createRuntimeView())
    await waitFor(() => expect(findCurrentNote()?.action).toBeTypeOf('function'))
    await act(async () => findCurrentNote().action({}))
    expect(mocks.files).toMatchObject([{ path: '/notes/Daily note.md' }])
  })

  it('reloads root search when the configured notes directory changes', async () => {
    const nextPath = Promise.withResolvers<boolean>()
    mocks.notesPath = '/first-notes'
    mocks.symbol = ComposerPanelSymbol.Root
    mocks.validatePath.mockResolvedValueOnce(true).mockReturnValueOnce(nextPath.promise)

    const view = renderRuntime()
    await waitFor(() =>
      expect(findNotesLauncher()?.rootSearchItems).toMatchObject([{ label: 'Daily note', disabled: false }])
    )

    mocks.notesPath = '/second-notes'
    view.rerender(createRuntimeView())

    await waitFor(() => expect(mocks.validatePath).toHaveBeenCalledWith('/second-notes'))
    expect(mocks.disposeTree).toHaveBeenCalledWith('/first-notes')
    expect(findNotesLauncher()?.rootSearchItems?.some((item) => !item.disabled)).toBe(false)

    nextPath.resolve(true)
    await waitFor(() =>
      expect(findNotesLauncher()?.rootSearchItems).toMatchObject([{ label: 'Other note', disabled: false }])
    )
    await act(async () => {
      findNotesLauncher()?.rootSearchItems?.[0].action?.({} as any)
    })
    expect(mocks.files).toMatchObject([{ path: '/second-notes/Other note.md' }])
  })

  it('ignores stale root-search path resolutions', async () => {
    const firstPath = Promise.withResolvers<boolean>()
    const secondPath = Promise.withResolvers<boolean>()
    mocks.symbol = ComposerPanelSymbol.Root
    mocks.validatePath.mockReturnValueOnce(firstPath.promise).mockReturnValueOnce(secondPath.promise)

    const view = renderRuntime()
    await waitFor(() => expect(mocks.validatePath).toHaveBeenCalledWith('/notes'))

    mocks.notesPath = '/latest-notes'
    view.rerender(createRuntimeView())
    await waitFor(() => expect(mocks.validatePath).toHaveBeenCalledWith('/latest-notes'))

    secondPath.resolve(true)
    await waitFor(() => expect(mocks.createTree).toHaveBeenCalledWith('/latest-notes'))

    firstPath.resolve(true)
    await act(async () => undefined)
    expect(mocks.createTree).not.toHaveBeenCalledWith('/notes')
    expect(mocks.disposeTree).not.toHaveBeenCalledWith('/latest-notes')
  })

  it('does not add a note that is already attached', async () => {
    const selectedNote = { externalPath: '/notes/Daily note.md', name: 'Daily note' }
    mocks.files = [noteToComposerAttachment(selectedNote)]
    renderRuntime()

    openNotesMenu()

    await waitFor(() => {
      const item = mocks.updateList.mock.calls.at(-1)?.[0][0]
      expect(item).toMatchObject({ isSelected: true, disabled: true })
    })
  })
})
