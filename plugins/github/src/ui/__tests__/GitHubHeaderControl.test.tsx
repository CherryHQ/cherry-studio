// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  MouseEvent,
  ReactElement,
  ReactNode,
  TextareaHTMLAttributes
} from 'react'
import { cloneElement, isValidElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { WorkspaceGitHubStatus } from '../../server/rpcContract'
import { dispatchGitHubWorkspaceRefresh } from '../events'
import { GitHubHeaderControl } from '../GitHubHeaderControl'

const mockWorkspaceStatus = vi.fn()
const mockRunStacked = vi.fn()
const mockPull = vi.fn()
const mockNotify = vi.fn()
const mockOpenRightPanel = vi.fn()

const mockRpcClient = {
  workspace: {
    status: (...args: unknown[]) => mockWorkspaceStatus(...args)
  },
  action: {
    runStacked: (...args: unknown[]) => mockRunStacked(...args),
    pull: (...args: unknown[]) => mockPull(...args)
  }
}

vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  useHostActions: () => ({ notify: mockNotify, openExternalUrl: vi.fn() }),
  useOptionalPluginUiHostBridge: () => null,
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@cherrystudio/plugin-sdk/ui/agent', () => ({
  useAgentSessionActions: () => ({
    openRightPanel: mockOpenRightPanel,
    openDiffReview: vi.fn(),
    openFileInEditor: vi.fn(),
    sendAgentPrompt: vi.fn()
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
  const Badge = ({ children, className }: { children?: ReactNode; className?: string; variant?: string }) => (
    <span className={className}>{children}</span>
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
  const DropdownMenu = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const DropdownMenuTrigger = ({ children, asChild }: { children: ReactNode; asChild?: boolean }) => {
    if (asChild && isValidElement(children)) {
      const child = children as ReactElement<{ onClick?: (e: MouseEvent) => void }>
      // eslint-disable-next-line @eslint-react/no-clone-element -- test stub reproduces Radix asChild slot
      return cloneElement(child, {})
    }
    return <button type="button">{children}</button>
  }
  const DropdownMenuContent = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const DropdownMenuItem = ({
    children,
    disabled,
    onSelect
  }: {
    children?: ReactNode
    disabled?: boolean
    onSelect?: () => void
  }) => (
    <button type="button" disabled={disabled} onClick={() => onSelect?.()}>
      {children}
    </button>
  )
  const DropdownMenuLabel = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const DropdownMenuSeparator = () => <hr />
  const Input = (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />
  const Label = ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  )
  const Textarea = {
    Input: (props: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />
  }

  return {
    Badge,
    Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
    Skeleton: () => <div />,
    Button,
    Checkbox,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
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
    mockWorkspaceStatus.mockReset()
    mockRunStacked.mockReset()
    mockPull.mockReset()
    mockNotify.mockReset()
    mockOpenRightPanel.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it('drops delayed cross-workspace status responses so an older workspace cannot overwrite default-branch state', async () => {
    let resolveWsA!: (status: WorkspaceGitHubStatus) => void
    let resolveWsB!: (status: WorkspaceGitHubStatus) => void

    mockWorkspaceStatus
      .mockImplementationOnce(
        () =>
          new Promise<WorkspaceGitHubStatus>((resolve) => {
            resolveWsA = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<WorkspaceGitHubStatus>((resolve) => {
            resolveWsB = resolve
          })
      )

    const { rerender } = render(<GitHubHeaderControl scope={{ sessionId: 's1', workspacePath: '/ws-a' } as never} />)

    rerender(<GitHubHeaderControl scope={{ sessionId: 's1', workspacePath: '/ws-b' } as never} />)

    await act(async () => {
      resolveWsB(makeStatus({ branch: 'main', isDefaultBranch: true, dirtyCount: 1, workingTreeClean: false }))
    })
    await waitFor(() => expect(screen.getByText('main')).toBeTruthy())

    // Late arrival for workspace A on a feature branch must be ignored
    await act(async () => {
      resolveWsA(makeStatus({ branch: 'feat/ws-a', isDefaultBranch: false, dirtyCount: 1, workingTreeClean: false }))
    })

    expect(screen.getByText('main')).toBeTruthy()
    fireEvent.click(screen.getByTestId('github-quick-action-btn'))
    expect(screen.getByText('guard.default_branch.title')).toBeTruthy()
  })

  it('dispatches push-only action with expectedBranch when clicking Push, and honors prDefaultDraft in Create PR dialog', async () => {
    mockWorkspaceStatus.mockResolvedValue(
      makeStatus({ branch: 'feat/push-only', ahead: 2, dirtyCount: 0, prDefaultDraft: true })
    )
    mockRunStacked.mockResolvedValue({
      ok: true,
      branch: 'feat/push-only',
      committed: false,
      pushed: true,
      summary: 'pushed'
    })

    render(<GitHubHeaderControl scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByTestId('github-quick-action-btn')).toBeTruthy())

    fireEvent.click(screen.getByTestId('github-quick-action-btn'))
    await waitFor(() =>
      expect(mockRunStacked).toHaveBeenCalledWith(
        expect.objectContaining({
          workspacePath: '/ws',
          action: 'push',
          expectedBranch: 'feat/push-only',
          featureBranch: false
        })
      )
    )

    fireEvent.click(screen.getByRole('button', { name: 'header.quick.create_pr' }))
    const checkbox = screen.getByTestId<HTMLInputElement>('mock-checkbox')
    expect(checkbox.checked).toBe(true)
  })

  it('closes open action or guard dialogs and requires reconfirmation when active branch changes before submit', async () => {
    mockWorkspaceStatus.mockResolvedValueOnce(
      makeStatus({ branch: 'feat/original', isDefaultBranch: false, dirtyCount: 1, workingTreeClean: false })
    )
    render(<GitHubHeaderControl scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('feat/original')).toBeTruthy())

    // Open Commit & Push dialog while on feat/original
    fireEvent.click(screen.getByTestId('github-quick-action-btn'))
    expect(screen.getByTestId('mock-dialog')).toBeTruthy()

    // Branch switches externally to default branch before user submits
    mockWorkspaceStatus.mockResolvedValueOnce(
      makeStatus({ branch: 'main', isDefaultBranch: true, dirtyCount: 1, workingTreeClean: false })
    )
    await act(async () => {
      dispatchGitHubWorkspaceRefresh('/ws')
    })

    await waitFor(() => expect(screen.getByText('main')).toBeTruthy())
    expect(screen.queryByTestId('mock-dialog')).toBeNull()
    expect(mockRunStacked).not.toHaveBeenCalled()
    expect(mockNotify).toHaveBeenCalledWith({ level: 'warn', title: 'toast.branch_changed_reconfirm' })

    // Re-triggering now opens the Default Branch Guard instead of submitting on main
    fireEvent.click(screen.getByTestId('github-quick-action-btn'))
    expect(screen.getByText('guard.default_branch.title')).toBeTruthy()

    // Switching branches again while Default Branch Guard is open closes the guard and warns too
    mockNotify.mockClear()
    mockWorkspaceStatus.mockResolvedValueOnce(
      makeStatus({ branch: 'feat/next', isDefaultBranch: false, dirtyCount: 1, workingTreeClean: false })
    )
    await act(async () => {
      dispatchGitHubWorkspaceRefresh('/ws')
    })

    await waitFor(() => expect(screen.getByText('feat/next')).toBeTruthy())
    expect(screen.queryByTestId('mock-dialog')).toBeNull()
    expect(mockNotify).toHaveBeenCalledWith({ level: 'warn', title: 'toast.branch_changed_reconfirm' })
  })
})
