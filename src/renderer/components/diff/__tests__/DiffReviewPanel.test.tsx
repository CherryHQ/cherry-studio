import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { type ReactNode, useSyncExternalStore } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import type { DiffFileSummary, DiffScopeDescriptor } from '@cherrystudio/protocol/ui/diff'
import type * as CherryUi from '@cherrystudio/ui'
import { type PluginUiHostBridge, PluginUiHostProvider } from '@renderer/hooks/plugins/pluginScope'
import en from '@renderer/i18n/locales/en-us.json'
import { DiffFileCache } from '@renderer/services/agentDiff'
import { attachPluginI18nBridge, UiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { agentDiffSourcePoint, type AgentDiffSourceContribution } from '@renderer/utils/agentPluginSlots'
import { defineUiPlugin } from '@renderer/utils/pluginUi'
import { DefaultRendererPersistCache } from '@shared/data/cache/cacheSchemas'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'

import DiffReviewPanel from '../DiffReviewPanel'
import type { StyledDiffViewProps } from '../StyledDiffView'

const persistState = vi.hoisted(() => {
  const store = new Map<string, unknown>()
  const listeners = new Set<() => void>()
  return {
    get<T>(key: string, fallback: T): T {
      return (store.has(key) ? store.get(key) : fallback) as T
    },
    set<T>(key: string, next: T | ((prev: T) => T), fallback: T) {
      const prev = this.get(key, fallback)
      const value = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
      store.set(key, value)
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    reset() {
      store.clear()
      for (const listener of listeners) listener()
    }
  }
})

const prefState = vi.hoisted(() => {
  const store = new Map<string, unknown>()
  const listeners = new Set<() => void>()
  let version = 0
  return {
    get(key: string) {
      return store.get(key)
    },
    has(key: string) {
      return store.has(key)
    },
    set(key: string, value: unknown) {
      store.set(key, value)
      version += 1
      for (const listener of listeners) listener()
    },
    version() {
      return version
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    reset() {
      store.clear()
      version += 1
      for (const listener of listeners) listener()
    }
  }
})

vi.mock('@data/hooks/useCache', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    usePersistCache: <K extends keyof typeof DefaultRendererPersistCache>(key: K) => {
      const fallback = DefaultRendererPersistCache[key]
      const value = useSyncExternalStore(
        (cb) => persistState.subscribe(cb),
        () => persistState.get(key, fallback)
      )
      const setter = (next: unknown) => persistState.set(key, next as never, fallback)
      return [value, setter] as const
    }
  }
})

vi.mock('@data/hooks/usePreference', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    useMultiplePreferences: <T extends Record<string, string>>(keys: T) => {
      useSyncExternalStore(
        (cb) => prefState.subscribe(cb),
        () => prefState.version()
      )
      const values = {} as Record<string, unknown>
      for (const [alias, prefKey] of Object.entries(keys)) {
        values[alias] = prefState.has(prefKey) ? prefState.get(prefKey) : getDefaultValue(prefKey as never)
      }
      const setValues = async (patch: Record<string, unknown>) => {
        for (const [alias, value] of Object.entries(patch)) {
          const prefKey = keys[alias]
          if (prefKey && value !== undefined) prefState.set(prefKey, value)
        }
      }
      return [values, setValues] as const
    }
  }
})

const capturedDiffViews: StyledDiffViewProps[] = []

// FileTree virtualization needs a sized scroll viewport; render its flat list directly in jsdom.
vi.mock('@renderer/components/VirtualList', async () => {
  const React = await import('react')
  return {
    DynamicVirtualList: ({
      list,
      children
    }: {
      list: readonly unknown[]
      children: (item: unknown, index: number) => ReactNode
    }) =>
      React.createElement(
        'div',
        null,
        list.map((item, index) => React.createElement(React.Fragment, { key: index }, children(item, index)))
      )
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => (key === 'agent.diff.loading' ? en[key] : key) })
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryUi>())

vi.mock('../StyledDiffView', () => ({
  StyledDiffView: (props: StyledDiffViewProps) => {
    capturedDiffViews.push(props)
    const filePath = props.source.kind === 'file-diff' ? props.source.fileDiff.name : props.source.filePath
    const body =
      props.source.kind === 'patch'
        ? props.source.patch
        : props.source.kind === 'contents'
          ? `contents:${props.source.oldContents}=>${props.source.newContents}`
          : props.source.kind === 'hunks'
            ? props.source.hunks.map((h) => `${h.oldString ?? ''}->${h.newString ?? ''}`).join('|')
            : props.source.fileDiff.name
    return (
      <div
        data-testid="styled-diff-view"
        data-kind={props.source.kind}
        data-file={filePath}
        data-style={props.diffStyle}
        data-overflow={props.overflow}
        data-expand-unchanged={String(Boolean(props.expandUnchanged))}>
        <span>{body || props.emptyMessage}</span>
        {props.onLineComment ? (
          <button
            type="button"
            onClick={() =>
              props.onLineComment?.({
                coordinateSpace: 'file',
                side: 'additions',
                startLine: 1,
                endLine: 1,
                lines: 'added line',
                comment: 'Looks good'
              })
            }>
            Trigger line comment
          </button>
        ) : null}
        {props.loadDiffFiles ? (
          <button
            type="button"
            onClick={() => {
              void props.loadDiffFiles?.({} as never)
            }}>
            Trigger load full contents
          </button>
        ) : null}
      </div>
    )
  }
}))

const baseSessionScope: AgentSessionScope = {
  sessionId: 'session-1',
  workspaceId: 'ws-1',
  workspacePath: '/repo',
  isStreaming: false
}

beforeEach(() => {
  persistState.reset()
  prefState.reset()
})

function makeTurnBuiltInSource(firstPath = 'src/a.ts'): AgentDiffSourceContribution {
  return {
    id: 'host.session-turns',
    order: 100,
    listScopes: () => [
      { id: 'session:all', kind: 'turn', group: 'session', label: 'All session changes', badge: '+2 -1' },
      { id: 'turn:m1', kind: 'turn', group: 'session', label: 'Turn 1 (1)' }
    ],
    listFiles: async (_ctx, scopeId) => {
      if (scopeId === 'tool-call:tc-9') {
        return [
          { path: 'tool.ts', previousPath: null, kind: 'modified', additions: 1, deletions: 1, binary: false },
          { path: 'src/tool.ts', previousPath: null, kind: 'added', additions: 3, deletions: 0, binary: false }
        ]
      }
      return [
        { path: firstPath, previousPath: null, kind: 'modified', additions: 2, deletions: 1, binary: false },
        { path: 'src/deleted.ts', previousPath: null, kind: 'deleted', additions: 0, deletions: 4, binary: false }
      ]
    },
    loadFileDiff: async (_ctx, scopeId, file) => ({
      format: 'hunks',
      path: file.path,
      previousPath: file.previousPath,
      kind: file.kind,
      binary: false,
      hunks: [{ oldString: `old:${scopeId}`, newString: `new:${file.path}` }],
      truncated: false
    })
  }
}

function registerWorkspaceSource(
  listScopes: AgentDiffSourceContribution['listScopes'],
  listFiles = makeTurnBuiltInSource().listFiles
) {
  const registry = new UiPluginRegistry()
  registry.registerPlugin(
    defineUiPlugin({
      id: 'plugin.workspace',
      setup(ctx) {
        ctx.contribute(agentDiffSourcePoint, {
          ...makeTurnBuiltInSource(),
          id: 'workspace.changes',
          order: 10,
          listScopes,
          listFiles
        })
      }
    })
  )
  return registry
}

const workspaceScopes = [{ id: 'vcs:working', kind: 'workspace', group: 'workspace', label: 'Working tree' }] as const
const workspaceTarget = {
  seq: 1,
  target: { kind: 'scope', scopeId: 'vcs:working', filePath: 'src/deleted.ts' }
} as const

const savedFiles = ['src/a.ts', 'src/mcv-saved-b.txt'].map((path) => ({
  path,
  previousPath: null,
  kind: 'modified' as const,
  additions: 1,
  deletions: 1,
  binary: false
}))
const workspaceFiles = [...savedFiles, { ...savedFiles[0], path: 'src/slow-workspace.txt' }]
const directTarget = { ...workspaceTarget.target, filePath: 'src/slow-workspace.txt' }

function makeReviewPanel(workspace: Pick<AgentDiffSourceContribution, 'listScopes' | 'listFiles'>) {
  const registry = new UiPluginRegistry()
  const source = { ...makeTurnBuiltInSource(), listFiles: async () => savedFiles }
  registry.registerPlugin(
    defineUiPlugin({
      id: 'plugin.git',
      setup(ctx) {
        ctx.contribute(agentDiffSourcePoint, { ...source, id: 'git', order: 10, ...workspace })
      }
    })
  )
  const panel = (seq?: number) => (
    <DiffReviewPanel
      active
      scope={baseSessionScope}
      builtInSource={source}
      registry={registry}
      targetRequest={seq === undefined ? undefined : { seq, target: directTarget }}
    />
  )
  return { registry, panel }
}

function sectionFor(path: string) {
  return screen.getAllByTestId('diff-file-section').find((section) => section.getAttribute('data-file') === path)
}

function diffViewFor(path: string) {
  return screen.getAllByTestId('styled-diff-view').find((view) => view.getAttribute('data-file') === path)
}

function expectSelection(scopeId: string, path: string) {
  expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent(
    scopeId === 'session:all' ? 'All session changes' : 'Working tree'
  )
  expect(screen.getByRole('treeitem', { selected: true })).toHaveAttribute('title', path)
  const section = sectionFor(path)
  expect(section).toBeDefined()
  expect(within(section!).getByText(path)).toBeInTheDocument()
  expect(within(section!).getByTestId('styled-diff-view')).toHaveTextContent(`old:${scopeId}->new:${path}`)
}

async function selectSubmenuRadioItem(
  user: ReturnType<typeof userEvent.setup>,
  triggerTestId: string,
  name: string | RegExp
) {
  await user.click(screen.getByTestId(triggerTestId))
  const item = await screen.findByRole('menuitemradio', { name })
  item.focus()
  await user.keyboard('{Enter}')
}

