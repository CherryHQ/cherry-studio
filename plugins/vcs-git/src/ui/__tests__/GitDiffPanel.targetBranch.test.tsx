// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GitRefItem } from '../../server/rpcContract'
import { GitDiffPanel } from '../GitDiffPanel'

const mockResolveTargetBranch = vi.fn()
const mockSetTargetBranch = vi.fn()
const mockGetCurrentBranch = vi.fn()
const mockCommits = vi.fn()
const mockTurns = vi.fn()
const mockSummary = vi.fn()
const mockFileDiff = vi.fn()
const mockNotify = vi.fn()

const mockRpc = {
  changes: {
    resolveTargetBranch: (...args: unknown[]) => mockResolveTargetBranch(...args),
    setTargetBranch: (...args: unknown[]) => mockSetTargetBranch(...args),
    commits: (...args: unknown[]) => mockCommits(...args),
    turns: (...args: unknown[]) => mockTurns(...args),
    summary: (...args: unknown[]) => mockSummary(...args),
    fileDiff: (...args: unknown[]) => mockFileDiff(...args)
  },
  worktree: {
    getCurrentBranch: (...args: unknown[]) => mockGetCurrentBranch(...args)
  }
}

vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  PluginDiffView: () => <div data-testid="mock-diff-view" />,
  useWindow: () => ({ notify: mockNotify, openExternalUrl: vi.fn(async () => {}) }),
  usePluginEvent: () => {},
  usePluginRpcClient: () => mockRpc,
  usePluginTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@cherrystudio/ui', () => {
  const Button = ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  )
  return {
    Button,
    DropdownMenu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuItem: ({ children, onSelect }: { children?: ReactNode; onSelect?: () => void }) => (
      <button type="button" onClick={() => onSelect?.()}>
        {children}
      </button>
    ),
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuSub: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuSubContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuSubTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    EmptyState: ({ title }: { title: string }) => <div>{title}</div>,
    ScrollArea: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>
  }
})

let latestOnSelect: ((item: GitRefItem) => void) | null = null

vi.mock('../GitRefPickerPopover', () => ({
  GitRefPickerPopover: ({
    activeRef,
    triggerText,
    triggerTestId,
    onSelect
  }: {
    activeRef?: string
    triggerText: string
    triggerTestId: string
    onSelect: (item: GitRefItem) => void
  }) => {
    latestOnSelect = onSelect
    return (
      <button type="button" data-testid={triggerTestId} data-active-ref={activeRef}>
        {triggerText}
      </button>
    )
  }
}))

const REF_RELEASE_1: GitRefItem = {
  ref: 'refs/remotes/origin/release-1',
  name: 'origin/release-1',
  kind: 'remote',
  isCurrent: false,
  isDefault: false,
  isWorktree: false
}

const REF_RELEASE_2: GitRefItem = {
  ref: 'refs/remotes/origin/release-2',
  name: 'origin/release-2',
  kind: 'remote',
  isCurrent: false,
  isDefault: false,
  isWorktree: false
}

describe('GitDiffPanel target branch persistence (C2)', () => {
  beforeEach(() => {
    latestOnSelect = null
    mockResolveTargetBranch.mockReset()
    mockSetTargetBranch.mockReset()
    mockGetCurrentBranch.mockReset()
    mockCommits.mockReset()
    mockTurns.mockReset()
    mockSummary.mockReset()
    mockFileDiff.mockReset()
    mockNotify.mockReset()

    mockResolveTargetBranch.mockResolvedValue({ branch: 'refs/heads/main' })
    mockGetCurrentBranch.mockResolvedValue({ branch: 'feat/x' })
    mockCommits.mockResolvedValue([])
    mockTurns.mockResolvedValue([])
    mockSummary.mockResolvedValue([])
  })

  afterEach(() => {
    cleanup()
  })

  it('keeps confirmed target while save is in flight and restores confirmed target with error notification on failure', async () => {
    let rejectSave!: (err: Error) => void
    mockSetTargetBranch.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSave = reject
        })
    )

    render(<GitDiffPanel active panelId="vcs-changes" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByTestId('vcs-diff-base-ref-picker').textContent).toBe('main'))

    act(() => {
      latestOnSelect?.(REF_RELEASE_1)
    })

    await waitFor(() => expect(mockSetTargetBranch).toHaveBeenCalledTimes(1))

    // Before persistence succeeds, the picker must still show the confirmed target rather than an unconfirmed ref.
    expect(screen.getByTestId('vcs-diff-base-ref-picker').getAttribute('data-active-ref')).toBe('refs/heads/main')
    expect(screen.getByTestId('vcs-diff-base-ref-picker').textContent).toBe('main')

    await act(async () => {
      rejectSave(new Error('disk full'))
    })

    await waitFor(() =>
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'error',
          description: 'disk full'
        })
      )
    )
    expect(screen.getByTestId('vcs-diff-base-ref-picker').getAttribute('data-active-ref')).toBe('refs/heads/main')
  })

  it('serializes rapid target branch selections so an earlier write finishes before the latest write starts', async () => {
    let resolveFirst!: (val: { branch: string }) => void
    let resolveSecond!: (val: { branch: string }) => void
    const callOrder: string[] = []

    mockSetTargetBranch
      .mockImplementationOnce((input: { targetBranch: string }) => {
        callOrder.push(`call:${input.targetBranch}`)
        return new Promise((resolve) => {
          resolveFirst = resolve
        })
      })
      .mockImplementationOnce((input: { targetBranch: string }) => {
        callOrder.push(`call:${input.targetBranch}`)
        return new Promise((resolve) => {
          resolveSecond = resolve
        })
      })

    render(<GitDiffPanel active panelId="vcs-changes" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByTestId('vcs-diff-base-ref-picker').textContent).toBe('main'))

    act(() => {
      latestOnSelect?.(REF_RELEASE_1)
    })
    await waitFor(() => expect(callOrder).toEqual(['call:refs/remotes/origin/release-1']))

    // Second selection arrives while the first write is still in flight; it must queue behind the first write.
    act(() => {
      latestOnSelect?.(REF_RELEASE_2)
    })
    expect(callOrder).toEqual(['call:refs/remotes/origin/release-1'])

    await act(async () => {
      resolveFirst({ branch: REF_RELEASE_1.ref })
    })

    await waitFor(() =>
      expect(callOrder).toEqual(['call:refs/remotes/origin/release-1', 'call:refs/remotes/origin/release-2'])
    )
    // Superseded first save must not prematurely display release-1 while release-2 is pending.
    expect(screen.getByTestId('vcs-diff-base-ref-picker').getAttribute('data-active-ref')).toBe('refs/heads/main')

    await act(async () => {
      resolveSecond({ branch: REF_RELEASE_2.ref })
    })

    await waitFor(() =>
      expect(screen.getByTestId('vcs-diff-base-ref-picker').getAttribute('data-active-ref')).toBe(REF_RELEASE_2.ref)
    )
    expect(screen.getByTestId('vcs-diff-base-ref-picker').textContent).toBe('origin/release-2')
  })
})
