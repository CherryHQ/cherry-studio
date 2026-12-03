import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { gitChangesErrorCodes } from '@shared/ipc/errors/gitChanges'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { GitChangedFile, GitChangesStatus } from '@shared/ipc/schemas/gitChanges'

import { GitCommitComposer } from '../GitCommitComposer'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn()
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
    warning: vi.fn()
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}))

const modifiedFile: GitChangedFile = {
  path: 'src/app.ts',
  indexStatus: 'M',
  worktreeStatus: 'M',
  kind: 'modified',
  hasStagedChanges: true,
  hasUnstagedChanges: true,
  hasMixedChanges: true,
  undoStrategy: 'restore_head'
}

function makeStatus(overrides: Partial<GitChangesStatus> = {}): GitChangesStatus {
  return {
    isGitRepo: true,
    gitAvailable: true,
    repoRoot: '/repos/app',
    kind: 'main',
    branch: 'feat/demo',
    headOid: 'abc123',
    isUnborn: false,
    isDetached: false,
    upstream: 'origin/feat/demo',
    ahead: 0,
    behind: 0,
    mergeInProgress: false,
    rebaseInProgress: false,
    hasRemote: true,
    defaultRemote: 'origin',
    files: [modifiedFile],
    branches: [],
    ...overrides
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('GitCommitComposer', () => {
  it('generates an AI commit message from checked files and shows truncation notice', async () => {
    mocks.ipcRequest.mockResolvedValue({
      message: 'feat(git-changes): polish panel layout',
      truncated: true
    })

    const user = userEvent.setup()
    render(
      <GitCommitComposer
        workspaceId="ws-1"
        status={makeStatus()}
        checkedFiles={[modifiedFile]}
        modelId="openai::gpt-5"
        onMutationSuccess={vi.fn()}
      />
    )

    await user.click(screen.getByTestId('agent-git-ai-commit-btn'))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('git.changes.generate_commit_message', {
        workspaceId: 'ws-1',
        paths: [{ path: 'src/app.ts' }],
        modelId: 'openai::gpt-5'
      })
    )
    expect(screen.getByLabelText('agent.git.commit.message_label')).toHaveValue(
      'feat(git-changes): polish panel layout'
    )
    expect(mocks.toastInfo).toHaveBeenCalledWith('agent.git.commit.ai_truncated')
  })

  it('prompts on mixed staged/unstaged files, retries with allowMixedStaged, and pushes', async () => {
    let commitCall = 0
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'git.changes.commit') {
        commitCall += 1
        if (commitCall === 1) {
          throw new IpcError(gitChangesErrorCodes.GIT_CHANGES_MIXED_STAGED_WARNING, 'Mixed staged/unstaged', {
            paths: ['src/app.ts']
          })
        }
        return { commitHash: 'abcdef1234', shortHash: 'abcdef1', branch: 'feat/demo', committedPaths: ['src/app.ts'] }
      }
      if (route === 'git.changes.push') {
        return { remote: 'origin', branch: 'feat/demo', stdout: '', stderr: '' }
      }
      return null
    })

    const onMutationSuccess = vi.fn()
    const user = userEvent.setup()
    render(
      <GitCommitComposer
        workspaceId="ws-1"
        status={makeStatus()}
        checkedFiles={[modifiedFile]}
        modelId="openai::gpt-5"
        onMutationSuccess={onMutationSuccess}
      />
    )

    await user.type(screen.getByLabelText('agent.git.commit.message_label'), 'feat: update app')
    await user.click(screen.getByTestId('agent-git-commit-push-btn'))

    expect(await screen.findByText('agent.git.commit.mixed_confirm_title')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'agent.git.commit.mixed_confirm_action' }))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('git.changes.commit', {
        workspaceId: 'ws-1',
        message: 'feat: update app',
        paths: [{ path: 'src/app.ts' }],
        allowMixedStaged: true
      })
    )
    await waitFor(() => expect(mocks.ipcRequest).toHaveBeenCalledWith('git.changes.push', { workspaceId: 'ws-1' }))
    expect(onMutationSuccess).toHaveBeenCalledOnce()
  })

  it('commits the files captured when the mixed warning was raised, not later selections', async () => {
    let commitCall = 0
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'git.changes.commit') {
        commitCall += 1
        if (commitCall === 1) {
          throw new IpcError(gitChangesErrorCodes.GIT_CHANGES_MIXED_STAGED_WARNING, 'Mixed staged/unstaged', {
            paths: ['src/app.ts']
          })
        }
        return { commitHash: 'abcdef1234', shortHash: 'abcdef1', branch: 'feat/demo', committedPaths: ['src/app.ts'] }
      }
      return null
    })
    const status = makeStatus({ hasRemote: false, upstream: null })
    const user = userEvent.setup()
    const { rerender } = render(
      <GitCommitComposer workspaceId="ws-1" status={status} checkedFiles={[modifiedFile]} onMutationSuccess={vi.fn()} />
    )

    await user.type(screen.getByLabelText('agent.git.commit.message_label'), 'feat: update app')
    await user.click(screen.getByTestId('agent-git-commit-only-btn'))
    expect(await screen.findByText('agent.git.commit.mixed_confirm_title')).toBeInTheDocument()

    rerender(
      <GitCommitComposer
        workspaceId="ws-1"
        status={status}
        checkedFiles={[{ ...modifiedFile, path: 'src/other.ts' }]}
        onMutationSuccess={vi.fn()}
      />
    )
    await user.click(screen.getByRole('button', { name: 'agent.git.commit.mixed_confirm_action' }))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('git.changes.commit', {
        workspaceId: 'ws-1',
        message: 'feat: update app',
        paths: [{ path: 'src/app.ts' }],
        allowMixedStaged: true
      })
    )
  })

  it('supports standalone push when ahead > 0 and maps auth, 403, and non-fast-forward push errors', async () => {
    const user = userEvent.setup()

    mocks.ipcRequest.mockRejectedValueOnce(new IpcError(gitChangesErrorCodes.GIT_CHANGES_PUSH_AUTH_FAILED, 'auth'))
    const { rerender } = render(
      <GitCommitComposer
        workspaceId="ws-1"
        status={makeStatus({ files: [], ahead: 2 })}
        checkedFiles={[]}
        onMutationSuccess={vi.fn()}
      />
    )

    await user.click(screen.getByTestId('agent-git-push-only-btn'))
    const authGuidance = await screen.findByTestId('agent-git-push-guidance')
    expect(authGuidance).toHaveTextContent('agent.git.push.error_auth_title')
    expect(authGuidance).toHaveTextContent('gh auth setup-git')

    mocks.ipcRequest.mockRejectedValueOnce(new IpcError(gitChangesErrorCodes.GIT_CHANGES_PUSH_FORBIDDEN, '403'))
    await user.click(screen.getByTestId('agent-git-push-only-btn'))
    expect(await screen.findByTestId('agent-git-push-guidance')).toHaveTextContent(
      'agent.git.push.error_forbidden_title'
    )

    mocks.ipcRequest.mockRejectedValueOnce(
      new IpcError(gitChangesErrorCodes.GIT_CHANGES_PUSH_NON_FAST_FORWARD, 'rejected')
    )
    rerender(
      <GitCommitComposer
        workspaceId="ws-1"
        status={makeStatus({ files: [], ahead: 1 })}
        checkedFiles={[]}
        onMutationSuccess={vi.fn()}
      />
    )
    await user.click(screen.getByTestId('agent-git-push-only-btn'))
    expect(await screen.findByTestId('agent-git-push-guidance')).toHaveTextContent('agent.git.push.error_non_ff_title')
  })

  it('resizes commit message height vertically via drag handle, clamps bounds, and resets on double click', () => {
    render(
      <GitCommitComposer
        workspaceId="ws-1"
        status={makeStatus()}
        checkedFiles={[modifiedFile]}
        onMutationSuccess={vi.fn()}
      />
    )

    const handle = screen.getByTestId('agent-git-commit-resize-handle')
    const textarea = screen.getByLabelText('agent.git.commit.message_label')
    expect(textarea).toHaveStyle({ height: '60px' })

    fireEvent.mouseDown(handle, { clientY: 400 })
    fireEvent.mouseMove(window, { clientY: 280 })
    fireEvent.mouseUp(window)
    expect(textarea).toHaveStyle({ height: '180px' })

    // Dragging downward past minimum height clamps cleanly at 56px.
    fireEvent.mouseDown(handle, { clientY: 200 })
    fireEvent.mouseMove(window, { clientY: 600 })
    fireEvent.mouseUp(window)
    expect(textarea).toHaveStyle({ height: '56px' })

    fireEvent.doubleClick(handle)
    expect(textarea).toHaveStyle({ height: '60px' })
  })
})
