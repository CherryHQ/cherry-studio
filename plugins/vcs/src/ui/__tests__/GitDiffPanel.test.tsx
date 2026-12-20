// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { VCS_TURN_SNAPSHOTS_UPDATED_EVENT, type VcsTurnSnapshotsUpdatedPayload } from '../../events'
import type { VcsChangedFileDto, VcsCommitDto, VcsFileDiffDto, VcsTurnSnapshotDto } from '../../server/rpcContract'
import { GitDiffPanel } from '../GitDiffPanel'

const mockResolveTargetBranch = vi.fn()
const mockSetTargetBranch = vi.fn()
const mockGetCurrentBranch = vi.fn()
const mockCommits = vi.fn()
const mockTurns = vi.fn()
const mockSummary = vi.fn()
const mockFileDiff = vi.fn()
const mockNotify = vi.fn()

type EventListener = (payload: unknown, scope?: Readonly<Record<string, string>>) => void
const eventListeners = new Map<string, Set<EventListener>>()

function emitPluginEvent(event: string, payload: unknown, scope?: Readonly<Record<string, string>>) {
  for (const listener of eventListeners.get(event) ?? []) {
    listener(payload, scope)
  }
}

const mockRpcClient = {
  worktree: {
    getCurrentBranch: (...args: unknown[]) => mockGetCurrentBranch(...args)
  },
  changes: {
    resolveTargetBranch: (...args: unknown[]) => mockResolveTargetBranch(...args),
    setTargetBranch: (...args: unknown[]) => mockSetTargetBranch(...args),
    commits: (...args: unknown[]) => mockCommits(...args),
    turns: (...args: unknown[]) => mockTurns(...args),
    summary: (...args: unknown[]) => mockSummary(...args),
    fileDiff: (...args: unknown[]) => mockFileDiff(...args)
  }
}

vi.mock('@cherrystudio/plugin-sdk/ui', async () => {
  const react = await import('react')
  return {
    PluginDiffView: ({ source }: { source: { filePath: string; patch: string } }) => (
      <div data-testid={`diff-view:${source.filePath}`}>{source.patch}</div>
    ),
    useWindow: () => ({ notify: mockNotify, openExternalUrl: vi.fn(async () => {}) }),
    usePluginRpcClient: () => mockRpcClient,
    usePluginTranslation: () => ({
      t: (key: string, vars?: Record<string, unknown>) => (vars && 'n' in vars ? `${key}:${String(vars.n)}` : key)
    }),
    usePluginEvent: (event: string, handler: EventListener) => {
      react.useEffect(() => {
        const set = eventListeners.get(event) ?? new Set()
        set.add(handler)
        eventListeners.set(event, set)
        return () => {
          set.delete(handler)
        }
      }, [event, handler])
    }
  }
})

vi.mock('../GitRefPickerPopover', () => ({
  GitRefPickerPopover: () => <div data-testid="ref-picker-stub" />
}))

