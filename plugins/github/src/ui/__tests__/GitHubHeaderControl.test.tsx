// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  useCallback,
  useEffect,
  useReducer,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes
} from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { WorkspaceGitHubStatus } from '../../server/rpcContract'
import { dispatchGitHubWorkspaceRefresh } from '../events'
import { workspaceStatusCache } from '../githubDataCache'
import { GitHubHeaderControl } from '../GitHubHeaderControl'

const mockWorkspaceStatus = vi.fn()
const mockRunStacked = vi.fn()
const mockNotify = vi.fn()
const mockOpenRightPanel = vi.fn()

const mockRpcClient = {
  workspace: {
    status: (...args: unknown[]) => mockWorkspaceStatus(...args)
  },
  action: {
    runStacked: (...args: unknown[]) => mockRunStacked(...args)
  }
}

const mockQueryStore = vi.hoisted(() => new Map<string, { data?: unknown; error?: unknown }>())

function useMockPluginQuery<T>(options: {
  key: string
  fetcher: (context: { signal: AbortSignal; force: boolean }) => Promise<T>
}) {
  const [, force] = useReducer((value: number) => value + 1, 0)
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    void options
      .fetcher({ signal: controller.signal, force: false })
      .then((data) => {
        if (!active) return
        mockQueryStore.set(options.key, { data })
        force()
      })
      .catch((error) => {
        if (!active) return
        mockQueryStore.set(options.key, { error })
        force()
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [options.key])
  const refresh = useCallback(
    async (refreshOptions?: { force?: boolean }) => {
      const data = await options.fetcher({
        signal: new AbortController().signal,
        force: refreshOptions?.force !== false
      })
      mockQueryStore.set(options.key, { data })
      force()
      return data
    },
    [options.key]
  )
  const current = mockQueryStore.get(options.key)
  return {
    data: current?.data as T | undefined,
    error: current?.error,
    isLoading: false,
    isFetching: false,
    refresh
  }
}

vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  useWindow: () => ({ notify: mockNotify, openExternalUrl: vi.fn(async () => {}) }),
  usePluginEvent: () => {},
  usePluginQuery: useMockPluginQuery,
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}))

vi.mock('@cherrystudio/plugin-sdk/ui/agent', () => ({
  useAgentSessionActions: () => ({
    openRightPanel: mockOpenRightPanel,
    openDiffReview: vi.fn(),
    openFileInEditor: vi.fn()
  })
}))

