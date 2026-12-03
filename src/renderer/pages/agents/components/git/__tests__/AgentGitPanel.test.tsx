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
  it('supports narrow master-detail diff navigation, persistent check state, binary summary fallback, and undo', async () => {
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

    // Both files default-checked on mount, and narrow mode starts in the file list view.
    const fileCheckbox = screen.getByRole('checkbox', {
      name: 'agent.git.changes.select_file:{"path":"src/app.ts"}'
    })
    expect(fileCheckbox).toBeChecked()
    expect(screen.queryByTestId('agent-git-diff-view')).toBeNull()

    // Clicking a file opens its full-height Unified Diff with a back button.
    await user.click(screen.getByRole('option', { name: 'src/app.ts' }))
    expect(await screen.findByTestId('agent-git-diff-view')).toHaveTextContent('+console.log("hi")')
    const backBtn = screen.getByTestId('agent-git-diff-back')
    await user.click(backBtn)

    // Unchecking a file keeps it unchecked across status refreshes while new files default checked.
    await user.click(
      screen.getByRole('checkbox', {
        name: 'agent.git.changes.select_file:{"path":"src/app.ts"}'
      })
    )
    expect(
      screen.getByRole('checkbox', {
        name: 'agent.git.changes.select_file:{"path":"src/app.ts"}'
      })
    ).not.toBeChecked()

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

    // Selecting binary file opens diff view with summary-only fallback card, and undo works from the header.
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

  it('renders side-by-side split layout without back button in wide mode', async () => {
    render(
      <AgentGitPanel
        workspaceId="ws-1"
        workspaceType="user"
        isWide
        status={createStatus()}
        loading={false}
        error={null}
        revision={1}
        onRefresh={vi.fn()}
      />
    )

    expect(screen.getByTestId('agent-git-split-layout')).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'src/app.ts' })).toBeInTheDocument()
    expect(await screen.findByTestId('agent-git-diff-view')).toHaveTextContent('+console.log("hi")')
    expect(screen.queryByTestId('agent-git-diff-back')).toBeNull()
  })

  it('renders hierarchical tree by default, supports folder tri-state selection, filtering, and flat toggle', async () => {
    const user = userEvent.setup()
    const manyFiles = [
      'src/nested/deep/a.ts',
      'src/nested/deep/b.ts',
      'docs/guide.md',
      'docs/api.md',
      'tests/app.test.ts',
      'README.md'
    ].map((path) => ({
      path,
      indexStatus: '.',
      worktreeStatus: 'M',
      kind: 'modified' as const,
      hasStagedChanges: false,
      hasUnstagedChanges: true,
      hasMixedChanges: false,
      undoStrategy: 'restore_head' as const
    }))

    render(
      <AgentGitPanel
        workspaceId="ws-1"
        workspaceType="user"
        status={createStatus({ files: manyFiles })}
        loading={false}
        error={null}
        revision={1}
        onRefresh={vi.fn()}
      />
    )

    // Tree view is enabled by default, compacting single-child folder chains and placing root files directly at depth 0.
    expect(screen.getByTestId('agent-git-folder-row-src/nested/deep')).toHaveTextContent('src/nested/deep')
    expect(screen.queryByTestId('agent-git-folder-row-root')).toBeNull()
    expect(screen.getByRole('option', { name: 'README.md' })).toBeInTheDocument()

    // Unchecking a folder checkbox unchecks all descendant files without affecting other folders.
    const docsFolderCheckbox = () =>
      screen.getByRole('checkbox', { name: 'agent.git.changes.select_folder:{"path":"docs"}' })
    expect(docsFolderCheckbox()).toBeChecked()
    await user.click(docsFolderCheckbox())

    const guideCheckbox = screen.getByRole('checkbox', {
      name: 'agent.git.changes.select_file:{"path":"docs/guide.md"}'
    })
    const apiCheckbox = screen.getByRole('checkbox', {
      name: 'agent.git.changes.select_file:{"path":"docs/api.md"}'
    })
    const deepACheckbox = screen.getByRole('checkbox', {
      name: 'agent.git.changes.select_file:{"path":"src/nested/deep/a.ts"}'
    })
    expect(docsFolderCheckbox()).not.toBeChecked()
    expect(guideCheckbox).not.toBeChecked()
    expect(apiCheckbox).not.toBeChecked()
    expect(deepACheckbox).toBeChecked()

    // Checking one child sets parent folder checkbox to indeterminate; clicking again checks the whole folder.
    await user.click(guideCheckbox)
    expect(docsFolderCheckbox()).toHaveAttribute('data-state', 'indeterminate')
    await user.click(docsFolderCheckbox())
    expect(docsFolderCheckbox()).toBeChecked()
    expect(apiCheckbox).toBeChecked()

    // Folder header collapses and expands child rows.
    const docsFolder = screen.getByTestId('agent-git-folder-row-docs')
    await user.click(docsFolder)
    expect(screen.queryByRole('option', { name: 'docs/guide.md' })).toBeNull()
    await user.click(docsFolder)
    expect(screen.getByRole('option', { name: 'docs/guide.md' })).toBeInTheDocument()

    // Filter narrows visible tree rows and shows empty state when nothing matches.
    const filterInput = screen.getByTestId('agent-git-filter-input')
    await user.type(filterInput, 'docs/')
    expect(screen.getByRole('option', { name: 'docs/guide.md' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'src/nested/deep/a.ts' })).toBeNull()

    await user.clear(filterInput)
    await user.type(filterInput, 'nonexistent-xyz')
    expect(screen.getByText('agent.git.changes.filter_empty')).toBeInTheDocument()

    // Clearing filter and toggling switches from tree view to flat list.
    await user.clear(filterInput)
    await user.click(screen.getByTestId('agent-git-group-toggle'))
    expect(screen.queryByTestId('agent-git-folder-row-docs')).toBeNull()
    expect(screen.getByRole('option', { name: 'docs/guide.md' })).toBeInTheDocument()
  })

  it('switches branches, disables branches active in other worktrees, and opens dirty-switch action options dialog', async () => {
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

    // Triggering create with dirty-tree error opens the interactive action options dialog.
    mocks.ipcRequest.mockRejectedValueOnce(new IpcError(gitChangesErrorCodes.GIT_CHANGES_BRANCH_DIRTY, 'Dirty tree'))
    await user.click(screen.getByTestId('agent-git-branch-trigger'))
    await user.type(await screen.findByLabelText('agent.git.branch.new_placeholder'), 'feat/new-branch')
    await user.click(screen.getByTestId('agent-git-branch-create-btn'))

    expect(await screen.findByTestId('agent-git-branch-dirty-dialog')).toBeInTheDocument()

    // Carry option retries with dirtyStrategy: 'carry' and surfaces conflict guidance if it conflicts.
    mocks.ipcRequest.mockRejectedValueOnce(new IpcError(gitChangesErrorCodes.GIT_CHANGES_BRANCH_DIRTY, 'Conflict'))
    await user.click(screen.getByTestId('agent-git-dirty-carry'))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('git.changes.switch_branch', {
        workspaceId: 'ws-wt',
        branch: 'feat/new-branch',
        create: true,
        dirtyStrategy: 'carry'
      })
    )
    expect(mocks.toastError).toHaveBeenCalledWith('agent.git.branch.error_carry_conflict:{"branch":"feat/new-branch"}')
    expect(screen.getByTestId('agent-git-branch-dirty-dialog')).toBeInTheDocument()

    // Stash option retries with dirtyStrategy: 'stash', shows stashed toast, and closes dialog.
    mocks.ipcRequest.mockResolvedValueOnce({ branch: 'feat/new-branch', created: true, stashed: true })
    await user.click(screen.getByTestId('agent-git-dirty-stash'))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('git.changes.switch_branch', {
        workspaceId: 'ws-wt',
        branch: 'feat/new-branch',
        create: true,
        dirtyStrategy: 'stash'
      })
    )
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      'agent.git.branch.stashed_created_success:{"branch":"feat/new-branch"}'
    )
    expect(screen.queryByTestId('agent-git-branch-dirty-dialog')).toBeNull()
  })

  it('shows Git stash entries when working tree is clean and supports pop and confirmed drop', async () => {
    const onRefresh = vi.fn()
    const user = userEvent.setup()

    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'git.changes.stash_pop' || route === 'git.changes.stash_drop') {
        return { ref: 'stash@{0}' }
      }
      return null
    })

    render(
      <AgentGitPanel
        workspaceId="ws-1"
        workspaceType="user"
        status={createStatus({
          files: [],
          stashes: [{ ref: 'stash@{0}', message: 'WIP on main: cherry: auto-stash before switching to feat' }]
        })}
        loading={false}
        error={null}
        revision={1}
        onRefresh={onRefresh}
      />
    )

    expect(screen.getByTestId('agent-git-stash-list')).toBeInTheDocument()
    const row = screen.getByTestId('agent-git-stash-row')
    expect(row).toHaveTextContent('stash@{0}')
    expect(row).toHaveTextContent('main')

    await user.click(screen.getByTestId('agent-git-stash-pop-stash@{0}'))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('git.changes.stash_pop', {
        workspaceId: 'ws-1',
        ref: 'stash@{0}'
      })
    )
    expect(onRefresh).toHaveBeenCalledTimes(1)

    await user.click(screen.getByTestId('agent-git-stash-drop-stash@{0}'))
    expect(await screen.findByText('agent.git.stash.drop_title')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'agent.git.stash.drop_confirm' }))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('git.changes.stash_drop', {
        workspaceId: 'ws-1',
        ref: 'stash@{0}'
      })
    )
    expect(onRefresh).toHaveBeenCalledTimes(2)
  })
})