describe('DiffReviewPanel direct file requests', () => {
  it('keeps a manual file selection when the requested scope arrives and accepts a newer request', async () => {
    const user = userEvent.setup()
    const slow = Promise.withResolvers<readonly DiffScopeDescriptor[]>()
    const { panel } = makeReviewPanel({ listScopes: () => slow.promise, listFiles: async () => workspaceFiles })
    const { rerender } = render(panel())
    expect(await screen.findByTestId('styled-diff-view')).toHaveTextContent('old:session:all->new:src/a.ts')
    rerender(panel(1))
    await user.click(screen.getByRole('treeitem', { name: /mcv-saved-b/ }))
    expectSelection('session:all', 'src/mcv-saved-b.txt')
    await act(async () => slow.resolve(workspaceScopes))
    expectSelection('session:all', 'src/mcv-saved-b.txt')
    await user.click(screen.getByTestId('diff-scope-picker'))
    expect(await screen.findByRole('menuitemradio', { name: 'Working tree' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    rerender(panel(2))
    await waitFor(() => expectSelection('vcs:working', directTarget.filePath))
  })

  it('opens the late requested file without manual input and keeps it when a higher priority source arrives', async () => {
    const user = userEvent.setup()
    const slow = Promise.withResolvers<readonly DiffScopeDescriptor[]>()
    const sibling = Promise.withResolvers<readonly DiffScopeDescriptor[]>()
    const { panel, registry } = makeReviewPanel({
      listScopes: () => slow.promise,
      listFiles: async () => workspaceFiles
    })
    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.sibling',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, {
            ...makeTurnBuiltInSource(),
            id: 'sibling',
            order: 1,
            listScopes: () => sibling.promise
          })
        }
      })
    )
    const { rerender } = render(panel())
    expect(await screen.findByTestId('styled-diff-view')).toHaveTextContent('old:session:all->new:src/a.ts')
    rerender(panel(1))
    await act(async () => slow.resolve(workspaceScopes))
    expectSelection('vcs:working', directTarget.filePath)
    await act(async () => sibling.resolve([{ ...workspaceScopes[0], id: 'other', label: 'Other changes' }]))
    expectSelection('vcs:working', directTarget.filePath)
    await user.click(screen.getByTestId('diff-scope-picker'))
    expect(await screen.findByRole('menuitemradio', { name: 'Other changes' })).toBeInTheDocument()
  })

  it('updates the working tree without replacing a file picked while the requested file list loads', async () => {
    const user = userEvent.setup()
    const slow = Promise.withResolvers<typeof workspaceFiles>()
    const listFiles = vi.fn().mockResolvedValueOnce(savedFiles).mockReturnValue(slow.promise)
    const { panel } = makeReviewPanel({ listScopes: () => workspaceScopes, listFiles })
    const { rerender } = render(panel())
    expect(await screen.findByTestId('styled-diff-view')).toHaveTextContent('old:vcs:working->new:src/a.ts')
    rerender(panel(1))
    await waitFor(() => expect(listFiles).toHaveBeenCalledTimes(2))
    await user.click(screen.getByRole('treeitem', { name: /mcv-saved-b/ }))
    await act(async () => slow.resolve(workspaceFiles))
    expect(screen.getByRole('treeitem', { name: /slow-workspace/ })).toBeInTheDocument()
    expectSelection('vcs:working', 'src/mcv-saved-b.txt')
  })

  it('dismisses a failed target on manual file selection and keeps the file after refresh', async () => {
    const user = userEvent.setup()
    let failed = true
    const { panel } = makeReviewPanel({
      listScopes: async () => {
        if (failed) throw new Error('transient failure')
        return workspaceScopes
      },
      listFiles: async () => workspaceFiles
    })
    render(panel(1))
    expect(await screen.findByTestId('diff-scope-unavailable-notice')).toBeInTheDocument()
    await user.click(await screen.findByRole('treeitem', { name: /mcv-saved-b/ }))
    expect(screen.queryByTestId('diff-scope-unavailable-notice')).not.toBeInTheDocument()
    failed = false
    await user.click(screen.getByRole('button', { name: 'agent.diff.refresh' }))
    expectSelection('session:all', 'src/mcv-saved-b.txt')
    await user.click(screen.getByTestId('diff-scope-picker'))
    expect(await screen.findByRole('menuitemradio', { name: 'Working tree' })).toBeInTheDocument()
  })
})