vi.mock('@cherrystudio/ui', () => {
  const Button = ({
    children,
    type = 'button',
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { size?: string; variant?: string }) => (
    <button type={type} {...props}>
      {children}
    </button>
  )
  const Checkbox = ({ checked, onCheckedChange }: { checked?: boolean; onCheckedChange?: (next: boolean) => void }) => (
    <input
      type="checkbox"
      data-testid="mock-checkbox"
      checked={Boolean(checked)}
      onChange={(e) => onCheckedChange?.(e.target.checked)}
    />
  )
  const Dialog = ({ children, open }: { children?: ReactNode; open?: boolean }) =>
    open ? <div data-testid="mock-dialog">{children}</div> : null
  const DialogContent = ({ children }: { children?: ReactNode; className?: string }) => <div>{children}</div>
  const DialogDescription = ({ children }: { children?: ReactNode }) => <p>{children}</p>
  const DialogFooter = ({ children }: { children?: ReactNode; className?: string }) => <div>{children}</div>
  const DialogHeader = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const DialogTitle = ({ children }: { children?: ReactNode }) => <h2>{children}</h2>
  const Input = (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />
  const Label = ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  )
  const Textarea = {
    Input: (props: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />
  }

  return {
    Button,
    Checkbox,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    Input,
    Label,
    Textarea
  }
})

function makeStatus(overrides?: Partial<WorkspaceGitHubStatus>): WorkspaceGitHubStatus {
  return {
    isGitRepo: true,
    isGitHubRepo: true,
    host: 'github.com',
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    branch: 'feat/test',
    defaultBranch: 'main',
    isDefaultBranch: false,
    hasUpstream: true,
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    workingTreeClean: true,
    hasConflicts: false,
    ghInstalled: true,
    ghAuthenticated: true,
    prDefaultDraft: false,
    prDefaultMergeMethod: 'squash',
    pr: null,
    ...overrides
  }
}

describe('GitHubHeaderControl', () => {
  beforeEach(() => {
    mockQueryStore.clear()
    workspaceStatusCache.clear()
    mockWorkspaceStatus.mockReset()
    mockRunStacked.mockReset()
    mockNotify.mockReset()
    mockOpenRightPanel.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it('hides outside GitHub repositories', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus({ isGitHubRepo: false }))
    render(<GitHubHeaderControl scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await act(async () => {})
    expect(screen.queryByTestId('github-quick-action-btn')).toBeNull()
  })

  it('opens the PR panel for an existing open PR', async () => {
    mockWorkspaceStatus.mockResolvedValue(
      makeStatus({
        pr: {
          number: 42,
          title: 'Add PR actions',
          state: 'OPEN',
          isDraft: false,
          url: 'https://github.com/CherryHQ/cherry-studio/pull/42',
          headRefName: 'feat/test',
          baseRefName: 'main',
          reviewDecision: null,
          checksTotal: 1,
          checksPassed: 1,
          checksFailed: 0,
          checksPending: 0
        }
      })
    )
    render(<GitHubHeaderControl scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('PR #42')).toBeTruthy())

    fireEvent.click(screen.getByTestId('github-quick-action-btn'))
    expect(mockOpenRightPanel).toHaveBeenCalledWith('github-pr')
    expect(screen.queryByText('header.quick.create_pr')).toBeNull()
  })

  it('opens the PR panel instead of the dialog when gh is unavailable', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus({ ghInstalled: false, ghAuthenticated: false }))
    render(<GitHubHeaderControl scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('header.quick.create_pr')).toBeTruthy())

    fireEvent.click(screen.getByTestId('github-quick-action-btn'))
    expect(mockOpenRightPanel).toHaveBeenCalledWith('github-pr')
    expect(screen.queryByTestId('mock-dialog')).toBeNull()
  })

  it('submits commit_push_pr with expected branch and honors prDefaultDraft', async () => {
    mockWorkspaceStatus.mockResolvedValue(
      makeStatus({ branch: 'feat/create', dirtyCount: 1, workingTreeClean: false, prDefaultDraft: true })
    )
    mockRunStacked.mockResolvedValue({
      ok: true,
      branch: 'feat/create',
      committed: true,
      pushed: true,
      prUrl: 'https://github.com/CherryHQ/cherry-studio/pull/9',
      prNumber: 9,
      summary: 'committed, pushed, opened PR #9'
    })

    render(<GitHubHeaderControl scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByTestId('github-quick-action-btn')).toBeTruthy())

    fireEvent.click(screen.getByTestId('github-quick-action-btn'))
    expect(screen.getByTestId<HTMLInputElement>('mock-checkbox').checked).toBe(true)

    fireEvent.change(screen.getByLabelText('dialog.pr_title_label'), { target: { value: 'feat: add PR flow' } })
    const submitButton = screen.getByRole<HTMLButtonElement>('button', { name: 'dialog.create_pr.submit' })
    await waitFor(() => expect(submitButton.disabled).toBe(false))
    await act(async () => {
      fireEvent.click(submitButton)
    })

    expect(mockRunStacked).toHaveBeenCalledWith(
      expect.objectContaining({
        workspacePath: '/ws',
        sessionId: 's1',
        action: 'commit_push_pr',
        expectedBranch: 'feat/create',
        featureBranch: false,
        prTitle: 'feat: add PR flow',
        draft: true
      })
    )
    expect(mockOpenRightPanel).toHaveBeenCalledWith('github-pr')
  })

  it('guards create PR on the default branch and carries the feature-branch choice', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus({ branch: 'main', isDefaultBranch: true }))
    render(<GitHubHeaderControl scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('header.quick.create_pr')).toBeTruthy())

    fireEvent.click(screen.getByTestId('github-quick-action-btn'))
    expect(screen.getByText('guard.default_branch.title:{"branch":"main"}')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'guard.default_branch.checkout_feature' }))
    expect(screen.getByText('dialog.description_new_branch')).toBeTruthy()

    mockRunStacked.mockResolvedValue({
      ok: true,
      branch: 'feat/main-fix',
      createdBranch: 'feat/main-fix',
      committed: true,
      pushed: true,
      summary: 'opened PR'
    })
    fireEvent.change(screen.getByLabelText('dialog.pr_title_label'), { target: { value: 'Fix main' } })
    const submitButton = screen.getByRole<HTMLButtonElement>('button', { name: 'dialog.create_pr.submit' })
    await waitFor(() => expect(submitButton.disabled).toBe(false))
    await act(async () => {
      fireEvent.click(submitButton)
    })

    expect(mockRunStacked).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'commit_push_pr', featureBranch: true })
    )
  })

  it('closes open dialogs and requires reconfirmation when the active branch changes', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus({ branch: 'feat/original', dirtyCount: 1 }))
    render(<GitHubHeaderControl scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('header.quick.create_pr')).toBeTruthy())

    fireEvent.click(screen.getByTestId('github-quick-action-btn'))
    expect(screen.getByTestId('mock-dialog')).toBeTruthy()

    mockWorkspaceStatus.mockResolvedValue(makeStatus({ branch: 'feat/other', dirtyCount: 1 }))
    await act(async () => {
      dispatchGitHubWorkspaceRefresh('/ws')
    })

    await waitFor(() => expect(screen.queryByTestId('mock-dialog')).toBeNull())
    expect(mockNotify).toHaveBeenCalledWith({ level: 'warn', title: 'toast.branch_changed_reconfirm' })
    expect(mockRunStacked).not.toHaveBeenCalled()
  })
})
