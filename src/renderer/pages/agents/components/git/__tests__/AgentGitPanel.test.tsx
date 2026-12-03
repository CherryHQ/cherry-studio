import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { gitChangesErrorCodes } from '@shared/ipc/errors/gitChanges'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { GitChangesStatus, GitFileDiff } from '@shared/ipc/schemas/gitChanges'

import { AgentGitPanel } from '../AgentGitPanel'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn(),
  invalidate: vi.fn(async () => {}),
  toastSuccess: vi.fn(),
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
    error: mocks.toastError,
    warning: vi.fn(),
    info: vi.fn()
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}))

function createStatus(overrides: Partial<GitChangesStatus> = {}): GitChangesStatus {
  return {
    isGitRepo: true,
    gitAvailable: true,
    repoRoot: '/repos/app',
    kind: 'main',
    branch: 'main',
    headOid: 'abc123',
    isUnborn: false,
    isDetached: false,
    upstream: 'origin/main',
    ahead: 1,
    behind: 0,
    mergeInProgress: false,
    rebaseInProgress: false,
    hasRemote: true,
    defaultRemote: 'origin',
    files: [
      {
        path: 'src/app.ts',
        indexStatus: '.',
        worktreeStatus: 'M',
        kind: 'modified',
        hasStagedChanges: false,
        hasUnstagedChanges: true,
        hasMixedChanges: false,
        undoStrategy: 'restore_head'
      },
      {
        path: 'notes/new.md',
        indexStatus: '?',
        worktreeStatus: '?',
        kind: 'untracked',
        hasStagedChanges: false,
        hasUnstagedChanges: false,
        hasMixedChanges: false,
        undoStrategy: 'trash_untracked'
      }
    ],
    branches: [
      { name: 'main', fullRef: 'refs/heads/main', isCurrent: true, isRemote: false },
      { name: 'feat/ui', fullRef: 'refs/heads/feat/ui', isCurrent: false, isRemote: false },
      {
        name: 'feat/busy-wt',
        fullRef: 'refs/heads/feat/busy-wt',
        isCurrent: false,
        isRemote: false,
        checkedOutInOtherWorktree: true
      }
    ],
    ...overrides
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.ipcRequest.mockImplementation(async (route: string, input: { path?: string }) => {
    if (route === 'git.changes.diff') {
      const diff: GitFileDiff =
        input.path === 'notes/new.md'
          ? {
              path: 'notes/new.md',
              summaryOnly: true,
              summaryReason: 'binary',
              fileSizeBytes: 2048,
              isUntracked: true,
              isUnbornHead: false,
              patch: '',
              additions: 0,
              deletions: 0
            }
          : {
              path: input.path ?? 'src/app.ts',
              summaryOnly: false,
              fileSizeBytes: 128,
              lineCount: 4,
              isUntracked: false,
              isUnbornHead: false,
              patch: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,2 @@\n+console.log("hi")\n',
              additions: 1,
              deletions: 0
            }
      return diff
    }
    if (route === 'git.changes.undo') {
      return { path: input.path ?? '', strategy: 'restore_head', trashedPaths: [] }
    }
    if (route === 'git.changes.switch_branch') {
      return { branch: 'feat/ui', created: false }
    }
    return null
  })
})

describe('AgentGitPanel', () => {
  it('auto-checks changed files, renders Unified Diff and summary-only fallbacks, and confirms undo', async () => {
    const onRefresh = vi.fn()
    const user = userEvent.setup()

    const initialStatus = createStatus()
    const { rerender } = render(
      <AgentGitPanel
        workspaceId="ws-1"
        workspaceType="user"
        status={initialStatus}
        loading={false}
        error={null}
        revision={1}
        onRefresh={onRefresh}
      />
    )

    // Both files default-checked on mount, and first file diff is shown.
    const fileCheckbox = screen.getByRole('checkbox', {
      name: 'agent.git.changes.select_file:{"path":"src/app.ts"}'
    })
    expect(fileCheckbox).toBeChecked()
    expect(await screen.findByTestId('agent-git-diff-view')).toHaveTextContent('+console.log("hi")')

    // Unchecking a file keeps it unchecked across status refreshes while new files default checked.
    await user.click(fileCheckbox)
    expect(fileCheckbox).not.toBeChecked()

    rerender(
      <AgentGitPanel
        workspaceId="ws-1"
        workspaceType="user"
        status={createStatus({
          files: [
            ...initialStatus.files,
            {
              path: 'src/extra.ts',
              indexStatus: 'A',
              worktreeStatus: '.',
              kind: 'added',
              hasStagedChanges: true,
              hasUnstagedChanges: false,
              hasMixedChanges: false,
              undoStrategy: 'unstage_and_trash'
            }
          ]
        })}
        loading={false}
        error={null}
        revision={2}
        onRefresh={onRefresh}
      />
    )

    expect(
      screen.getByRole('checkbox', { name: 'agent.git.changes.select_file:{"path":"src/app.ts"}' })
    ).not.toBeChecked()
    expect(
      screen.getByRole('checkbox', { name: 'agent.git.changes.select_file:{"path":"src/extra.ts"}' })
    ).toBeChecked()

    // Selecting binary file shows summary-only fallback card.
    await user.click(screen.getByRole('option', { name: /notes\/new\.md/ }))
    expect(await screen.findByTestId('agent-git-diff-summary')).toHaveTextContent(
      'agent.git.diff.summary_reason.binary'
    )

    // Request undo on notes/new.md shows trash strategy description and executes IPC on confirm.
    await user.click(screen.getByRole('button', { name: 'agent.git.undo.file_action:{"path":"notes/new.md"}' }))
    expect(await screen.findByText('agent.git.undo.confirm_trash')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'agent.git.undo.confirm' }))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('git.changes.undo', {
        workspaceId: 'ws-1',
        path: 'notes/new.md'
      })
    )
    expect(onRefresh).toHaveBeenCalled()
  })

  it('switches branches, disables branches active in other worktrees, and surfaces dirty errors via toast', async () => {
    const onRefresh = vi.fn()
    const user = userEvent.setup()

    render(
      <AgentGitPanel
        workspaceId="ws-wt"
        workspaceType="worktree"
        status={createStatus()}
        loading={false}
        error={null}
        revision={1}
        onRefresh={onRefresh}
      />
    )

    await user.click(screen.getByTestId('agent-git-branch-trigger'))
    const otherWorktreeBranch = await screen.findByRole('button', { name: /feat\/busy-wt/ })
    expect(otherWorktreeBranch).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'feat/ui' }))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('git.changes.switch_branch', {
        workspaceId: 'ws-wt',
        branch: 'feat/ui'
      })
    )
    expect(mocks.invalidate).toHaveBeenCalledWith(['/agent-sessions'])
    expect(onRefresh).toHaveBeenCalled()

    // Triggering create with dirty-tree error maps error code to localized toast.
    mocks.ipcRequest.mockRejectedValueOnce(new IpcError(gitChangesErrorCodes.GIT_CHANGES_BRANCH_DIRTY, 'Dirty tree'))
    await user.click(screen.getByTestId('agent-git-branch-trigger'))
    await user.type(await screen.findByLabelText('agent.git.branch.new_placeholder'), 'feat/new-branch')
    await user.click(screen.getByTestId('agent-git-branch-create-btn'))

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('agent.git.branch.error_dirty'))
  })
})
