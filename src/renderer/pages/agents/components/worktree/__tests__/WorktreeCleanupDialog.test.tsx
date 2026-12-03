import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'

import { WorktreeCleanupDialog } from '../WorktreeCleanupDialog'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn(),
  invalidate: vi.fn(async () => {}),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useInvalidateCache: () => mocks.invalidate
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    success: mocks.toastSuccess,
    warning: mocks.toastWarning,
    error: mocks.toastError
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}))

beforeEach(() => {
  vi.clearAllMocks()
})

describe('WorktreeCleanupDialog', () => {
  it('pre-checks branch deletion when clean and pushed and removes without force', async () => {
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'git.worktree.inspect_removal') {
        return {
          workspaceId: 'ws-wt',
          workspacePath: '/wt/feat-a',
          branch: 'cherry/feat-a',
          baseRef: 'main',
          branchCreatedByCherry: true,
          alreadyRemoved: false,
          directoryExists: true,
          containedInManagedRoot: true,
          activeSessionIds: [],
          dirtyCount: 0,
          untrackedCount: 0,
          unpushedCount: 0,
          hasUpstream: true,
          isClean: true,
          isPushedOrMerged: true,
          canRemoveWithoutForce: true,
          defaultDeleteBranch: true
        }
      }
      if (route === 'git.worktree.remove') {
        return { workspaceId: 'ws-wt', removed: true, branchDeleted: true }
      }
      return null
    })

    const onRemoved = vi.fn()
    const user = userEvent.setup()
    render(
      <WorktreeCleanupDialog
        open
        workspaceId="ws-wt"
        sessionId="s-1"
        branch="cherry/feat-a"
        onOpenChange={vi.fn()}
        onRemoved={onRemoved}
      />
    )

    const checkbox = await screen.findByRole('checkbox')
    expect(checkbox).toBeChecked()

    await user.click(screen.getByRole('button', { name: 'agent.worktree.cleanup.confirm' }))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('git.worktree.remove', {
        workspaceId: 'ws-wt',
        force: false,
        deleteBranch: true
      })
    )
    expect(onRemoved).toHaveBeenCalledOnce()
  })

  it('warns on dirty and unpushed changes, leaves branch unchecked, and requires force confirm', async () => {
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'git.worktree.inspect_removal') {
        return {
          workspaceId: 'ws-wt',
          workspacePath: '/wt/feat-dirty',
          branch: 'cherry/feat-dirty',
          baseRef: 'main',
          branchCreatedByCherry: true,
          alreadyRemoved: false,
          directoryExists: true,
          containedInManagedRoot: true,
          activeSessionIds: [],
          dirtyCount: 2,
          untrackedCount: 1,
          unpushedCount: 3,
          hasUpstream: false,
          isClean: false,
          isPushedOrMerged: false,
          canRemoveWithoutForce: false,
          defaultDeleteBranch: false
        }
      }
      if (route === 'git.worktree.remove') {
        return { workspaceId: 'ws-wt', removed: true, branchDeleted: false }
      }
      return null
    })

    const user = userEvent.setup()
    render(<WorktreeCleanupDialog open workspaceId="ws-wt" onOpenChange={vi.fn()} />)

    const checkbox = await screen.findByRole('checkbox')
    expect(checkbox).not.toBeChecked()
    expect(screen.getByText(/agent\.worktree\.cleanup\.dirty_warning/)).toBeInTheDocument()
    expect(screen.getByText(/agent\.worktree\.cleanup\.unpushed_warning/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'agent.worktree.cleanup.confirm_force' }))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('git.worktree.remove', {
        workspaceId: 'ws-wt',
        force: true,
        deleteBranch: false
      })
    )
  })

  it('disables confirmation while an active session turn is running', async () => {
    mocks.ipcRequest.mockResolvedValue({
      workspaceId: 'ws-wt',
      workspacePath: '/wt/feat-busy',
      branch: 'cherry/feat-busy',
      baseRef: 'main',
      branchCreatedByCherry: true,
      alreadyRemoved: false,
      directoryExists: true,
      containedInManagedRoot: true,
      activeSessionIds: ['session-1'],
      dirtyCount: 0,
      untrackedCount: 0,
      unpushedCount: 0,
      hasUpstream: true,
      isClean: true,
      isPushedOrMerged: true,
      canRemoveWithoutForce: false,
      defaultDeleteBranch: false
    })

    render(<WorktreeCleanupDialog open workspaceId="ws-wt" onOpenChange={vi.fn()} />)

    expect(await screen.findByText('agent.worktree.cleanup.active_turn')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'agent.worktree.cleanup.confirm_force' })).toBeDisabled()
  })
})
