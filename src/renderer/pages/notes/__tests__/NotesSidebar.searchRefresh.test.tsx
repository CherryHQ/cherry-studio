import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, useState } from 'react'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import type { FileTreeProps } from '@renderer/components/FileTree'
import { useDirectoryTree } from '@renderer/hooks/useDirectoryTree'
import i18n from '@renderer/i18n/resolver'
import { projectNotesTree, sortTree } from '@renderer/services/NotesService'
import type { NotesSortType } from '@renderer/types/note'
import type { SerializedTreeNode, TreeMutationEvent, TreeMutationPushPayload } from '@shared/utils/file'

import NotesSidebar from '../NotesSidebar'

const treeIpc = vi.hoisted(() => ({
  create: vi.fn(),
  listener: undefined as ((payload: TreeMutationPushPayload) => void) | undefined
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: async (route: string, input: { rootPath: string }) => {
      if (route === 'file.tree.create') return treeIpc.create(input.rootPath)
      if (route === 'file.tree.activate') return true
      if (route === 'file.tree.dispose') return
      throw new Error(`Unexpected route ${route}`)
    },
    on: (event: string, listener: (payload: TreeMutationPushPayload) => void) => {
      if (event !== 'file.tree.mutation') throw new Error(`Unexpected event ${event}`)
      treeIpc.listener = listener
      return () => {
        treeIpc.listener = undefined
      }
    }
  }
}))

vi.mock('@renderer/components/command', () => ({
  CommandContextMenu: ({ children }: { children: ReactNode }) => children
}))

vi.mock('@renderer/components/FileTree', () => ({
  FileTree: ({ nodes, renderRowDetail, renderRowExtras, emptyState }: FileTreeProps) =>
    nodes.length ? (
      <ul aria-label="Notes">
        {nodes.map((node) => (
          <li key={node.id} aria-label={node.name}>
            <span>{node.name}</span>
            {renderRowExtras?.(node)}
            {renderRowDetail?.(node)}
          </li>
        ))}
      </ul>
    ) : (
      emptyState
    )
}))

const originalFileApi = window.api.file
const noop = () => {}
const options = { extensions: ['.md'], respectGitignore: false, includeHidden: false, withStats: true }

interface HostProps {
  rootPath: string
  starred?: boolean
  expanded?: boolean
  reversed?: boolean
  sortType?: NotesSortType
}

function SidebarHost({
  rootPath,
  starred = false,
  expanded = false,
  reversed = false,
  sortType = 'sort_a2z'
}: HostProps) {
  const { root } = useDirectoryTree(rootPath, options)
  const [locatedPath, setLocatedPath] = useState('')
  const notesTree = root ? sortTree(projectNotesTree(root, rootPath), sortType) : []
  for (const node of notesTree) {
    if (node.name === 'Orchard') node.isStarred = starred
    if (node.name === 'Inbox') node.expanded = expanded
  }

  return (
    <>
      <NotesSidebar
        notesTree={reversed ? notesTree.reverse() : notesTree}
        sortType={sortType}
        onCreateFolder={noop}
        onCreateNote={noop}
        onSelectNode={noop}
        onDeleteNode={noop}
        onRenameNode={async () => ({ ok: false, reason: 'failed' })}
        onToggleExpanded={noop}
        onToggleStar={noop}
        onMoveNode={noop}
        onSortNodes={noop}
        onUploadFiles={noop}
        onLocateNoteLine={setLocatedPath}
      />
      <output aria-label="Located note">{locatedPath}</output>
    </>
  )
}

function snapshot(path: string): SerializedTreeNode {
  const metadata = statSync(path)
  const stats = { birthtime: metadata.birthtimeMs, mtime: metadata.mtimeMs }
  if (!metadata.isDirectory()) return { kind: 'file', path, basename: basename(path), stats }
  const children = Object.fromEntries(readdirSync(path).map((name) => [name, snapshot(`${path}/${name}`)]))
  return { kind: 'directory', path, basename: basename(path), stats, children }
}

let rootPath: string
let treeId: string
let revision: number
let reads: string[]

function notePath(relative: string) {
  return `${rootPath}/${relative}`
}

function publish(...events: TreeMutationEvent[]) {
  act(() => {
    for (const event of events) {
      if (!treeIpc.listener) throw new Error('Notes directory tree is not subscribed')
      treeIpc.listener({ treeId, revision: ++revision, event })
    }
  })
}

function added(path: string, kind: 'file' | 'directory' = 'file'): TreeMutationEvent {
  return { type: 'added', kind, path, basename: basename(path), parentPath: dirname(path).replaceAll('\\', '/') }
}

function rows() {
  return screen.queryAllByRole('listitem')
}