describe('DiffReviewPanel', () => {
  it.each(['cold', 'already open'])(
    'shows only the requested file while its source is pending (%s)',
    async (initial) => {
      vi.useFakeTimers()
      try {
        const source = makeTurnBuiltInSource('mcv-saved-a.txt')
        const listFiles = vi.spyOn(source, 'listFiles')
        const loadDiff = vi.spyOn(source, 'loadFileDiff')
        const filePath = 'slow-workspace.txt'
        const request = { seq: 1, target: { kind: 'scope', scopeId: 'vcs:working', filePath } } as const
        const filesReady = Promise.withResolvers<void>()
        const registry = registerWorkspaceSource(
          () => new Promise<typeof workspaceScopes>((resolve) => setTimeout(() => resolve(workspaceScopes), 7000)),
          async () => {
            await filesReady.promise
            return [
              { path: 'other.txt', previousPath: null, kind: 'added', additions: 1, deletions: 0, binary: false },
              { path: filePath, previousPath: null, kind: 'modified', additions: 2, deletions: 1, binary: false }
            ]
          }
        )
        const panel = (targetRequest?: typeof request) => (
          <DiffReviewPanel
            active
            scope={baseSessionScope}
            builtInSource={source}
            registry={registry}
            targetRequest={targetRequest}
          />
        )
        capturedDiffViews.length = 0
        const { rerender } = render(panel(initial === 'cold' ? request : undefined))
        if (initial === 'already open') {
          await act(() => vi.advanceTimersByTimeAsync(200))
          expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('old:session:all->new:mcv-saved-a.txt')
          listFiles.mockClear()
          loadDiff.mockClear()
          capturedDiffViews.length = 0
          rerender(panel(request))
        }

        let elapsed = 0
        for (const time of [0, 200, 4000, 6000, 7000]) {
          await act(() => vi.advanceTimersByTimeAsync(time - elapsed))
          elapsed = time
          const status = screen.queryByRole('status')?.textContent ?? ''
          expect.soft(status, `${time}ms`).toContain('Loading changes...')
          expect.soft(status, `${time}ms`).toContain(filePath)
          expect.soft(screen.queryByTestId('styled-diff-view'), `${time}ms`).toBeNull()
          expect.soft(capturedDiffViews, `${time}ms`).toHaveLength(0)
          if (initial === 'already open' && time < 7000) {
            const selected = screen.getByRole('treeitem', { selected: true })
            expect(selected).toHaveTextContent('mcv-saved-a.txt')
          }
          expect.soft(screen.queryByTestId('diff-scope-unavailable-notice'), `${time}ms`).toBeNull()
        }
        expect.soft(listFiles).not.toHaveBeenCalled()
        expect.soft(loadDiff).not.toHaveBeenCalled()
        expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Working tree')
        expect(screen.queryByRole('tree')).not.toBeInTheDocument()
        await act(async () => filesReady.resolve())
        expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('old:vcs:working->new:slow-workspace.txt')
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('keeps manual choices through recovery and a later same-scope file refresh', async () => {
    const user = userEvent.setup()
    const slow = Promise.withResolvers<typeof workspaceFiles>()
    const listFiles = vi.fn().mockResolvedValueOnce(workspaceFiles).mockReturnValue(slow.promise)
    const { panel } = makeReviewPanel({
      listScopes: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(workspaceScopes),
      listFiles
    })
    const { rerender } = render(panel(1))
    await screen.findByTestId('diff-scope-unavailable-notice')
    await user.click(await screen.findByRole('treeitem', { name: /mcv-saved-b/ }))
    await user.click(screen.getByRole('button', { name: 'agent.diff.refresh' }))
    await user.click(screen.getByTestId('diff-scope-picker'))
    await screen.findByRole('menuitemradio', { name: 'Working tree' })
    await user.keyboard('{Escape}')
    expectSelection('session:all', 'src/mcv-saved-b.txt')
    expect(screen.queryByTestId('diff-scope-unavailable-notice')).not.toBeInTheDocument()

    rerender(panel(2))
    await waitFor(() => expectSelection('vcs:working', directTarget.filePath))
    rerender(panel(3))
    await waitFor(() => expect(listFiles).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('status')).toHaveTextContent(directTarget.filePath)
    expect(screen.queryByTestId('styled-diff-view')).not.toBeInTheDocument()
    await user.click(screen.getByRole('treeitem', { name: /mcv-saved-b/ }))
    await act(async () => slow.resolve(workspaceFiles))
    expectSelection('vcs:working', 'src/mcv-saved-b.txt')
  })

  it('keeps the reviewed turn and file when a higher priority targeted source arrives after manual selection', async () => {
    const user = userEvent.setup()
    const slow = Promise.withResolvers<readonly DiffScopeDescriptor[]>()
    const registry = registerWorkspaceSource(() => slow.promise)
    const source = makeTurnBuiltInSource()
    const listFiles = vi.spyOn(source, 'listFiles')
    const loadDiff = vi.spyOn(source, 'loadFileDiff')
    render(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={source}
        registry={registry}
        targetRequest={workspaceTarget}
      />
    )
    expect(await screen.findByTestId('diff-scope-picker')).not.toHaveTextContent('All session changes')
    expect(screen.getByRole('status')).toHaveTextContent('src/deleted.ts')
    expect(screen.queryByTestId('diff-scope-unavailable-notice')).not.toBeInTheDocument()
    await user.click(screen.getByTestId('diff-scope-picker'))
    await selectSubmenuRadioItem(user, 'diff-scope-turns-trigger', /Turn 1/)
    await waitFor(() => expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('old:turn:m1->new:src/a.ts'))
    listFiles.mockClear()
    loadDiff.mockClear()
    await act(async () => slow.resolve(workspaceScopes))
    expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Turn 1')
    expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('old:turn:m1->new:src/a.ts')
    expect(listFiles).not.toHaveBeenCalled()
    expect(loadDiff).not.toHaveBeenCalled()
    await user.click(screen.getByTestId('diff-scope-picker'))
    const items = await screen.findAllByRole('menuitemradio')
    expect(items[0]).toHaveTextContent('Working tree')
    expect(items[1]).toHaveTextContent('All session changes')
    expect(items[2]).toHaveTextContent('agent.diff.scope_latest_turn')
    await user.click(screen.getByTestId('diff-scope-turns-trigger'))
    expect(await screen.findByRole('menuitemradio', { name: /Turn 1/ })).toBeInTheDocument()
  })

  it('groups turn and commit scopes into nested submenus and keeps the latest-turn shortcut', async () => {
    const user = userEvent.setup()
    const base = makeTurnBuiltInSource()
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.git',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, {
            ...base,
            id: 'git',
            order: 10,
            listScopes: () => [
              { id: 'vcs:working', kind: 'workspace', group: 'workspace', label: 'Working tree' },
              { id: 'vcs:turn:m2', kind: 'turn', group: 'history', label: 'Git · Turn 2' },
              { id: 'vcs:commit:abc1234', kind: 'snapshot', group: 'history', label: 'Git · abc1234 Fix' }
            ]
          })
        }
      })
    )
    render(<DiffReviewPanel active scope={baseSessionScope} builtInSource={base} registry={registry} />)

    expect(await screen.findByTestId('diff-scope-picker')).toBeInTheDocument()

    await user.click(screen.getByTestId('diff-scope-picker'))
    expect(screen.queryByRole('menuitemradio', { name: 'Git · Turn 2' })).toBeNull()
    expect(screen.queryByRole('menuitemradio', { name: 'Git · abc1234 Fix' })).toBeNull()
    expect(screen.getByTestId('diff-scope-latest-turn')).toHaveTextContent('agent.diff.scope_latest_turn')

    await selectSubmenuRadioItem(user, 'diff-scope-commits-trigger', 'Git · abc1234 Fix')
    await waitFor(() =>
      expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('old:vcs:commit:abc1234->new:src/a.ts')
    )

    await user.click(screen.getByTestId('diff-scope-picker'))
    await user.click(screen.getByTestId('diff-scope-turns-trigger'))
    expect(await screen.findByRole('menuitemradio', { name: 'Git · Turn 2' })).toBeInTheDocument()
    expect(screen.getByRole('menuitemradio', { name: 'Turn 1 (1)' })).toBeInTheDocument()
    const turnItem = screen.getByRole('menuitemradio', { name: 'Git · Turn 2' })
    turnItem.focus()
    await user.keyboard('{Enter}')
    await waitFor(() =>
      expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('old:vcs:turn:m2->new:src/a.ts')
    )
  })

  it('shares pending reads, bounds retained contents and rejects a stale version after replacement', async () => {
    type Contents = { oldContents: string; newContents: string }
    const cache = new DiffFileCache<Contents | null>(540)
    const a = {},
      b = {},
      c = {}
    const first = Promise.withResolvers<Contents>()
    const read = vi.fn(() => first.promise)
    const stale = cache.load('a', a, read)
    expect(cache.load('a', a, read)).toBe(stale)
    await Promise.resolve()
    expect(read).toHaveBeenCalledTimes(1)
    const value = { oldContents: 'ab', newContents: 'cd' }
    await cache.load('a', b, async () => value)
    first.resolve({ oldContents: 'ef', newContents: 'gh' })
    await expect(stale).rejects.toThrow()
    await cache.load('b', b, async () => value)
    expect(cache.get('a', b)).toBe(value)
    await cache.load('c', c, async () => value)
    expect(cache.get('b', b)).toBeUndefined()
    expect(cache.get('a', b)).toBe(value)
    cache.clear()
    expect(cache.get('a', b)).toBeUndefined()
    await cache.load('a', a, async () => null)
    expect(await cache.load('a', a, async () => value)).toBe(value)
  })

  it('reuses a recorded preview after A → B → A', async () => {
    const registry = new UiPluginRegistry()
    const source = makeTurnBuiltInSource()
    const read = vi.spyOn(source, 'loadFileDiff')
    render(<DiffReviewPanel active scope={baseSessionScope} builtInSource={source} registry={registry} />)
    await screen.findByTestId('styled-diff-view')
    fireEvent.click(screen.getByRole('treeitem', { name: /deleted\.ts/ }))
    await waitFor(() => expect(diffViewFor('src/deleted.ts')).toBeDefined())
    fireEvent.click(screen.getByRole('treeitem', { name: /a\.ts/ }))
    await waitFor(() => expect(diffViewFor('src/a.ts')).toHaveAttribute('data-file', 'src/a.ts'))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('selects the last file at the bottom even when its section is shorter than the viewport', async () => {
    render(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={makeTurnBuiltInSource()}
        registry={new UiPluginRegistry()}
      />
    )
    await screen.findByTestId('styled-diff-view')
    const viewport = document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    expect(viewport).not.toBeNull()
    Object.defineProperties(viewport!, {
      clientHeight: { configurable: true, value: 600 },
      scrollHeight: { configurable: true, value: 1000 },
      scrollTop: { configurable: true, writable: true, value: 400 }
    })
    act(() => {
      viewport!.dispatchEvent(new Event('scroll'))
    })
    await waitFor(() =>
      expect(screen.getByRole('treeitem', { selected: true })).toHaveAttribute('title', 'src/deleted.ts')
    )
  })

  it('keeps cached diffs when a new source projection republishes unchanged files', async () => {
    const files = [
      { path: 'src/a.ts', previousPath: null, kind: 'modified' as const, additions: 1, deletions: 0, binary: false },
      { path: 'src/b.ts', previousPath: null, kind: 'modified' as const, additions: 1, deletions: 0, binary: false }
    ]
    const versions: Record<string, object> = { 'src/a.ts': { version: 1 }, 'src/b.ts': { version: 1 } }
    const loadFileDiff = vi.fn<AgentDiffSourceContribution['loadFileDiff']>(async (_ctx, scopeId, file) => ({
      format: 'hunks',
      path: file.path,
      previousPath: null,
      kind: file.kind,
      binary: false,
      hunks: [{ oldString: `old:${file.path}`, newString: `new:${scopeId}:${file.path}` }],
      truncated: false
    }))
    const makeSource = () => ({
      ...makeTurnBuiltInSource(),
      listFiles: async () => files,
      contextVersion: (path: string) => versions[path],
      loadFileDiff
    })
    const panel = (source: ReturnType<typeof makeSource>) => (
      <DiffReviewPanel active scope={baseSessionScope} builtInSource={source} registry={new UiPluginRegistry()} />
    )
    const { rerender } = render(panel(makeSource()))
    expect(await screen.findByTestId('styled-diff-view')).toHaveTextContent('old:src/a.ts->new:session:all:src/a.ts')
    fireEvent.click(screen.getByRole('treeitem', { name: /b\.ts/ }))
    await waitFor(() => expect(diffViewFor('src/b.ts')).toBeDefined())
    expect(loadFileDiff).toHaveBeenCalledTimes(2)

    // A new projection with unchanged file versions must not refetch either section.
    rerender(panel(makeSource()))
    await waitFor(() => expect(screen.getByRole('treeitem', { name: /b\.ts/ })).toBeInTheDocument())
    await act(async () => {
      await Promise.resolve()
    })
    expect(loadFileDiff).toHaveBeenCalledTimes(2)

    // Only the file whose version changed refetches.
    versions['src/a.ts'] = { version: 2 }
    rerender(panel(makeSource()))
    await waitFor(() => expect(loadFileDiff).toHaveBeenCalledTimes(3))
    expect(loadFileDiff.mock.calls.at(-1)?.[2]).toMatchObject({ path: 'src/a.ts' })
    expect(within(sectionFor('src/b.ts')!).getByTestId('styled-diff-view')).toHaveTextContent(
      'old:src/b.ts->new:session:all:src/b.ts'
    )
  })

  it('renders every file in one list and fetches a diff lazily once its section nears the viewport', async () => {
    const observers: Array<{ callback: IntersectionObserverCallback; elements: Set<Element> }> = []
    class FakeIntersectionObserver implements IntersectionObserver {
      readonly root = null
      readonly rootMargin = ''
      readonly scrollMargin = ''
      readonly thresholds = []
      private readonly entry: { callback: IntersectionObserverCallback; elements: Set<Element> }
      constructor(callback: IntersectionObserverCallback) {
        this.entry = { callback, elements: new Set() }
        observers.push(this.entry)
      }
      observe(element: Element) {
        this.entry.elements.add(element)
      }
      unobserve(element: Element) {
        this.entry.elements.delete(element)
      }
      disconnect() {
        this.entry.elements.clear()
      }
      takeRecords(): IntersectionObserverEntry[] {
        return []
      }
    }
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
    try {
      const source = makeTurnBuiltInSource()
      const loadDiff = vi.spyOn(source, 'loadFileDiff')
      render(
        <DiffReviewPanel active scope={baseSessionScope} builtInSource={source} registry={new UiPluginRegistry()} />
      )

      expect(await screen.findByTestId('styled-diff-view')).toHaveTextContent('old:session:all->new:src/a.ts')
      const deletedSection = sectionFor('src/deleted.ts')
      expect(deletedSection).toBeDefined()
      expect(within(deletedSection!).queryByTestId('styled-diff-view')).toBeNull()
      expect(loadDiff).toHaveBeenCalledTimes(1)

      await act(async () => {
        for (const entry of observers) {
          if (!entry.elements.has(deletedSection!)) continue
          entry.callback(
            [{ isIntersecting: true, target: deletedSection } as unknown as IntersectionObserverEntry],
            {} as IntersectionObserver
          )
        }
      })

      await waitFor(() =>
        expect(within(sectionFor('src/deleted.ts')!).getByTestId('styled-diff-view')).toHaveTextContent(
          'old:session:all->new:src/deleted.ts'
        )
      )
      expect(loadDiff).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('scrolls the clicked tree file section into view in the shared list', async () => {
    const scrollIntoView = vi.fn()
    const originalScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoView
    try {
      render(
        <DiffReviewPanel
          active
          scope={baseSessionScope}
          builtInSource={makeTurnBuiltInSource()}
          registry={new UiPluginRegistry()}
        />
      )
      await screen.findByTestId('styled-diff-view')
      fireEvent.click(screen.getByRole('treeitem', { name: /deleted\.ts/ }))
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalled())
      expect(scrollIntoView.mock.instances[0]).toBe(sectionFor('src/deleted.ts'))
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView
    }
  })

  it('delays the skeleton and keeps the current preview on refresh without reprobing unrelated sources', async () => {
    vi.useFakeTimers()
    try {
      const listScopes = vi.fn().mockResolvedValue([])
      const registry = registerWorkspaceSource(listScopes)
      const original = makeTurnBuiltInSource()
      const files = await original.listFiles({ scope: baseSessionScope }, 'session:all')
      const source = { ...original, listFiles: async () => files }
      const first = Promise.withResolvers<void>()
      const refresh = Promise.withResolvers<void>()
      const load = source.loadFileDiff
      const loadFileDiff = vi
        .fn<typeof load>()
        .mockImplementationOnce(async (...args) => {
          await first.promise
          return load(...args)
        })
        .mockImplementation(async (...args) => {
          await refresh.promise
          return load(...args)
        })
      const panel = () => (
        <DiffReviewPanel
          active
          scope={baseSessionScope}
          builtInSource={{ ...source, loadFileDiff }}
          registry={registry}
        />
      )
      const { rerender } = render(panel())
      await act(() => vi.advanceTimersByTimeAsync(0))
      await act(() => vi.advanceTimersByTimeAsync(140))
      expect(screen.queryByTestId('diff-skeleton')).toBeNull()
      await act(() => vi.advanceTimersByTimeAsync(20))
      expect(screen.getByTestId('diff-skeleton')).toBeVisible()
      expect(screen.getByText('src/a.ts')).toBeVisible()
      await act(async () => first.resolve())
      expect(screen.getByTestId('styled-diff-view')).toBeVisible()
      rerender(panel())
      await act(() => vi.advanceTimersByTimeAsync(300))
      expect(listScopes).toHaveBeenCalledTimes(1)
      expect(loadFileDiff).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByRole('button', { name: 'agent.diff.refresh' }))
      await act(() => vi.advanceTimersByTimeAsync(300))
      expect(loadFileDiff).toHaveBeenCalledTimes(2)
      expect(screen.queryByTestId('diff-skeleton')).toBeNull()
      expect(screen.getByTestId('styled-diff-view')).toBeVisible()
      await act(async () => refresh.resolve())
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps fast asynchronous source priority and retains its selection during a same-session refresh only', async () => {
    vi.useFakeTimers()
    try {
      const slow = Promise.withResolvers<readonly DiffScopeDescriptor[]>()
      let refresh = false
      const registry = registerWorkspaceSource(() =>
        refresh
          ? slow.promise
          : new Promise<typeof workspaceScopes>((resolve) => setTimeout(() => resolve(workspaceScopes), 30))
      )
      const local = makeTurnBuiltInSource()
      const listFiles = vi.spyOn(local, 'listFiles')
      const panel = (source: AgentDiffSourceContribution, scope = baseSessionScope) => (
        <DiffReviewPanel active scope={scope} builtInSource={source} registry={registry} />
      )
      const { rerender } = render(panel(local))
      await act(() => vi.advanceTimersByTimeAsync(30))
      expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Working tree')
      expect(listFiles).not.toHaveBeenCalled()
      refresh = true
      rerender(panel(makeTurnBuiltInSource()))
      await act(() => vi.advanceTimersByTimeAsync(250))
      expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Working tree')
      rerender(panel(makeTurnBuiltInSource(), { ...baseSessionScope, sessionId: 'session-2' }))
      await act(() => vi.advanceTimersByTimeAsync(250))
      expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('All session changes')
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a superseded request and waits for the current target', async () => {
    const old = Promise.withResolvers<readonly DiffScopeDescriptor[]>()
    const current = Promise.withResolvers<readonly DiffScopeDescriptor[]>()
    const registry = registerWorkspaceSource(({ scope }) => (scope.isStreaming ? old.promise : current.promise))
    const source = makeTurnBuiltInSource()
    const panel = (scope: AgentSessionScope) => (
      <DiffReviewPanel
        active
        scope={scope}
        builtInSource={source}
        registry={registry}
        targetRequest={workspaceTarget}
      />
    )
    const { rerender } = render(panel({ ...baseSessionScope, isStreaming: true }))
    rerender(panel(baseSessionScope))
    await screen.findByTestId('diff-scope-picker')
    expect(screen.queryByTestId('styled-diff-view')).not.toBeInTheDocument()
    await act(async () => old.resolve(workspaceScopes))
    expect(screen.getByRole('status')).toHaveTextContent('src/deleted.ts')
    expect(screen.queryByTestId('styled-diff-view')).not.toBeInTheDocument()
    await act(async () => current.resolve(workspaceScopes))
    expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('old:vcs:working->new:src/deleted.ts')
  })

  it('ends an untargeted empty wait on soft timeout and opens the late default scope', async () => {
    vi.useFakeTimers()
    try {
      const slow = Promise.withResolvers<readonly DiffScopeDescriptor[]>()
      const registry = registerWorkspaceSource(() => slow.promise)
      const source = { ...makeTurnBuiltInSource(), listScopes: () => [] }
      render(<DiffReviewPanel active scope={baseSessionScope} builtInSource={source} registry={registry} />)
      await act(() => vi.advanceTimersByTimeAsync(4000))
      expect(screen.getByText(en['agent.diff.loading'])).toBeInTheDocument()
      expect(screen.queryByTestId('diff-scope-unavailable-notice')).not.toBeInTheDocument()
      await act(() => vi.advanceTimersByTimeAsync(1000))
      expect(screen.getByText('agent.diff.empty.title')).toBeInTheDocument()
      expect(screen.queryByTestId('diff-scope-unavailable-notice')).not.toBeInTheDocument()
      await act(async () => slow.resolve(workspaceScopes))
      expect(screen.queryByTestId('diff-scope-unavailable-notice')).not.toBeInTheDocument()
      expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('old:vcs:working->new:src/a.ts')
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['empty', 'reject'])('preserves the local diff after a late %s response', async (result) => {
    const slow = Promise.withResolvers<readonly DiffScopeDescriptor[]>()
    const registry = registerWorkspaceSource(() => slow.promise)
    render(
      <DiffReviewPanel active scope={baseSessionScope} builtInSource={makeTurnBuiltInSource()} registry={registry} />
    )
    expect(await screen.findByTestId('styled-diff-view')).toHaveTextContent('old:session:all')
    await act(async () => {
      if (result === 'empty') slow.resolve([])
      else slow.reject(new Error('unavailable'))
    })
    expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('old:session:all')
  })

  it('renders built-in non-Git scopes, tree search, diff rendering, and line comments without plugins', async () => {
    capturedDiffViews.length = 0
    const registry = new UiPluginRegistry()
    const onLineComment = vi.fn()
    const onOpenFileInEditor = vi.fn()

    render(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={makeTurnBuiltInSource()}
        registry={registry}
        onLineComment={onLineComment}
        onOpenFileInEditor={onOpenFileInEditor}
      />
    )

    expect(await screen.findByTestId('diff-scope-picker')).toHaveTextContent('All session changes')
    expect(await screen.findByTestId('styled-diff-view')).toHaveTextContent('old:session:all->new:src/a.ts')

    fireEvent.click(screen.getByRole('button', { name: 'Trigger line comment' }))
    expect(onLineComment).toHaveBeenCalledWith('src/a.ts', {
      coordinateSpace: 'file',
      side: 'additions',
      startLine: 1,
      endLine: 1,
      lines: 'added line',
      comment: 'Looks good'
    })

    fireEvent.click(screen.getByRole('button', { name: 'agent.diff.open_file' }))
    expect(onOpenFileInEditor).toHaveBeenCalledWith('src/a.ts')

    fireEvent.change(screen.getByTestId('file-tree-search-input'), { target: { value: 'deleted' } })
    expect(screen.queryByRole('treeitem', { name: /a\.ts/ })).not.toBeInTheDocument()
    expect(screen.getByRole('treeitem', { name: /deleted\.ts/ })).toBeInTheDocument()
  })

  it('merges plugin diff sources by order, isolates throwing plugins, supports full load and subscribe refresh', async () => {
    capturedDiffViews.length = 0
    const registry = new UiPluginRegistry()
    let subscriberCallback: (() => void) | undefined
    let fileVersion = 1
    const loadFileContents = vi.fn().mockResolvedValue({ oldContents: 'full old', newContents: 'full new' })
    const loadFileDiff = vi.fn(async (_ctx, _scopeId, file, opts?: { full?: boolean }) => ({
      format: 'patch' as const,
      path: file.path,
      previousPath: null,
      kind: file.kind,
      binary: false,
      patch: opts?.full ? `full-patch-v${fileVersion}` : `truncated-patch-v${fileVersion}`,
      truncated: !opts?.full
    }))

    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.broken',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, {
            id: 'broken.source',
            order: -5,
            listScopes: () => {
              throw new Error('broken plugin')
            },
            listFiles: async () => [],
            loadFileDiff: async () => ({
              format: 'hunks',
              path: 'x',
              previousPath: null,
              kind: 'modified',
              binary: false,
              hunks: [],
              truncated: false
            })
          })
        }
      })
    )

    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.workspace',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, {
            id: 'workspace.changes',
            order: 10,
            listScopes: () => [{ id: 'workspace', kind: 'workspace', group: 'workspace', label: 'Working tree' }],
            listFiles: async () => [
              { path: 'README.md', previousPath: null, kind: 'modified', additions: 5, deletions: 2, binary: false }
            ],
            loadFileDiff,
            loadFileContents,
            subscribe: (_scope, onChange) => {
              subscriberCallback = onChange
              return () => {
                subscriberCallback = undefined
              }
            },
            headerActions: ({ refresh }) => (
              <button type="button" data-testid="plugin-header-action" onClick={refresh}>
                Stage all
              </button>
            ),
            fileActions: ({ file }) => (
              <button type="button" data-testid={`plugin-file-action-${file.path}`}>
                Stage {file.path}
              </button>
            )
          })
        }
      })
    )

    render(
      <DiffReviewPanel active scope={baseSessionScope} builtInSource={makeTurnBuiltInSource()} registry={registry} />
    )

    expect(await screen.findByTestId('diff-scope-picker')).toHaveTextContent('Working tree')
    expect(await screen.findByTestId('styled-diff-view')).toHaveTextContent('truncated-patch-v1')
    expect(screen.getByTestId('plugin-header-action')).toBeInTheDocument()
    expect(screen.getAllByTestId('plugin-file-action-README.md').length).toBeGreaterThan(0)

    // Full diff expansion from truncation banner.
    fireEvent.click(screen.getByRole('button', { name: 'agent.diff.load_full_diff' }))
    await waitFor(() => {
      expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('full-patch-v1')
    })

    // loadDiffFiles bridge invokes loadFileContents.
    fireEvent.click(screen.getByRole('button', { name: 'Trigger load full contents' }))
    await waitFor(() => {
      expect(loadFileContents).toHaveBeenCalledTimes(1)
    })

    // Subscription triggers reload cleanly.
    fileVersion = 2
    act(() => {
      subscriberCallback?.()
    })
    await waitFor(() => {
      expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('full-patch-v2')
    })
  })

  it('navigates directly to turn and tool-call targets despite a pending plugin', async () => {
    const registry = registerWorkspaceSource(() => Promise.withResolvers<readonly DiffScopeDescriptor[]>().promise)
    const { rerender } = render(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={makeTurnBuiltInSource()}
        targetRequest={{ seq: 1, target: { kind: 'turn', turnId: 'm1', filePath: 'src/deleted.ts' } }}
        registry={registry}
      />
    )

    expect(await screen.findByTestId('diff-scope-picker')).toHaveTextContent('Turn 1 (1)')
    expect(await screen.findByTestId('styled-diff-view')).toHaveTextContent('old:turn:m1->new:src/deleted.ts')

    rerender(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={makeTurnBuiltInSource()}
        targetRequest={{ seq: 2, target: { kind: 'tool-call', toolCallId: 'tc-9', filePath: '/repo/src/tool.ts' } }}
        registry={registry}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('old:tool-call:tc-9->new:src/tool.ts')
    })
  })

  it('shows recorded hunks before loading full context on explicit expansion', async () => {
    const registry = new UiPluginRegistry()
    const baseSource = makeTurnBuiltInSource()
    const hydratedSource: AgentDiffSourceContribution = {
      ...baseSource,
      loadFileContents: vi.fn(async (_ctx, _scopeId, file) =>
        file.path === 'src/a.ts' ? { oldContents: 'full old a', newContents: 'full new a' } : null
      )
    }

    render(<DiffReviewPanel active scope={baseSessionScope} builtInSource={hydratedSource} registry={registry} />)

    const diffView = await screen.findByTestId('styled-diff-view')
    expect(diffView).toHaveAttribute('data-kind', 'hunks')
    expect(hydratedSource.loadFileContents).not.toHaveBeenCalled()
    const toggleBtn = screen.getByTestId('diff-expand-full-file-toggle')
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(toggleBtn)
    await waitFor(() =>
      expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('contents:full old a=>full new a')
    )
    expect(hydratedSource.loadFileContents).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('styled-diff-view')).toHaveAttribute('data-expand-unchanged', 'true')
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'true')

    // deleted.ts keeps its hunk preview and gets no expand toggle because loadFileContents returns null.
    fireEvent.click(screen.getByRole('treeitem', { name: /deleted\.ts/ }))
    const deletedSection = await waitFor(() => {
      const section = sectionFor('src/deleted.ts')
      expect(section).toBeDefined()
      return section!
    })
    expect(deletedSection.querySelector('[data-testid="styled-diff-view"]')).toHaveAttribute('data-kind', 'hunks')
    expect(within(deletedSection).queryByTestId('diff-expand-full-file-toggle')).not.toBeInTheDocument()
  })

  it('falls back cleanly to hunks and hides expand toggle when loadFileContents returns null for modified file', async () => {
    const registry = new UiPluginRegistry()
    const baseSource = makeTurnBuiltInSource()
    const source: AgentDiffSourceContribution = {
      ...baseSource,
      loadFileContents: vi.fn().mockResolvedValue(null)
    }

    render(<DiffReviewPanel active scope={baseSessionScope} builtInSource={source} registry={registry} />)

    const diffView = await screen.findByTestId('styled-diff-view')
    expect(diffView).toHaveAttribute('data-kind', 'hunks')
    fireEvent.click(screen.getByTestId('diff-expand-full-file-toggle'))
    await waitFor(() => expect(screen.queryByTestId('diff-expand-full-file-toggle')).not.toBeInTheDocument())
    expect(screen.getByTestId('styled-diff-view')).toHaveAttribute('data-kind', 'hunks')
  })

  it('exposes expand-full-file toggle for patch plugin sources with loadFileContents', async () => {
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.patch-expand',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, {
            id: 'workspace.patch',
            order: 5,
            listScopes: () => [{ id: 'workspace', kind: 'workspace', group: 'workspace', label: 'Working tree' }],
            listFiles: async () => [
              { path: 'src/app.ts', previousPath: null, kind: 'modified', additions: 1, deletions: 1, binary: false }
            ],
            loadFileDiff: async () => ({
              format: 'patch',
              path: 'src/app.ts',
              previousPath: null,
              kind: 'modified',
              binary: false,
              patch: '@@ -1 +1 @@\n-old\n+new',
              truncated: false
            }),
            loadFileContents: async () => ({ oldContents: 'ctx\nold', newContents: 'ctx\nnew' })
          })
        }
      })
    )

    render(
      <DiffReviewPanel active scope={baseSessionScope} builtInSource={makeTurnBuiltInSource()} registry={registry} />
    )

    const user = userEvent.setup()
    const diffView = await screen.findByTestId('styled-diff-view')
    expect(diffView).toHaveAttribute('data-kind', 'patch')
    expect(diffView).toHaveAttribute('data-expand-unchanged', 'false')
    expect(diffView).toHaveAttribute('data-overflow', 'wrap')

    await user.click(screen.getByTestId('diff-settings-menu-trigger'))
    await user.click(await screen.findByRole('menuitemcheckbox', { name: 'agent.preview_pane.settings.word_wrap' }))
    await waitFor(() => {
      expect(screen.getByTestId('styled-diff-view')).toHaveAttribute('data-overflow', 'scroll')
    })

    const toggle = screen.getByTestId('diff-expand-full-file-toggle')
    fireEvent.click(toggle)
    expect(screen.getByTestId('styled-diff-view')).toHaveAttribute('data-expand-unchanged', 'true')
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
  })

  it('supplies plugin-scoped createRpcClient and t inside AgentDiffSourceContext and selects targeted plugin scope', async () => {
    if (!i18n.isInitialized) {
      await i18n.init({
        lng: 'en-US',
        fallbackLng: 'en-US',
        load: 'currentOnly',
        keySeparator: false,
        initImmediate: false,
        resources: { 'en-US': { translation: {} } }
      })
    }

    const registry = new UiPluginRegistry()
    const i18nBridge = attachPluginI18nBridge(registry, i18n)
    const invokeRpc = vi.fn(async (_pluginId: string, path: readonly string[], input: unknown) => {
      const route = path.join('.')
      if (route === 'diff.files') {
        return [
          { path: 'src/first.ts', previousPath: null, kind: 'modified', additions: 1, deletions: 0, binary: false },
          { path: 'src/target.ts', previousPath: null, kind: 'added', additions: 4, deletions: 0, binary: false }
        ]
      }
      if (route === 'diff.patch') {
        const req = input as { filePath: string }
        return {
          format: 'patch',
          path: req.filePath,
          previousPath: null,
          kind: 'added',
          binary: false,
          patch: `@@ -0,0 +1 @@\n+${req.filePath}`,
          truncated: false
        }
      }
      return []
    })
    let emit: ((scope: Record<string, string>) => void) | undefined
    const bridge: PluginUiHostBridge = {
      invokeRpc,
      subscribeEvent: (pluginId, event, handler) => {
        if (pluginId === 'plugin.scoped' && event === 'saved') emit = (scope) => handler(null as never, scope)
        return () => {
          emit = undefined
        }
      },
      usePersistCache: (_pluginId, _key, initialValue) => [initialValue, vi.fn()] as const,
      useSharedCache: (_pluginId, _key, initialValue) => [initialValue, vi.fn()] as const,
      useContextKey: () => {},
      useTranslation: () => ({ t: (key) => key })
    }

    type DemoClient = {
      diff: {
        files: (
          input: { scopeId: string },
          opts?: { signal?: AbortSignal }
        ) => Promise<
          readonly {
            path: string
            previousPath: string | null
            kind: 'modified' | 'added'
            additions: number
            deletions: number
            binary: boolean
          }[]
        >
        patch: (
          input: { filePath: string },
          opts?: { signal?: AbortSignal }
        ) => Promise<{
          format: 'patch'
          path: string
          previousPath: string | null
          kind: 'added'
          binary: boolean
          patch: string
          truncated: boolean
        }>
      }
    }

    try {
      registry.registerPlugin(
        defineUiPlugin({
          id: 'plugin.scoped',
          i18n: {
            resources: {
              'en-us': {
                'scope.label': 'Scoped Working Tree'
              }
            }
          },
          setup(ctx) {
            ctx.contribute(agentDiffSourcePoint, {
              id: 'plugin.scoped.source',
              subscribe: (sourceCtx, refresh) => sourceCtx.subscribeEvent!('saved', refresh),
              order: 200,
              listScopes: (sourceCtx) => [
                {
                  id: 'custom:working',
                  kind: 'workspace',
                  group: 'workspace',
                  label: sourceCtx.t?.('scope.label') ?? 'fallback'
                }
              ],
              listFiles: async (sourceCtx, scopeId) => {
                const client = sourceCtx.createRpcClient?.() as unknown as DemoClient
                return client.diff.files({ scopeId }, { signal: sourceCtx.signal })
              },
              loadFileDiff: async (sourceCtx, _scopeId, file) => {
                const client = sourceCtx.createRpcClient?.() as unknown as DemoClient
                return client.diff.patch({ filePath: file.path }, { signal: sourceCtx.signal })
              }
            })
          }
        })
      )

      render(
        <PluginUiHostProvider bridge={bridge}>
          <DiffReviewPanel
            active
            scope={baseSessionScope}
            builtInSource={makeTurnBuiltInSource()}
            targetRequest={{ seq: 1, target: { kind: 'scope', scopeId: 'custom:working', filePath: 'src/target.ts' } }}
            registry={registry}
          />
        </PluginUiHostProvider>
      )

      expect(await screen.findByTestId('diff-scope-picker')).toHaveTextContent('Scoped Working Tree')
      expect(await screen.findByTestId('styled-diff-view')).toHaveTextContent('+src/target.ts')
      expect(invokeRpc).toHaveBeenCalledWith(
        'plugin.scoped',
        ['diff', 'files'],
        { scopeId: 'custom:working' },
        expect.any(AbortSignal)
      )
      expect(invokeRpc).toHaveBeenCalledWith(
        'plugin.scoped',
        ['diff', 'patch'],
        { filePath: 'src/target.ts' },
        expect.any(AbortSignal)
      )
      expect(emit).toBeDefined()
      invokeRpc.mockClear()
      await act(async () => {
        emit!({ workspacePath: '/repo', sessionId: 'different' })
        emit!({ workspacePath: '/other', sessionId: 'session-1' })
      })
      expect(invokeRpc).not.toHaveBeenCalled()
      await act(async () => emit!({ workspacePath: '/repo', sessionId: 'session-1' }))
      await waitFor(() => expect(invokeRpc.mock.calls.some(([, path]) => path.join('.') === 'diff.files')).toBe(true))
    } finally {
      i18nBridge.dispose()
    }
  })

  it('retains unresolved scope target across transient listScopes failures, allows retry refresh and manual dismissal, and hides full-diff button after retry remains truncated', async () => {
    const user = userEvent.setup()
    const registry = new UiPluginRegistry()
    let failScopes = true
    const loadFileDiff = vi.fn(async (_ctx, _scopeId, file, opts?: { full?: boolean }) => ({
      format: 'patch' as const,
      path: file.path,
      previousPath: null,
      kind: file.kind,
      binary: false,
      patch: opts?.full ? 'hard-cap-patch' : 'initial-patch',
      truncated: true
    }))

    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.retry',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, {
            id: 'plugin.retry.source',
            order: 10,
            listScopes: async () => {
              if (failScopes) throw new Error('transient failure')
              return [{ id: 'custom:working', kind: 'workspace', group: 'workspace', label: 'Retry Scope' }]
            },
            listFiles: async () => [
              { path: 'src/target.ts', previousPath: null, kind: 'modified', additions: 1, deletions: 0, binary: false }
            ],
            loadFileDiff
          })
        }
      })
    )

    const { unmount } = render(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={makeTurnBuiltInSource()}
        targetRequest={{ seq: 1, target: { kind: 'scope', scopeId: 'custom:working', filePath: 'src/target.ts' } }}
        registry={registry}
      />
    )

    // Initial transient failure surfaces unavailable notice without consuming the target.
    const notice = await screen.findByTestId('diff-scope-unavailable-notice')
    expect(within(notice).getByText('agent.diff.scope_unavailable')).toBeInTheDocument()
    expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('All session changes')

    // Once transient error clears, clicking Refresh retries and selects the target scope + file.
    failScopes = false
    fireEvent.click(within(notice).getByRole('button', { name: 'agent.diff.refresh' }))
    expect(await screen.findByTestId('diff-scope-picker')).toHaveTextContent('Retry Scope')
    await waitFor(() => {
      expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('initial-patch')
    })
    expect(screen.queryByTestId('diff-scope-unavailable-notice')).not.toBeInTheDocument()

    // Clicking Load full diff reloads with { full: true }, then hides the button if still truncated.
    expect(screen.getByText('agent.diff.truncated_notice')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'agent.diff.load_full_diff' }))
    await waitFor(() => {
      expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('hard-cap-patch')
    })
    expect(screen.getByText('agent.diff.truncated_notice')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'agent.diff.load_full_diff' })).not.toBeInTheDocument()
    unmount()

    // If a subsequent scope target misses and the user manually chooses another scope,
    // the unavailable notice clears and does not hijack future refreshes.
    const registryManual = new UiPluginRegistry()
    let failSecond = true
    registryManual.registerPlugin(
      defineUiPlugin({
        id: 'plugin.manual',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, {
            id: 'plugin.manual.source',
            order: 10,
            listScopes: async () =>
              failSecond ? [] : [{ id: 'custom:late', kind: 'workspace', group: 'workspace', label: 'Late Scope' }],
            listFiles: async () => [],
            loadFileDiff
          })
        }
      })
    )

    render(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={makeTurnBuiltInSource()}
        targetRequest={{ seq: 2, target: { kind: 'scope', scopeId: 'custom:late' } }}
        registry={registryManual}
      />
    )

    expect(await screen.findByTestId('diff-scope-unavailable-notice')).toBeInTheDocument()

    await user.click(screen.getByTestId('diff-scope-picker'))
    await selectSubmenuRadioItem(user, 'diff-scope-turns-trigger', /Turn 1/)

    expect(screen.queryByTestId('diff-scope-unavailable-notice')).not.toBeInTheDocument()
    failSecond = false
    fireEvent.click(screen.getByRole('button', { name: 'agent.diff.refresh' }))
    await waitFor(() => {
      expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Turn 1 (1)')
    })
  })

  it('upgrades from provisional session:all to higher-priority VCS scope after grace timeout, loads deferred history on menu open, and renders triggerLabel with scopeAdornment', async () => {
    const user = userEvent.setup()
    const slowPrimary = Promise.withResolvers<readonly DiffScopeDescriptor[]>()
    const listHistoryScopes = vi.fn(async () => [
      { id: 'vcs:commit:deadbeef', kind: 'snapshot' as const, group: 'history' as const, label: 'Git · deadbee Init' }
    ])
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.vcs.mock',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, {
            id: 'vcs.git',
            order: 10,
            listScopes: () => slowPrimary.promise,
            listHistoryScopes,
            scopeAdornment: () => <span data-testid="mock-scope-adornment">main</span>,
            listFiles: async () => [
              {
                path: 'src/vcs.ts',
                previousPath: null,
                kind: 'modified',
                additions: 1,
                deletions: 0,
                binary: false,
                contentDigest: 'vcs-d1'
              }
            ],
            loadFileDiff: async (_ctx, scopeId, file) => ({
              format: 'patch',
              path: file.path,
              previousPath: null,
              kind: file.kind,
              binary: false,
              patch: `patch:${scopeId}:${file.path}`,
              truncated: false
            })
          })
        }
      })
    )

    render(
      <DiffReviewPanel active scope={baseSessionScope} builtInSource={makeTurnBuiltInSource()} registry={registry} />
    )

    // Grace timer expires while VCS is pending, showing provisional built-in scope.
    expect(await screen.findByTestId('diff-scope-picker')).toHaveTextContent('All session changes')
    expect(listHistoryScopes).not.toHaveBeenCalled()

    // Once VCS primary scope resolves without manual interaction, it upgrades deterministically.
    await act(async () => {
      slowPrimary.resolve([
        {
          id: 'vcs:target:main',
          kind: 'comparison',
          group: 'workspace',
          triggerLabel: 'Compare branch',
          label: 'vs main'
        }
      ])
    })

    await waitFor(() => {
      expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Compare branch')
      expect(screen.getByTestId('mock-scope-adornment')).toHaveTextContent('main')
    })

    // Opening the scope menu triggers deferred history loading once.
    await user.click(screen.getByTestId('diff-scope-picker'))
    await waitFor(() => expect(listHistoryScopes).toHaveBeenCalledTimes(1))
    expect(await screen.findByTestId('diff-scope-commits-trigger')).toBeInTheDocument()
  })

  it('persists selected scope, search query, and content-keyed reviewed sections across remount and invalidates on digest change', async () => {
    const user = userEvent.setup()
    let digest = 'digest-v1'
    const makeSource = (): AgentDiffSourceContribution => ({
      id: 'host.session-turns',
      order: 100,
      listScopes: () => [
        { id: 'session:all', kind: 'turn', group: 'session', label: 'All session changes' },
        { id: 'turn:m1', kind: 'turn', group: 'session', label: 'Turn 1' }
      ],
      listFiles: async () => [
        {
          path: 'src/app.ts',
          previousPath: null,
          kind: 'modified',
          additions: 1,
          deletions: 1,
          binary: false,
          contentDigest: digest
        },
        {
          path: 'src/app.test.ts',
          previousPath: null,
          kind: 'modified',
          additions: 2,
          deletions: 0,
          binary: false,
          contentDigest: 'test-v1'
        }
      ],
      loadFileDiff: async (_ctx, _scopeId, file) => ({
        format: 'hunks',
        path: file.path,
        previousPath: null,
        kind: file.kind,
        binary: false,
        hunks: [{ oldString: 'a', newString: 'b' }],
        truncated: false
      })
    })

    const registry = new UiPluginRegistry()
    const firstRender = render(
      <DiffReviewPanel active scope={baseSessionScope} builtInSource={makeSource()} registry={registry} />
    )

    expect(await screen.findByTestId('styled-diff-view')).toBeInTheDocument()

    // Mark src/app.ts reviewed via checkbox -> auto-collapses section & shows progress badge 1/2.
    const appSection = sectionFor('src/app.ts')!
    const reviewedCheckbox = within(appSection).getByRole('checkbox', { name: 'agent.diff.reviewed' })
    expect(reviewedCheckbox).toHaveAttribute('aria-checked', 'false')
    await user.click(reviewedCheckbox)
    await waitFor(() => {
      expect(reviewedCheckbox).toHaveAttribute('aria-checked', 'true')
      expect(sectionFor('src/app.ts')).toHaveAttribute('data-reviewed', 'true')
      expect(sectionFor('src/app.ts')).toHaveAttribute('data-collapsed', 'true')
      expect(screen.getByTestId('diff-reviewed-progress')).toHaveTextContent('1/2')
    })

    // Type search query -> filters BOTH tree and sections, and persists across remount.
    fireEvent.change(screen.getByTestId('file-tree-search-input'), { target: { value: 'app.ts' } })
    expect(sectionFor('src/app.test.ts')).toBeUndefined()
    expect(sectionFor('src/app.ts')).toBeDefined()

    firstRender.unmount()

    // Remounting restores searchQuery and reviewed state for identical contentDigest.
    const secondRender = render(
      <DiffReviewPanel active scope={baseSessionScope} builtInSource={makeSource()} registry={registry} />
    )
    await waitFor(() => {
      expect(screen.getByTestId('file-tree-search-input')).toHaveValue('app.ts')
      expect(sectionFor('src/app.ts')).toHaveAttribute('data-reviewed', 'true')
      expect(sectionFor('src/app.ts')).toHaveAttribute('data-collapsed', 'true')
    })

    // Changing contentDigest (same +1/-1 line count!) invalidates reviewed state and re-expands section.
    digest = 'digest-v2'
    secondRender.rerender(
      <DiffReviewPanel active scope={baseSessionScope} builtInSource={makeSource()} registry={registry} />
    )
    fireEvent.click(screen.getByRole('button', { name: 'agent.diff.refresh' }))
    await waitFor(() => {
      expect(sectionFor('src/app.ts')).toHaveAttribute('data-reviewed', 'false')
      expect(sectionFor('src/app.ts')).toHaveAttribute('data-collapsed', 'false')
    })
  })

  it('filters gitignored files in session scopes via classifyIgnoredPaths and offers one-click filter reset when all files are hidden', async () => {
    const user = userEvent.setup()
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.vcs.ignore',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, {
            id: 'vcs.git',
            order: 10,
            listScopes: () => [],
            listFiles: async () => [],
            loadFileDiff: async () => ({
              format: 'patch',
              path: '',
              previousPath: null,
              kind: 'modified',
              binary: false,
              patch: '',
              truncated: false
            }),
            classifyIgnoredPaths: async (_ctx, paths) =>
              new Set(paths.filter((p) => p.startsWith('.context/cherry-electron-dev/')))
          })
        }
      })
    )

    const builtIn: AgentDiffSourceContribution = {
      id: 'host.session-turns',
      order: 100,
      listScopes: () => [{ id: 'session:all', kind: 'turn', group: 'session', label: 'All session changes' }],
      listFiles: async () => [
        {
          path: '.context/cherry-electron-dev/step2.mjs',
          previousPath: null,
          kind: 'added',
          additions: 26,
          deletions: 0,
          binary: false,
          contentDigest: 'ignored-1'
        }
      ],
      loadFileDiff: async (_ctx, _scopeId, file) => ({
        format: 'hunks',
        path: file.path,
        previousPath: null,
        kind: file.kind,
        binary: false,
        hunks: [{ oldString: '', newString: 'console.log(1)' }],
        truncated: false
      })
    }

    render(<DiffReviewPanel active scope={baseSessionScope} builtInSource={builtIn} registry={registry} />)

    // hideIgnored defaults to true, so the ignored temp script is hidden and the filtered-empty reset state appears.
    expect(await screen.findByTestId('diff-filtered-empty-state')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'agent.diff.filters.reset' }))
    await waitFor(() => {
      expect(screen.queryByTestId('diff-filtered-empty-state')).not.toBeInTheDocument()
      expect(sectionFor('.context/cherry-electron-dev/step2.mjs')).toBeDefined()
    })
  })

  it('keeps deferred commit history reachable when primary scopes are empty', async () => {
    const user = userEvent.setup()
    const registry = new UiPluginRegistry()
    const listHistoryScopes = vi.fn(async () => [
      { id: 'vcs:commit:abc1234', kind: 'snapshot' as const, group: 'history' as const, label: 'Git · abc1234 Init' }
    ])
    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.vcs.history-only',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, {
            id: 'vcs.git',
            order: 10,
            listScopes: () => [],
            listHistoryScopes,
            listFiles: async () => [
              {
                path: 'src/init.ts',
                previousPath: null,
                kind: 'added',
                additions: 1,
                deletions: 0,
                binary: false,
                contentDigest: 'commit-1'
              }
            ],
            loadFileDiff: async (_ctx, _scopeId, file) => ({
              format: 'patch',
              path: file.path,
              previousPath: null,
              kind: file.kind,
              binary: false,
              patch: '@@ -0,0 +1 @@\n+export const ok = true',
              truncated: false
            })
          })
        }
      })
    )

    const emptyBuiltIn: AgentDiffSourceContribution = {
      id: 'host.session-turns',
      order: 100,
      listScopes: () => [],
      listFiles: async () => [],
      loadFileDiff: async () => ({
        format: 'hunks',
        path: '',
        previousPath: null,
        kind: 'modified',
        binary: false,
        hunks: [],
        truncated: false
      })
    }

    render(<DiffReviewPanel active scope={baseSessionScope} builtInSource={emptyBuiltIn} registry={registry} />)

    const picker = await screen.findByTestId('diff-scope-picker')
    await user.click(picker)
    await waitFor(() => expect(listHistoryScopes).toHaveBeenCalledTimes(1))
    expect(await screen.findByTestId('diff-scope-commits-trigger')).toBeInTheDocument()
  })

  it('does not show hideIgnored badge without an ignore classifier and disables review checkboxes without contentDigest', async () => {
    const builtIn: AgentDiffSourceContribution = {
      id: 'host.session-turns',
      order: 100,
      listScopes: () => [{ id: 'session:all', kind: 'turn', group: 'session', label: 'All session changes' }],
      listFiles: async () => [
        {
          path: 'src/capped-untracked.ts',
          previousPath: null,
          kind: 'untracked',
          additions: 0,
          deletions: 0,
          binary: false,
          fingerprint: 'untracked::0:0:0'
        }
      ],
      loadFileDiff: async (_ctx, _scopeId, file) => ({
        format: 'hunks',
        path: file.path,
        previousPath: null,
        kind: file.kind,
        binary: false,
        hunks: [{ oldString: '', newString: 'x' }],
        truncated: false
      })
    }

    render(
      <DiffReviewPanel active scope={baseSessionScope} builtInSource={builtIn} registry={new UiPluginRegistry()} />
    )

    await waitFor(() => expect(sectionFor('src/capped-untracked.ts')).toBeDefined())
    expect(screen.queryByTestId('diff-filter-active-count')).not.toBeInTheDocument()
    expect(
      within(sectionFor('src/capped-untracked.ts')!).queryByTestId('diff-section-reviewed-toggle')
    ).not.toBeInTheDocument()
  })

  it('reveals an explicitly targeted file even when a saved search query would exclude it', async () => {
    const builtIn: AgentDiffSourceContribution = {
      id: 'host.session-turns',
      order: 100,
      listScopes: () => [
        { id: 'session:all', kind: 'turn', group: 'session', label: 'All session changes' },
        { id: 'turn:t1', kind: 'turn', group: 'session', label: 'Turn 1' }
      ],
      listFiles: async () => [
        {
          path: 'src/alpha.ts',
          previousPath: null,
          kind: 'modified',
          additions: 1,
          deletions: 1,
          binary: false,
          contentDigest: 'alpha-1'
        },
        {
          path: 'src/beta.ts',
          previousPath: null,
          kind: 'modified',
          additions: 1,
          deletions: 1,
          binary: false,
          contentDigest: 'beta-1'
        }
      ],
      loadFileDiff: async (_ctx, _scopeId, file) => ({
        format: 'hunks',
        path: file.path,
        previousPath: null,
        kind: file.kind,
        binary: false,
        hunks: [{ oldString: 'a', newString: 'b' }],
        truncated: false
      })
    }

    const { rerender } = render(
      <DiffReviewPanel active scope={baseSessionScope} builtInSource={builtIn} registry={new UiPluginRegistry()} />
    )
    await waitFor(() => expect(sectionFor('src/alpha.ts')).toBeDefined())

    // Narrow view to alpha.ts via saved search.
    fireEvent.change(screen.getByTestId('file-tree-search-input'), { target: { value: 'alpha' } })
    expect(sectionFor('src/beta.ts')).toBeUndefined()

    // Explicit targetRequest for beta.ts must clear conflicting search and render beta.ts.
    rerender(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={builtIn}
        registry={new UiPluginRegistry()}
        targetRequest={{ seq: 1, target: { kind: 'turn', turnId: 't1', filePath: 'src/beta.ts' } }}
      />
    )
    await waitFor(() => {
      expect(sectionFor('src/beta.ts')).toBeDefined()
      expect(screen.getByTestId('file-tree-search-input')).toHaveValue('')
    })

    // Once the user marks the targeted file reviewed, enables Hide reviewed, or selects another file, the pin clears.
    const user = userEvent.setup()
    await user.click(within(sectionFor('src/beta.ts')!).getByRole('checkbox', { name: 'agent.diff.reviewed' }))
    await user.click(screen.getByTestId('diff-filter-menu-trigger'))
    await user.click(await screen.findByRole('menuitemcheckbox', { name: 'agent.diff.filters.hide_reviewed' }))
    await waitFor(() => {
      expect(sectionFor('src/beta.ts')).toBeUndefined()
      expect(sectionFor('src/alpha.ts')).toBeDefined()
    })
  })

  it('keeps offscreen dehydrated sections dehydrated across wordWrap layout changes', async () => {
    const user = userEvent.setup()
    const observerCallbacks: Array<{ cb: IntersectionObserverCallback; rootMargin?: string; elements: Element[] }> = []
    class TrackingIO implements IntersectionObserver {
      readonly root = null
      readonly rootMargin: string
      readonly scrollMargin = ''
      readonly thresholds = [0]
      private readonly record: { cb: IntersectionObserverCallback; rootMargin?: string; elements: Element[] }
      constructor(cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) {
        this.rootMargin = opts?.rootMargin ?? ''
        this.record = { cb, rootMargin: opts?.rootMargin, elements: [] }
        observerCallbacks.push(this.record)
      }
      observe(el: Element) {
        this.record.elements.push(el)
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return []
      }
    }
    const prevIO = globalThis.IntersectionObserver
    globalThis.IntersectionObserver = TrackingIO

    try {
      const builtIn: AgentDiffSourceContribution = {
        id: 'host.session-turns',
        order: 100,
        listScopes: () => [{ id: 'session:all', kind: 'turn', group: 'session', label: 'All session changes' }],
        listFiles: async () => [
          {
            path: 'src/first.ts',
            previousPath: null,
            kind: 'modified',
            additions: 1,
            deletions: 1,
            binary: false,
            contentDigest: 'first-1'
          },
          {
            path: 'src/second.ts',
            previousPath: null,
            kind: 'modified',
            additions: 1,
            deletions: 1,
            binary: false,
            contentDigest: 'second-1'
          }
        ],
        loadFileDiff: async (_ctx, _scopeId, file) => ({
          format: 'hunks',
          path: file.path,
          previousPath: null,
          kind: file.kind,
          binary: false,
          hunks: [{ oldString: 'old', newString: 'new' }],
          truncated: false
        })
      }

      render(
        <DiffReviewPanel active scope={baseSessionScope} builtInSource={builtIn} registry={new UiPluginRegistry()} />
      )
      await waitFor(() => expect(sectionFor('src/second.ts')).toBeDefined())

      // Activate second section via lazy-load observer, then give its body a non-zero height and move it out of overscan.
      const secondEl = sectionFor('src/second.ts')!
      const lazyRec = observerCallbacks.find((r) => r.rootMargin === '240px 0px' && r.elements.includes(secondEl))
      expect(lazyRec).toBeDefined()
      act(() => {
        lazyRec!.cb(
          [{ isIntersecting: true, target: secondEl } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver
        )
      })
      await waitFor(() => expect(within(secondEl).getByTestId('styled-diff-view')).toBeInTheDocument())

      const bodyWrapper = within(secondEl).getByTestId('styled-diff-view').parentElement!
      vi.spyOn(bodyWrapper, 'getBoundingClientRect').mockReturnValue({
        height: 260,
        width: 500,
        top: 0,
        left: 0,
        right: 500,
        bottom: 260,
        x: 0,
        y: 0,
        toJSON: () => ({})
      })

      const overscanRec = observerCallbacks.find((r) => r.rootMargin === '1200px 0px' && r.elements.includes(secondEl))
      expect(overscanRec).toBeDefined()
      act(() => {
        overscanRec!.cb(
          [{ isIntersecting: false, target: secondEl } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver
        )
      })
      await waitFor(() => expect(within(secondEl).getByTestId('diff-section-dehydrated')).toBeInTheDocument())

      // Toggle wordWrap (increments layoutVersion); offscreen dehydrated section must remain dehydrated.
      await user.click(screen.getByTestId('diff-settings-menu-trigger'))
      await user.click(await screen.findByRole('menuitemcheckbox', { name: 'agent.preview_pane.settings.word_wrap' }))

      expect(within(secondEl).getByTestId('diff-section-dehydrated')).toBeInTheDocument()
      expect(within(secondEl).queryByTestId('styled-diff-view')).not.toBeInTheDocument()
    } finally {
      globalThis.IntersectionObserver = prevIO
    }
  })

  it('rebinds scroll-spy observer to the new viewport when toggling file tree visibility', async () => {
    const user = userEvent.setup()
    const scrollRoots: Array<Element | Document | null | undefined> = []
    class RootCapturingIO implements IntersectionObserver {
      readonly root: Element | Document | null
      readonly rootMargin: string
      readonly scrollMargin = ''
      readonly thresholds = [0]
      constructor(_cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) {
        this.root = opts?.root ?? null
        this.rootMargin = opts?.rootMargin ?? ''
        if (opts?.rootMargin === '-40px 0px -70% 0px') scrollRoots.push(opts.root)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return []
      }
    }
    const prevIO = globalThis.IntersectionObserver
    globalThis.IntersectionObserver = RootCapturingIO

    try {
      render(
        <DiffReviewPanel
          active
          scope={baseSessionScope}
          builtInSource={makeTurnBuiltInSource()}
          registry={new UiPluginRegistry()}
        />
      )
      await waitFor(() => expect(scrollRoots.length).toBeGreaterThan(0))
      const initialCount = scrollRoots.length

      // Hiding the file tree swaps the viewer wrapper and mounts a fresh viewport; scroll-spy must rebind.
      await user.click(screen.getByTestId('diff-tree-toggle'))
      await waitFor(() => expect(scrollRoots.length).toBeGreaterThan(initialCount))
      expect(scrollRoots[scrollRoots.length - 1]).not.toBe(scrollRoots[initialCount - 1])
    } finally {
      globalThis.IntersectionObserver = prevIO
    }
  })

  it('hydrates cached scopes, file list, and diff preview synchronously across unmount/remount while revalidating in background', async () => {
    const registry = new UiPluginRegistry()
    let pendingRevalidate = false
    const revalidateScopes = Promise.withResolvers<readonly DiffScopeDescriptor[]>()
    const loadFileDiff = vi.fn(async (_ctx: unknown, _scopeId: string, file: DiffFileSummary) => ({
      format: 'patch' as const,
      path: file.path,
      previousPath: null,
      kind: file.kind,
      binary: false,
      patch: '@@ -1 +1 @@\n-old\n+cached-instant',
      truncated: false
    }))

    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.vcs.swr',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, {
            id: 'vcs.git',
            order: 10,
            listScopes: () =>
              pendingRevalidate
                ? revalidateScopes.promise
                : Promise.resolve([
                    {
                      id: 'vcs:target:main',
                      kind: 'comparison',
                      group: 'workspace',
                      triggerLabel: 'Compare branch',
                      label: 'Compare main'
                    }
                  ]),
            listFiles: async () => [
              {
                path: 'src/fast.ts',
                previousPath: null,
                kind: 'modified',
                additions: 1,
                deletions: 1,
                binary: false,
                contentDigest: 'fast-digest-1'
              }
            ],
            loadFileDiff
          })
        }
      })
    )

    const builtIn = makeTurnBuiltInSource()
    const first = render(
      <DiffReviewPanel active scope={baseSessionScope} builtInSource={builtIn} registry={registry} />
    )
    expect(await screen.findByText(/cached-instant/)).toBeInTheDocument()
    expect(loadFileDiff).toHaveBeenCalledTimes(1)

    // Simulate navigating to another page and returning while VCS RPCs are still in flight.
    first.unmount()
    pendingRevalidate = true

    render(<DiffReviewPanel active scope={baseSessionScope} builtInSource={builtIn} registry={registry} />)

    // Synchronously hydrated on first render with zero skeleton wait and zero extra loadFileDiff RPC.
    expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Compare branch')
    expect(screen.getByText(/cached-instant/)).toBeInTheDocument()
    expect(loadFileDiff).toHaveBeenCalledTimes(1)

    // Wait past the 150ms grace window while VCS listScopes is still pending; warm VCS scope and diff must stay intact.
    await new Promise((resolve) => setTimeout(resolve, 220))
    expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Compare branch')
    expect(screen.getByText(/cached-instant/)).toBeInTheDocument()

    // Resolve background revalidation cleanly.
    revalidateScopes.resolve([
      {
        id: 'vcs:target:main',
        kind: 'comparison',
        group: 'workspace',
        triggerLabel: 'Compare branch',
        label: 'Compare main'
      }
    ])
    await waitFor(() => expect(screen.getByText(/cached-instant/)).toBeInTheDocument())
  })

  it('bounds diffPanelSessionCache scope file summaries by per-scope file cap and byte budget', async () => {
    const { getCachedSessionFiles, getRegistryDiffCache, MAX_CACHED_FILES_PER_SCOPE, saveCachedSessionFiles } =
      await import('@renderer/services/agentDiff')
    const cache = getRegistryDiffCache({})

    // Oversized scope exceeding MAX_CACHED_FILES_PER_SCOPE must be skipped rather than cached.
    const hugeFiles: DiffFileSummary[] = Array.from({ length: MAX_CACHED_FILES_PER_SCOPE + 1 }, (_, i) => ({
      path: `src/huge-${i}.ts`,
      previousPath: null,
      kind: 'modified',
      additions: 1,
      deletions: 1,
      binary: false
    }))
    saveCachedSessionFiles(cache, 'sess:huge', 'vcs:working', hugeFiles, null)
    expect(getCachedSessionFiles(cache, 'sess:huge', 'vcs:working')).toBeUndefined()

    // Large valid scopes must evict oldest entries once the global 2 MiB budget is exceeded.
    const longSegment = 'segment-'.repeat(40)
    const makeLargeScope = (tag: number): DiffFileSummary[] =>
      Array.from({ length: 400 }, (_, i) => ({
        path: `src/${tag}/${longSegment}/${i}.ts`,
        previousPath: null,
        kind: 'modified',
        additions: 1,
        deletions: 1,
        binary: false,
        contentDigest: `digest-${tag}-${i}`
      }))
    for (let i = 0; i < 12; i++) {
      saveCachedSessionFiles(cache, `sess:${i}`, 'vcs:working', makeLargeScope(i), null)
    }
    expect(getCachedSessionFiles(cache, 'sess:0', 'vcs:working')).toBeUndefined()
    expect(getCachedSessionFiles(cache, 'sess:11', 'vcs:working')).toBeDefined()
  })

  it('calls onTargetRequestConsumed for tool-call targets and honors preferSaved requests over stale tool-call views', async () => {
    const user = userEvent.setup()
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.vcs.pref',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, {
            id: 'vcs.git',
            order: 10,
            listScopes: async () => [
              {
                id: 'vcs:target:main',
                kind: 'comparison',
                group: 'workspace',
                triggerLabel: 'Compare branch',
                label: 'Compare main'
              },
              {
                id: 'vcs:working',
                kind: 'workspace',
                group: 'workspace',
                label: 'Working tree'
              }
            ],
            listFiles: async (_ctx, scopeId) => [
              {
                path: scopeId === 'vcs:working' ? 'src/working.ts' : 'src/branch.ts',
                previousPath: null,
                kind: 'modified',
                additions: 1,
                deletions: 0,
                binary: false,
                contentDigest: `${scopeId}-1`
              }
            ],
            loadFileDiff: async (_ctx, scopeId, file) => ({
              format: 'patch',
              path: file.path,
              previousPath: null,
              kind: file.kind,
              binary: false,
              patch: `@@ -1 +1 @@\n-old\n+${scopeId}`,
              truncated: false
            })
          })
        }
      })
    )

    const builtIn = makeTurnBuiltInSource()
    const onConsumed = vi.fn()
    const view = render(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={builtIn}
        registry={registry}
        targetRequest={{ seq: 1, target: { kind: 'scope', scopeId: 'vcs:working', preferSaved: true } }}
        onTargetRequestConsumed={onConsumed}
      />
    )

    // With no saved preference yet, preferSaved falls back to the overview-supplied scopeId.
    await waitFor(() => expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Working tree'))
    expect(onConsumed).toHaveBeenCalledWith(1)

    // Manually pick "Working tree" to persist the preference, then open an explicit tool-call target.
    await user.click(screen.getByTestId('diff-scope-picker'))
    await user.click(await screen.findByRole('menuitemradio', { name: /Working tree/ }))

    view.rerender(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={builtIn}
        registry={registry}
        targetRequest={{ seq: 2, target: { kind: 'tool-call', toolCallId: 'tc-1', filePath: 'src/a.ts' } }}
        onTargetRequestConsumed={onConsumed}
      />
    )
    await waitFor(() =>
      expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('agent.diff.tool_call_scope_label')
    )
    expect(onConsumed).toHaveBeenCalledWith(2)

    // Clicking the Overview changes row (preferSaved with comparison fallback) exits tool-call and restores saved "Working tree".
    view.rerender(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={builtIn}
        registry={registry}
        targetRequest={{ seq: 3, target: { kind: 'scope', scopeId: 'vcs:target:main', preferSaved: true } }}
        onTargetRequestConsumed={onConsumed}
      />
    )
    await waitFor(() => expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Working tree'))
    expect(onConsumed).toHaveBeenCalledWith(3)

    // Selecting an individual turn in the Turns submenu must not clobber the global last_scope_preference.
    await user.click(screen.getByTestId('diff-scope-picker'))
    await user.click(await screen.findByTestId('diff-scope-latest-turn'))
    await waitFor(() => expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Turn 1 (1)'))

    view.unmount()

    // In a new session, global preference still resolves to Working tree rather than recorded session edits.
    render(
      <DiffReviewPanel
        active
        scope={{ ...baseSessionScope, sessionId: 'session-new-pref' }}
        builtInSource={builtIn}
        registry={registry}
      />
    )
    await waitFor(() => expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Working tree'))
  })

  it('preserves explicit plugin comparison scope over saved Working tree, avoids unrelated commit fallback, and falls back to session:all from host summary when no preference is saved', async () => {
    const user = userEvent.setup()
    const registry = new UiPluginRegistry()
    const listFilesMock = vi.fn(async (_ctx: unknown, scopeId: string) => {
      if (scopeId === 'vcs:target:main') {
        return [
          { path: 'a.txt', previousPath: null, kind: 'modified' as const, additions: 1, deletions: 0, binary: false },
          { path: 'b.txt', previousPath: null, kind: 'modified' as const, additions: 1, deletions: 0, binary: false }
        ]
      }
      return [
        { path: 'b.txt', previousPath: null, kind: 'modified' as const, additions: 1, deletions: 0, binary: false }
      ]
    })
    let historyCommits: DiffScopeDescriptor[] = [
      { id: 'vcs:commit:aaa1111', kind: 'snapshot', group: 'history', label: 'Git · aaa1111 First' },
      { id: 'vcs:commit:bbb2222', kind: 'snapshot', group: 'history', label: 'Git · bbb2222 Second' }
    ]

    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.vcs.explicit',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, {
            id: 'vcs.git',
            order: 10,
            listScopes: async () => [
              {
                id: 'vcs:target:main',
                kind: 'comparison',
                group: 'workspace',
                triggerLabel: 'Compare branch',
                label: 'Compare main'
              },
              {
                id: 'vcs:working',
                kind: 'workspace',
                group: 'workspace',
                label: 'Working tree'
              }
            ],
            listHistoryScopes: async () => historyCommits,
            listFiles: listFilesMock,
            loadFileDiff: async (_ctx, scopeId, file) => ({
              format: 'patch',
              path: file.path,
              previousPath: null,
              kind: file.kind,
              binary: false,
              patch: `@@ -1 +1 @@\n-old\n+${scopeId}`,
              truncated: false
            })
          })
        }
      })
    )

    const builtIn = makeTurnBuiltInSource()

    // 1. With no saved preference, host fallback { scopeId: 'session:all', preferSaved: true } opens session:all even when Git advertises Compare main.
    const hostFallbackView = render(
      <DiffReviewPanel
        active
        scope={{ ...baseSessionScope, sessionId: 'session-clean-branch' }}
        builtInSource={builtIn}
        registry={registry}
        targetRequest={{ seq: 1, target: { kind: 'scope', scopeId: 'session:all', preferSaved: true } }}
      />
    )
    await waitFor(() => expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('All session changes'))
    hostFallbackView.unmount()

    // 2. Save Working tree preference, then activate an explicit plugin comparison scope (no preferSaved) -> must load vcs:target:main including a.txt & b.txt.
    const explicitView = render(
      <DiffReviewPanel
        active
        scope={{ ...baseSessionScope, sessionId: 'session-explicit-plugin' }}
        builtInSource={builtIn}
        registry={registry}
      />
    )
    await waitFor(() => expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Compare branch'))
    await user.click(screen.getByTestId('diff-scope-picker'))
    await user.click(await screen.findByRole('menuitemradio', { name: /Working tree/ }))
    await waitFor(() => expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Working tree'))

    listFilesMock.mockClear()
    explicitView.rerender(
      <DiffReviewPanel
        active
        scope={{ ...baseSessionScope, sessionId: 'session-explicit-plugin' }}
        builtInSource={builtIn}
        registry={registry}
        targetRequest={{ seq: 2, target: { kind: 'scope', scopeId: 'vcs:target:main' } }}
      />
    )
    await waitFor(() => expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Compare branch'))
    await waitFor(() => expect(listFilesMock).toHaveBeenCalledWith(expect.anything(), 'vcs:target:main'))
    expect(sectionFor('a.txt')).toBeDefined()
    expect(sectionFor('b.txt')).toBeDefined()

    // 3. Remember a historical commit, then remove that commit from history -> reopening must not jump to an unrelated replacement commit.
    await user.click(screen.getByTestId('diff-scope-picker'))
    await screen.findByTestId('diff-scope-commits-trigger')
    await selectSubmenuRadioItem(user, 'diff-scope-commits-trigger', 'Git · aaa1111 First')
    await waitFor(() => expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('aaa1111'))
    explicitView.unmount()

    historyCommits = [{ id: 'vcs:commit:bbb2222', kind: 'snapshot', group: 'history', label: 'Git · bbb2222 Second' }]
    render(
      <DiffReviewPanel
        active
        scope={{ ...baseSessionScope, sessionId: 'session-explicit-plugin' }}
        builtInSource={builtIn}
        registry={registry}
      />
    )
    // Falls back to global non-history preference (Working tree), never to unrelated commit bbb2222.
    await waitFor(() => expect(screen.getByTestId('diff-scope-picker')).toHaveTextContent('Working tree'))
    expect(screen.getByTestId('diff-scope-picker')).not.toHaveTextContent('bbb2222')
  })
})
