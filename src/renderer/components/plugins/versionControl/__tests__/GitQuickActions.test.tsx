// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ButtonHTMLAttributes, ReactNode, TextareaHTMLAttributes } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

import { GitQuickActions } from '../GitQuickActions'

const mockStatus = vi.fn()
const mockCommit = vi.fn()
const mockPush = vi.fn()
const mockPull = vi.fn()
const mockNotify = vi.fn()

const mockRpcClient = {
  changes: {
    status: (...args: unknown[]) => mockStatus(...args),
    commit: (...args: unknown[]) => mockCommit(...args),
    push: (...args: unknown[]) => mockPush(...args),
    pull: (...args: unknown[]) => mockPull(...args)
  }
}

vi.mock('@renderer/hooks/plugins/pluginScope', () => ({
  useWindow: () => ({ notify: mockNotify }),
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}))

vi.mock('@cherrystudio/ui', () => ({
  Button: ({
    children,
    type = 'button',
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { size?: string; variant?: string }) => (
    <button type={type} {...props}>
      {children}
    </button>
  ),
  Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
    open ? <div data-testid="mock-dialog">{children}</div> : null,
  DialogContent: ({ children }: { children?: ReactNode; className?: string }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  Label: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  Textarea: {
    Input: (props: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />
  }
}))

const sessionScope = {
  sessionId: 'sess-1',
  workspaceId: 'ws-1',
  workspacePath: '/repo',
  isStreaming: false
}

function makeStatus(overrides?: Record<string, unknown>) {
  return {
    head: { kind: 'branch' as const, name: 'feat/quick' },
    upstream: 'origin/feat/quick',
    ahead: 0,
    behind: 0,
    dirtyCount: 1,
    stagedCount: 0,
    unstagedCount: 1,
    untrackedCount: 0,
    hasConflicts: false,
    ...overrides
  }
}

describe('GitQuickActions', () => {
  beforeEach(() => {
    mockStatus.mockReset()
    mockCommit.mockReset()
    mockPush.mockReset()
    mockPull.mockReset()
    mockNotify.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it('hides when the working tree is synced with no changes', async () => {
    mockStatus.mockResolvedValue(makeStatus({ dirtyCount: 0, unstagedCount: 0 }))
    render(<GitQuickActions scope={sessionScope} />)
    await act(async () => {})
    expect(screen.queryByTestId('vcs-quick-actions')).toBeNull()
  })

  it('commits from the dialog and notifies VCS subscribers', async () => {
    mockStatus.mockResolvedValue(makeStatus())
    mockCommit.mockResolvedValue({ sha: 'abcdef1234567890' })

    render(<GitQuickActions scope={sessionScope} />)
    await waitFor(() => expect(screen.getByTestId('vcs-quick-commit-btn')).toBeTruthy())
    expect(screen.getByText('changes.file_count:{"count":1}')).toBeTruthy()

    fireEvent.click(screen.getByTestId('vcs-quick-commit-btn'))
    fireEvent.change(screen.getByPlaceholderText('changes.commit.placeholder'), {
      target: { value: 'feat: quick commit' }
    })
    mockStatus.mockResolvedValue(makeStatus({ dirtyCount: 0, unstagedCount: 0 }))
    await act(async () => {
      fireEvent.click(screen.getByTestId('vcs-quick-dialog-submit'))
    })

    expect(mockCommit).toHaveBeenCalledWith({ workspacePath: '/repo', message: 'feat: quick commit' })
    expect(mockPush).not.toHaveBeenCalled()
    expect(mockNotify).toHaveBeenCalledWith({ level: 'success', title: 'changes.commit.success:{"sha":"abcdef1"}' })
    expect(screen.queryByTestId('mock-dialog')).toBeNull()
  })

  it('commits then pushes with upstream setup in commit & push mode', async () => {
    mockStatus
      .mockResolvedValueOnce(makeStatus({ upstream: null }))
      .mockResolvedValueOnce(makeStatus({ upstream: null }))
      .mockResolvedValueOnce(makeStatus({ upstream: null, ahead: 1, dirtyCount: 0, unstagedCount: 0 }))
      .mockResolvedValueOnce(makeStatus({ upstream: null }))
      .mockResolvedValue(makeStatus({ upstream: null }))
    mockCommit.mockResolvedValue({ sha: '1234567890abcdef' })
    mockPush.mockResolvedValue({ ok: true })

    render(<GitQuickActions scope={sessionScope} />)
    await waitFor(() => expect(screen.getByTestId('vcs-quick-commit-push-btn')).toBeTruthy())

    fireEvent.click(screen.getByTestId('vcs-quick-commit-push-btn'))
    fireEvent.change(screen.getByPlaceholderText('changes.commit.placeholder'), { target: { value: 'feat: push it' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('vcs-quick-dialog-submit'))
    })

    expect(mockCommit).toHaveBeenCalledWith({ workspacePath: '/repo', message: 'feat: push it' })
    expect(mockPush).toHaveBeenCalledWith({ workspacePath: '/repo', branch: 'feat/quick', setUpstream: true })
  })

  it('uses the dedicated notification key for a local publish target', async () => {
    const user = userEvent.setup()
    mockStatus.mockResolvedValue(makeStatus({ upstream: null, dirtyCount: 0, unstagedCount: 0 }))
    mockPush.mockRejectedValue(
      new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'fallback', { data: { reason: 'local_publish_target' } })
    )

    render(<GitQuickActions scope={sessionScope} />)
    await user.click(await screen.findByRole('button', { name: 'changes.quick.publish' }))

    await waitFor(() =>
      expect(mockNotify).toHaveBeenCalledWith({
        level: 'error',
        title: 'changes.toast.action_failed',
        description: 'changes.push.local_target'
      })
    )
  })

  it('pushes pending commits directly when the tree is clean', async () => {
    mockStatus.mockResolvedValue(makeStatus({ ahead: 2, dirtyCount: 0, unstagedCount: 0 }))
    mockPush.mockResolvedValue({ ok: true })

    render(<GitQuickActions scope={sessionScope} />)
    await waitFor(() => expect(screen.getByTestId('vcs-quick-push-btn')).toBeTruthy())
    expect(screen.queryByTestId('vcs-quick-commit-btn')).toBeNull()

    await act(async () => {
      fireEvent.click(screen.getByTestId('vcs-quick-push-btn'))
    })

    expect(mockPush).toHaveBeenCalledWith({ workspacePath: '/repo', branch: 'feat/quick', setUpstream: false })
    expect(mockNotify).toHaveBeenCalledWith({ level: 'success', title: 'changes.toast.action_success' })
  })

  it('pulls directly when behind and shows conflicts without commit buttons', async () => {
    mockStatus.mockResolvedValue(makeStatus({ behind: 3 }))
    mockPull.mockResolvedValue({ ok: true })
    const { unmount } = render(<GitQuickActions scope={sessionScope} />)
    await waitFor(() => expect(screen.getByTestId('vcs-quick-pull-btn')).toBeTruthy())

    await act(async () => {
      fireEvent.click(screen.getByTestId('vcs-quick-pull-btn'))
    })
    expect(mockPull).toHaveBeenCalledWith({ workspacePath: '/repo' })
    expect(mockNotify).toHaveBeenCalledWith({ level: 'success', title: 'changes.toast.pull_success' })
    unmount()

    mockStatus.mockResolvedValue(makeStatus({ hasConflicts: true, dirtyCount: 2 }))
    render(<GitQuickActions scope={sessionScope} />)
    await waitFor(() => expect(screen.getByText('changes.commit.conflicts')).toBeTruthy())
    expect(screen.queryByTestId('vcs-quick-commit-btn')).toBeNull()
  })
})