function expectRows(...names: string[]) {
  expect(
    rows()
      .map((row) => row.getAttribute('aria-label'))
      .sort()
  ).toEqual(names.sort())
}

function input() {
  return screen.getByRole('textbox')
}

async function openSearch(user: ReturnType<typeof userEvent.setup>, keyword: string) {
  await user.click(screen.getByRole('button', { name: 'Search' }))
  await user.type(input(), keyword)
}

async function expectNoSearchReads() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350))
  })
  expect(reads).toEqual([])
}

beforeAll(async () => {
  await i18n.changeLanguage('en-US')
})

beforeEach(() => {
  rootPath = mkdtempSync(join(tmpdir(), 'notes-search-refresh-')).replaceAll('\\', '/')
  revision = 0
  let generation = 0
  reads = []
  treeIpc.create.mockImplementation((path: string) => {
    treeId = `notes-tree-${++generation}`
    revision = 0
    return { treeId, revision, snapshot: snapshot(path) }
  })
  window.api.file = {
    ...originalFileApi,
    readExternal: async (path) => {
      reads.push(path)
      return readFileSync(path, 'utf8')
    }
  }
  writeFileSync(notePath('Orchard.md'), 'cobalt survey')
  writeFileSync(notePath('Plain.md'), 'unrelated notes')
})

afterEach(async () => {
  vi.useFakeTimers()
  try {
    cleanup()
    await vi.advanceTimersByTimeAsync(10_000)
  } finally {
    vi.useRealTimers()
    window.api.file = originalFileApi
    rmSync(rootPath, { recursive: true, force: true })
  }
})

it('refreshes an unchanged query after an external rename, addition, and deletions', async ({ annotate }) => {
  const user = userEvent.setup()
  render(<SidebarHost rootPath={rootPath} />)
  await screen.findByText('Orchard')

  const queryStart = performance.now()
  await openSearch(user, 'cobalt')
  await screen.findByText('Found 1 results (Name: 0, Content: 1)')
  expectRows('Orchard')
  expect(screen.getByRole('button', { name: /cobalt survey/ })).toBeVisible()

  const initialMs = performance.now() - queryStart
  const renameStart = performance.now()
  renameSync(notePath('Orchard.md'), notePath('Meadow.md'))
  writeFileSync(notePath('Canal.md'), 'another cobalt survey')
  publish({ type: 'removed', path: notePath('Orchard.md') }, added(notePath('Meadow.md')), added(notePath('Canal.md')))
  await waitFor(() => expectRows('Canal', 'Meadow'), { timeout: 2000 })
  expect(screen.getByText('Found 2 results (Name: 0, Content: 2)')).toBeVisible()
  for (const name of ['Canal', 'Meadow']) {
    const row = within(screen.getByRole('listitem', { name }))
    expect(row.getByText('Content')).toBeVisible()
    expect(row.getByRole('button', { name: /cobalt survey/ })).toBeVisible()
  }

  const renameMs = performance.now() - renameStart
  const deleteStart = performance.now()
  unlinkSync(notePath('Meadow.md'))
  publish({ type: 'removed', path: notePath('Meadow.md') })
  await waitFor(() => expectRows('Canal'), { timeout: 2000 })
  expect(screen.getByText('Found 1 results (Name: 0, Content: 1)')).toBeVisible()

  const deleteMs = performance.now() - deleteStart
  await annotate(
    `Visible results: Orchard ${Math.round(initialMs)} ms; Canal + Meadow ${Math.round(renameMs)} ms; Canal ${Math.round(deleteMs)} ms`
  )

  unlinkSync(notePath('Canal.md'))
  publish({ type: 'removed', path: notePath('Canal.md') })
  await screen.findByText('No results')
  expectRows()
  expect(statSync(notePath('Plain.md')).isFile()).toBe(true)
  expect(input()).toHaveValue('cobalt')

  renameSync(notePath('Plain.md'), notePath('CobaltIndex.md'))
  publish({
    type: 'renamed',
    oldPath: notePath('Plain.md'),
    newPath: notePath('CobaltIndex.md'),
    basename: 'CobaltIndex.md'
  })
  await screen.findByText('Found 1 results (Name: 1, Content: 0)')
  expectRows('CobaltIndex')
  unlinkSync(notePath('CobaltIndex.md'))
  publish({ type: 'removed', path: notePath('CobaltIndex.md') })
  await screen.findByText('No results')
  expectRows()
})

