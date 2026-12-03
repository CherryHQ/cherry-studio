import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { TooltipProvider } from '@cherrystudio/ui'

import { AgentWorktreeCreateControl } from '../AgentWorktreeCreateControl'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const mocks = vi.hoisted(() => {
  let progressHandler: ((event: { operationId: string; stage: string; detail?: string }) => void) | undefined
  return {
    ipcRequest: vi.fn(),
    dataApiPost: vi.fn(),
    invalidate: vi.fn(async () => {}),
    toastError: vi.fn(),
    toastInfo: vi.fn(),
    emitProgress: (event: { operationId: string; stage: string; detail?: string }) => progressHandler?.(event),
    setProgressHandler: (cb: typeof progressHandler) => {
      progressHandler = cb
    }
  }
})

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest },
  useIpcOn: (_event: string, handler: (payload: { operationId: string; stage: string }) => void) => {
    mocks.setProgressHandler(handler)
  }
}))

vi.mock('@renderer/data/DataApiService', () => ({
  dataApiService: { post: mocks.dataApiPost }
}))

vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useInvalidateCache: () => mocks.invalidate
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: mocks.toastError,
    info: mocks.toastInfo,
    success: vi.fn(),
    warning: vi.fn()
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

function renderControl(onWorktreeSessionCreated = vi.fn()) {
  return {
    onWorktreeSessionCreated,
    ...render(
      <TooltipProvider>
        <AgentWorktreeCreateControl
          agentId="agent-1"
          workspaceId="ws-1"
          onWorktreeSessionCreated={onWorktreeSessionCreated}
        />
      </TooltipProvider>
    )
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('AgentWorktreeCreateControl', () => {
  it('stays hidden for non-Git workspaces or repos without commits', async () => {
    mocks.ipcRequest.mockResolvedValue({
      isGitRepo: false,
      gitAvailable: false,
      hasCommits: false,
      currentBranch: null,
      defaultBaseRef: null,
      defaultBranchName: '',
      branches: []
    })

    const { container } = renderControl()
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('git.worktree.inspect_workspace', { workspaceId: 'ws-1' })
    )
    expect(container.querySelector('[role="group"]')).toBeNull()
  })

  it('creates an isolated worktree session with custom branch, shows progress, and supports cancellation', async () => {
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'git.worktree.inspect_workspace') {
        return {
          isGitRepo: true,
          gitAvailable: true,
          repoRoot: '/repos/app',
          repoCommonDir: '/repos/app/.git',
          kind: 'main',
          hasCommits: true,
          currentBranch: 'main',
          defaultBaseRef: 'main',
          defaultBranchName: 'cherry/worktree-123',
          branches: [
            { name: 'main', fullRef: 'refs/heads/main', isCurrent: true, isRemote: false },
            { name: 'dev', fullRef: 'refs/heads/dev', isCurrent: false, isRemote: false }
          ]
        }
      }
      if (route === 'git.worktree.cancel_create') {
        return { cancelled: true }
      }
      return null
    })

    let resolvePost!: (session: { id: string }) => void
    mocks.dataApiPost.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePost = resolve
        })
    )

    const user = userEvent.setup()
    const { onWorktreeSessionCreated } = renderControl()

    const isolatedBtn = await screen.findByRole('button', { name: 'agent.worktree.mode.isolated' })
    await user.click(isolatedBtn)

    const branchInput = await screen.findByLabelText('agent.worktree.create.branch_name')
    expect(branchInput).toHaveValue('cherry/worktree-123')
    await user.clear(branchInput)
    await user.type(branchInput, 'feat/custom-copy')

    await user.click(screen.getByRole('button', { name: 'agent.worktree.create.submit' }))

    await waitFor(() => expect(mocks.dataApiPost).toHaveBeenCalledTimes(1))
    const postPayload = mocks.dataApiPost.mock.calls[0][1]
    const operationId = postPayload.body.workspace.operationId
    expect(postPayload.body).toMatchObject({
      agentId: 'agent-1',
      workspace: {
        type: 'worktree',
        parentWorkspaceId: 'ws-1',
        branch: 'feat/custom-copy',
        baseRef: 'main'
      }
    })

    // Stream progress event updates status text; clicking Cancel sends abort IPC.
    mocks.emitProgress({ operationId, stage: 'copying_includes' })
    expect(await screen.findByRole('status')).toHaveTextContent('agent.worktree.progress.copying_includes')

    const progressCancelBtn = screen.getByRole('status').querySelector('button')!
    await user.click(progressCancelBtn)
    await waitFor(() => expect(mocks.ipcRequest).toHaveBeenCalledWith('git.worktree.cancel_create', { operationId }))

    const createdSession = { id: 'session-wt-new' }
    resolvePost(createdSession)
    await waitFor(() => expect(onWorktreeSessionCreated).toHaveBeenCalledWith(createdSession))
  })
})