vi.mock('@cherrystudio/ui', () => ({
  Button: ({ children, type = 'button', ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type={type} {...props}>
      {children}
    </button>
  ),
  DropdownMenu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({
    children,
    disabled,
    onSelect,
    ...props
  }: {
    children?: ReactNode
    disabled?: boolean
    onSelect?: () => void
    'data-testid'?: string
  }) => (
    <button type="button" disabled={disabled} onClick={() => !disabled && onSelect?.()} {...props}>
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuSub: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuSubTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuSubContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyState: ({ title }: { title: string }) => <div>{title}</div>,
  ScrollArea: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>
}))

const sessionScope = {
  sessionId: 'sess-1',
  workspaceId: 'ws-1',
  workspacePath: '/repo',
  isStreaming: false
}

const fourFiles: VcsChangedFileDto[] = [
  { path: 'a.ts', previousPath: null, kind: 'modified', additions: 1, deletions: 0, binary: false },
  { path: 'b.ts', previousPath: null, kind: 'modified', additions: 1, deletions: 0, binary: false },
  { path: 'c.ts', previousPath: null, kind: 'modified', additions: 1, deletions: 0, binary: false },
  { path: 'd.ts', previousPath: null, kind: 'modified', additions: 1, deletions: 0, binary: false }
]

describe('GitDiffPanel', () => {
  beforeEach(() => {
    eventListeners.clear()
    mockResolveTargetBranch.mockReset()
    mockSetTargetBranch.mockReset()
    mockGetCurrentBranch.mockReset()
    mockCommits.mockReset()
    mockTurns.mockReset()
    mockSummary.mockReset()
    mockFileDiff.mockReset()
    mockNotify.mockReset()

    mockResolveTargetBranch.mockResolvedValue({ branch: 'main' })
    mockGetCurrentBranch.mockResolvedValue({ branch: 'main' })
    mockCommits.mockResolvedValue([])
    mockTurns.mockResolvedValue([])
    mockSummary.mockResolvedValue(fourFiles)
  })

  afterEach(() => {
    cleanup()
  })

  it('reloads turns automatically when a delayed VCS snapshot-updated event arrives for the active session', async () => {
    const delayedTurn: VcsTurnSnapshotDto = {
      turnNumber: 2,
      assistantMessageId: 'msg-2',
      sessionId: 'sess-1',
      completeness: 'complete',
      beforeTreeOid: 'tree-1',
      afterTreeOid: 'tree-2',
      status: 'completed',
      startedAt: 1000,
      completedAt: 2000,
      fileCount: 1,
      additions: 3,
      deletions: 1
    }
    mockTurns.mockResolvedValueOnce([]).mockResolvedValueOnce([delayedTurn])

    render(<GitDiffPanel active panelId="vcs-changes" scope={sessionScope} />)

    await waitFor(() => expect(mockTurns).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('vcs-diff-scope-latest-turn').hasAttribute('disabled')).toBe(true)

    // Event for another session must not trigger a reload.
    await act(async () => {
      emitPluginEvent(
        VCS_TURN_SNAPSHOTS_UPDATED_EVENT,
        {
          sessionId: 'sess-other',
          workspacePath: '/other',
          assistantMessageId: 'msg-x'
        } satisfies VcsTurnSnapshotsUpdatedPayload,
        { sessionId: 'sess-other' }
      )
    })
    expect(mockTurns).toHaveBeenCalledTimes(1)

    // Event for this session refreshes turns and enables Last turn.
    await act(async () => {
      emitPluginEvent(
        VCS_TURN_SNAPSHOTS_UPDATED_EVENT,
        {
          sessionId: 'sess-1',
          workspacePath: '/repo',
          assistantMessageId: 'msg-2'
        } satisfies VcsTurnSnapshotsUpdatedPayload,
        { sessionId: 'sess-1' }
      )
    })

    await waitFor(() => expect(mockTurns).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByTestId('vcs-diff-scope-latest-turn').hasAttribute('disabled')).toBe(false))
    expect(screen.getByText('changes.scope.turn_number:2')).toBeTruthy()
  })

  it('recovers cleanly when switching scopes aborts an in-flight diff load and invalidates mutable scope cache on return', async () => {
    const firstWorkingDiff = Promise.withResolvers<VcsFileDiffDto>()
    let workingCalls = 0
    mockFileDiff.mockImplementation((input: { scope: { kind: string }; filePath: string }) => {
      if (input.scope.kind === 'working' && input.filePath === 'a.ts') {
        workingCalls += 1
        if (workingCalls === 1) return firstWorkingDiff.promise
        if (workingCalls === 2) {
          return Promise.resolve({
            path: 'a.ts',
            previousPath: null,
            kind: 'modified',
            binary: false,
            patch: 'patch-v1',
            truncated: false
          })
        }
        return Promise.resolve({
          path: 'a.ts',
          previousPath: null,
          kind: 'modified',
          binary: false,
          patch: 'patch-v2-fresh',
          truncated: false
        })
      }
      return Promise.resolve({
        path: input.filePath,
        previousPath: null,
        kind: 'modified',
        binary: false,
        patch: 'staged-patch',
        truncated: false
      })
    })

    render(<GitDiffPanel active panelId="vcs-changes" scope={sessionScope} />)

    await waitFor(() => expect(screen.getByTitle('a.ts')).toBeTruthy())

    // Expand a.ts in Working -> request 1 is in flight (loading).
    fireEvent.click(screen.getByTitle('a.ts'))
    await waitFor(() => expect(workingCalls).toBe(1))
    expect(screen.getByText('common.loading')).toBeTruthy()

    // Switch Working -> Staged before request 1 finishes, then switch back to Working.
    fireEvent.click(screen.getByText('changes.scope.staged'))
    await waitFor(() =>
      expect(mockSummary).toHaveBeenCalledWith(
        expect.objectContaining({ scope: { kind: 'staged' } }),
        expect.anything()
      )
    )

    fireEvent.click(screen.getByText('changes.scope.working'))
    await waitFor(() => expect(workingCalls).toBe(2))
    await waitFor(() => expect(screen.getByTestId('diff-view:a.ts').textContent).toBe('patch-v1'))

    // Late rejection from aborted first request must not corrupt state.
    firstWorkingDiff.reject(new DOMException('Aborted', 'AbortError'))

    // Switch Working -> Staged -> Working again: mutable scope must invalidate cached patch-v1 and fetch patch-v2-fresh.
    fireEvent.click(screen.getByText('changes.scope.staged'))
    await waitFor(() => expect(mockSummary).toHaveBeenCalledTimes(4))
    fireEvent.click(screen.getByText('changes.scope.working'))
    await waitFor(() => expect(workingCalls).toBe(3))
    await waitFor(() => expect(screen.getByTestId('diff-view:a.ts').textContent).toBe('patch-v2-fresh'))
  })

  it('reuses cached diffs for immutable commit scopes across scope switches', async () => {
    const commit: VcsCommitDto = {
      sha: '111122223333',
      shortSha: '1111222',
      subject: 'Initial commit',
      author: 'Dev',
      authoredAt: Date.now()
    }
    mockCommits.mockResolvedValue([commit])
    mockFileDiff.mockResolvedValue({
      path: 'a.ts',
      previousPath: null,
      kind: 'modified',
      binary: false,
      patch: 'immutable-commit-patch',
      truncated: false
    })

    render(<GitDiffPanel active panelId="vcs-changes" scope={sessionScope} />)

    await waitFor(() => expect(screen.getByText('Initial commit')).toBeTruthy())

    const commitDiffCalls = () =>
      mockFileDiff.mock.calls.filter(([input]) => (input as { scope: { kind: string } }).scope.kind === 'commit').length

    // Switch to Commit and expand a.ts.
    fireEvent.click(screen.getByText('Initial commit'))
    await waitFor(() =>
      expect(mockSummary).toHaveBeenCalledWith(
        expect.objectContaining({ scope: { kind: 'commit', sha: '111122223333' } }),
        expect.anything()
      )
    )
    fireEvent.click(screen.getByTitle('a.ts'))
    await waitFor(() => expect(screen.getByTestId('diff-view:a.ts').textContent).toBe('immutable-commit-patch'))
    expect(commitDiffCalls()).toBe(1)

    // Switch Commit -> Working -> Commit: commit diff must be reused without refetching.
    fireEvent.click(screen.getByText('changes.scope.working'))
    await waitFor(() => expect(mockSummary).toHaveBeenCalledTimes(3))
    fireEvent.click(screen.getByText('Initial commit'))
    await waitFor(() => expect(mockSummary).toHaveBeenCalledTimes(4))
    await waitFor(() => expect(screen.getByTestId('diff-view:a.ts').textContent).toBe('immutable-commit-patch'))
    expect(commitDiffCalls()).toBe(1)
  })

  it('displays incomplete turns as disabled with an incomplete status badge instead of claiming attribution', async () => {
    mockTurns.mockResolvedValue([
      {
        turnNumber: 2,
        assistantMessageId: 'msg-incomplete',
        sessionId: 'sess-1',
        completeness: 'incomplete',
        incompleteReason: 'concurrent-overlap',
        status: 'completed',
        startedAt: 1000,
        completedAt: 2000
      } satisfies VcsTurnSnapshotDto
    ])

    render(<GitDiffPanel active panelId="vcs-changes" scope={sessionScope} />)

    await waitFor(() => expect(screen.getByText('changes.scope.turn_number:2')).toBeTruthy())
    expect(screen.getByTestId('vcs-diff-scope-latest-turn').hasAttribute('disabled')).toBe(true)
    expect(screen.getAllByText('changes.scope.turn_status.incomplete').length).toBeGreaterThanOrEqual(1)
  })
})