it('finds and locates content at its current absolute path after a move, case change, or replacement snapshot', async () => {
  const user = userEvent.setup()
  mkdirSync(notePath('Inbox'))
  render(<SidebarHost rootPath={rootPath} />)
  await screen.findByText('Inbox')
  await openSearch(user, 'cobalt')
  await screen.findByRole('button', { name: /cobalt survey/ })

  const moved = notePath('Inbox/Orchard.md')
  renameSync(notePath('Orchard.md'), moved)
  writeFileSync(moved, 'cobalt moved')
  publish({ type: 'removed', path: notePath('Orchard.md') }, added(moved))
  await user.click(await screen.findByRole('button', { name: /cobalt moved/ }))
  expect(screen.getByRole('status', { name: 'Located note' })).toHaveTextContent(moved)

  const caseChanged = notePath('Inbox/orchard.md')
  renameSync(moved, caseChanged)
  publish({ type: 'renamed', oldPath: moved, newPath: caseChanged, basename: 'orchard.md' })
  await waitFor(() => expectRows('orchard'))
  await user.click(screen.getByRole('button', { name: /cobalt moved/ }))
  expect(screen.getByRole('status', { name: 'Located note' })).toHaveTextContent(caseChanged)

  const replacement = notePath('orchard.md')
  renameSync(caseChanged, replacement)
  writeFileSync(replacement, 'cobalt replacement')
  publish({ type: 'status', coverage: 'stale' })
  await user.click(await screen.findByRole('button', { name: /cobalt replacement/ }))
  expect(screen.getByRole('status', { name: 'Located note' })).toHaveTextContent(replacement)
  expectRows('orchard')
  expect(input()).toHaveValue('cobalt')
})

it('keeps settled results without rereading files for stat, star, expansion, reorder, sort, or empty-folder changes', async () => {
  const user = userEvent.setup()
  mkdirSync(notePath('Inbox'))
  writeFileSync(notePath('Inbox/Inside.md'), 'other notes')
  const { rerender } = render(<SidebarHost rootPath={rootPath} />)
  await screen.findByText('Orchard')
  await openSearch(user, 'cobalt')
  await screen.findByText('Found 1 results (Name: 0, Content: 1)')
  reads.length = 0

  const { birthtimeMs, mtimeMs } = statSync(notePath('Orchard.md'))
  publish({ type: 'updated', path: notePath('Orchard.md'), stats: { mtime: mtimeMs + 1000, birthtime: birthtimeMs } })
  await expectNoSearchReads()
  rerender(<SidebarHost rootPath={rootPath} starred />)
  await expectNoSearchReads()
  rerender(<SidebarHost rootPath={rootPath} starred expanded />)
  await expectNoSearchReads()
  rerender(<SidebarHost rootPath={rootPath} starred expanded reversed />)
  await expectNoSearchReads()
  rerender(<SidebarHost rootPath={rootPath} starred expanded reversed sortType="sort_z2a" />)
  await expectNoSearchReads()
  mkdirSync(notePath('Empty'))
  publish(added(notePath('Empty'), 'directory'))
  await expectNoSearchReads()
  expectRows('Orchard')
  expect(screen.getByText('Found 1 results (Name: 0, Content: 1)')).toBeVisible()
})

it('keeps regular and starred browsing, whitespace, clearing, and reopening working without inactive reads', async () => {
  const user = userEvent.setup()
  render(<SidebarHost rootPath={rootPath} starred />)
  await screen.findByText('Plain')
  expectRows('Orchard', 'Plain')
  await user.click(screen.getByRole('button', { name: 'Show favorite notes' }))
  expectRows('Orchard')
  await user.click(screen.getByRole('button', { name: 'Back' }))

  writeFileSync(notePath('Canal.md'), 'another cobalt survey')
  publish(added(notePath('Canal.md')))
  expectRows('Canal', 'Orchard', 'Plain')
  await expectNoSearchReads()

  await openSearch(user, '   ')
  unlinkSync(notePath('Plain.md'))
  publish({ type: 'removed', path: notePath('Plain.md') })
  await expectNoSearchReads()
  expectRows()
  expect(screen.queryByText('No results')).not.toBeInTheDocument()

  await user.type(input(), 'cobalt')
  await screen.findByText('Found 2 results (Name: 0, Content: 2)')
  expectRows('Canal', 'Orchard')
  await user.click(screen.getByRole('button', { name: 'Clear' }))
  expect(input()).toHaveValue('')
  expectRows()
  reads.length = 0
  await expectNoSearchReads()

  await user.type(input(), 'cobalt')
  await screen.findByText('Found 2 results (Name: 0, Content: 2)')
  await user.click(screen.getByRole('button', { name: 'Back' }))
  reads.length = 0
  unlinkSync(notePath('Orchard.md'))
  publish({ type: 'removed', path: notePath('Orchard.md') })
  expectRows('Canal')
  await expectNoSearchReads()

  await user.click(screen.getByRole('button', { name: 'Search' }))
  expect(input()).toHaveValue('cobalt')
  await screen.findByText('Found 1 results (Name: 0, Content: 1)')
  expectRows('Canal')
})
