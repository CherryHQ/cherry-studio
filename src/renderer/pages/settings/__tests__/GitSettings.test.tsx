import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { TooltipProvider } from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { GitWorktreeOverview } from '@shared/ipc/schemas/gitWorktree'

import { GitSettings } from '../GitSettings'

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))
vi.mock('@renderer/components/OpenTarget', () => ({
  OpenTargetButton: ({ targetPath }: { targetPath: string }) => (
    <button type="button" data-testid={`open-target-${targetPath}`}>
      Open
    </button>
  )
}))
vi.mock('@renderer/pages/agents/components/worktree', () => ({
  WorktreeCleanupDialog: ({
    open,
    workspaceId,
    branch,
    onRemoved
  }: {
    open: boolean
    workspaceId: string
    branch?: string
    onRemoved?: () => void
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <div data-testid="mock-cleanup-dialog" data-workspace-id={workspaceId} data-branch={branch}>
        <button type="button" onClick={onRemoved}>
          confirm-cleanup
        </button>
      </div>
    ) : null
}))
vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn()
  }
}))
vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const original = await importOriginal<typeof CherryStudioUi>()
  return {
    ...original,
    ScrollArea: ({ children, contentProps }: { children: ReactNode; contentProps?: { className?: string } }) => (
      <div className={contentProps?.className}>{children}</div>
    )
  }
})

const overviewFixture: GitWorktreeOverview = {
  gitAvailable: true,
  gitExecutablePath: '/usr/bin/git',
  gitVersion: 'git version 2.45.0',
  worktreesRoot: '/Users/test/.cherry/worktrees',
  worktrees: [
    {
      workspaceId: 'ws-wt-1',
      workspaceName: 'app (cherry/fix-login)',
      workspacePath: '/Users/test/.cherry/worktrees/app-12345678/cherry-fix-login-aaaa1111',
      parentWorkspaceId: 'ws-main-1',
      parentWorkspaceName: 'app',
      parentWorkspacePath: '/repos/app',
      branch: 'cherry/fix-login',
      baseRef: 'main',
      branchCreatedByCherry: true,
      existsOnDisk: true,
      createdAt: 1700000000000
    }
  ]
}

function renderGitSettings() {
  return render(
    <TooltipProvider>
      <GitSettings />
    </TooltipProvider>
  )
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
})

beforeEach(async () => {
  vi.clearAllMocks()
  MockUsePreferenceUtils.resetMocks()
  MockUsePreferenceUtils.setPreferenceValue('agent.git.branch.dirty_switch_behavior', 'ask')
  MockUsePreferenceUtils.setPreferenceValue('agent.git.changes.default_view', 'tree')
  MockUsePreferenceUtils.setPreferenceValue('agent.git.worktree.branch_prefix', 'cherry/')
  await i18n.changeLanguage('en-us')
})

afterEach(cleanup)

describe('GitSettings', () => {
  it('displays Git CLI availability, worktree root, and managed worktrees, and opens cleanup dialog', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue(overviewFixture)
    const user = userEvent.setup()

    renderGitSettings()

    await waitFor(() => expect(screen.getByTestId('settings-git-cli-status')).toHaveTextContent('Available'))
    expect(screen.getByText('git version 2.45.0 · /usr/bin/git')).toBeInTheDocument()
    expect(screen.getByTestId('settings-git-worktrees-root')).toHaveTextContent('/Users/test/.cherry/worktrees')
    expect(screen.getByTestId('settings-git-worktree-item-ws-wt-1')).toHaveTextContent('cherry/fix-login')

    await user.click(screen.getByTestId('settings-git-cleanup-ws-wt-1'))
    const dialog = screen.getByTestId('mock-cleanup-dialog')
    expect(dialog).toHaveAttribute('data-workspace-id', 'ws-wt-1')
    expect(dialog).toHaveAttribute('data-branch', 'cherry/fix-login')
  })

  it('normalizes and persists default branch prefix on blur', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue({ ...overviewFixture, worktrees: [] })
    const user = userEvent.setup()

    renderGitSettings()
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('git.worktree.overview'))

    const input = screen.getByTestId<HTMLInputElement>('settings-git-branch-prefix-input')
    await user.clear(input)
    await user.type(input, 'team/Dev')
    fireEvent.blur(input)

    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('agent.git.worktree.branch_prefix')).toBe('team/dev/')
    )
    expect(input.value).toBe('team/dev/')
  })

  it('persists dirty switch behavior and default changes layout preferences', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue({ ...overviewFixture, worktrees: [] })
    const user = userEvent.setup()

    renderGitSettings()
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('git.worktree.overview'))

    await user.click(screen.getByTestId('settings-git-dirty-switch-select'))
    await user.click(await screen.findByRole('option', { name: 'Stash and switch' }))
    expect(MockUsePreferenceUtils.getPreferenceValue('agent.git.branch.dirty_switch_behavior')).toBe('stash')

    await user.click(screen.getByTestId('settings-git-changes-view-select'))
    await user.click(await screen.findByRole('option', { name: 'Flat list' }))
    expect(MockUsePreferenceUtils.getPreferenceValue('agent.git.changes.default_view')).toBe('flat')
  })

  it('persists the worktree cleanup preferences', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue({ ...overviewFixture, worktrees: [] })
    const user = userEvent.setup()

    renderGitSettings()
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('git.worktree.overview'))

    await user.click(screen.getByTestId('settings-git-session-delete-select'))
    await user.click(await screen.findByRole('option', { name: 'Keep the copy' }))
    expect(MockUsePreferenceUtils.getPreferenceValue('agent.git.worktree.session_delete_behavior')).toBe('keep')

    await user.click(screen.getByTestId('settings-git-idle-clean-select'))
    await user.click(await screen.findByRole('option', { name: 'After 14 days' }))
    expect(MockUsePreferenceUtils.getPreferenceValue('agent.git.worktree.auto_clean_idle_days')).toBe(14)

    await user.click(screen.getByTestId('settings-git-auto-delete-branch-switch'))
    expect(MockUsePreferenceUtils.getPreferenceValue('agent.git.worktree.auto_clean_delete_branch')).toBe(true)
  })

  it('cleans up safe copies only after confirmation, then reports the outcome and refreshes the list', async () => {
    let cleaned = false
    vi.mocked(ipcApi.request).mockImplementation(async (route: string) => {
      if (route === 'git.worktree.clean_safe') {
        cleaned = true
        return { removedWorkspaceIds: ['ws-wt-1'], keptCount: 2 }
      }
      return cleaned ? { ...overviewFixture, worktrees: [] } : overviewFixture
    })
    const user = userEvent.setup()

    renderGitSettings()
    await screen.findByTestId('settings-git-worktree-item-ws-wt-1')

    await user.click(screen.getByTestId('settings-git-clean-safe'))
    expect(cleaned).toBe(false)
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Clean up safe copies' }))

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Isolated copies removed: 1, kept: 2'))
    expect(await screen.findByTestId('settings-git-worktrees-empty')).toBeInTheDocument()
    expect(screen.getByTestId('settings-git-clean-safe')).toBeDisabled()
  })
})
