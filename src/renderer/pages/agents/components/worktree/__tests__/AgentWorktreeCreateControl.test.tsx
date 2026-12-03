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

function renderControl(onWorktreeSessionCreated = vi.fn(), variant?: 'segmented' | 'compact') {
  return {
    onWorktreeSessionCreated,
    ...render(
      <TooltipProvider>
        <AgentWorktreeCreateControl
          agentId="agent-1"
          workspaceId="ws-1"
          variant={variant}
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
    let resolveCreate!: (session: { id: string }) => void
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
          defaultStoragePath: '/tmp/cherry/worktrees/app-12345678',
          branches: [
            { name: 'main', fullRef: 'refs/heads/main', isCurrent: true, isRemote: false },
            { name: 'dev', fullRef: 'refs/heads/dev', isCurrent: false, isRemote: false }
          ]
        }
      }
      if (route === 'git.worktree.cancel_create') {
        return { cancelled: true }
      }
      if (route === 'git.worktree.create_session') {
        return new Promise((resolve) => {
          resolveCreate = resolve
        })
      }
      return null
    })

    const user = userEvent.setup()
    const { onWorktreeSessionCreated } = renderControl()

    const isolatedBtn = await screen.findByRole('button', { name: 'agent.worktree.mode.isolated' })
    await user.click(isolatedBtn)

    const branchInput = await screen.findByLabelText('agent.worktree.create.branch_name')
    expect(branchInput).toHaveValue('cherry/worktree-123')
    expect(screen.getByTestId('agent-worktree-storage-path')).toHaveTextContent('/tmp/cherry/worktrees/app-12345678')
    await user.clear(branchInput)
    await user.type(branchInput, 'feat/custom-copy')

    await user.click(screen.getByRole('button', { name: 'agent.worktree.create.submit' }))

    await waitFor(() => expect(mocks.ipcRequest).toHaveBeenCalledWith('git.worktree.create_session', expect.anything()))
    const createInput = mocks.ipcRequest.mock.calls.find(([route]) => route === 'git.worktree.create_session')![1]
    const operationId = createInput.workspace.operationId
    expect(createInput).toMatchObject({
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
    resolveCreate(createdSession)
    await waitFor(() => expect(onWorktreeSessionCreated).toHaveBeenCalledWith(createdSession))
  })

  it('organizes local/remote and prefix groups and filters branches in base-ref picker', async () => {
    const localCodex = [
      'alpha',
      'bravo',
      'charlie',
      'delta',
      'echo',
      'foxtrot',
      'golf',
      'hotel',
      'india',
      'juliet',
      'kilo',
      'lima'
    ].map((suffix) => ({
      name: `codex/${suffix}`,
      fullRef: `refs/heads/codex/${suffix}`,
      isCurrent: false,
      isRemote: false
    }))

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
          defaultBranchName: 'cherry/worktree-999',
          branches: [
            { name: 'main', fullRef: 'refs/heads/main', isCurrent: true, isRemote: false },
            ...localCodex,
            { name: 'origin/main', fullRef: 'refs/remotes/origin/main', isCurrent: false, isRemote: true },
            { name: 'origin/release/v1', fullRef: 'refs/remotes/origin/release/v1', isCurrent: false, isRemote: true },
            { name: 'origin/release/v2', fullRef: 'refs/remotes/origin/release/v2', isCurrent: false, isRemote: true }
          ]
        }
      }
      if (route === 'git.worktree.create_session') {
        return { id: 'session-wt-remote' }
      }
      return null
    })

    const user = userEvent.setup()
    const { onWorktreeSessionCreated } = renderControl()

    await user.click(await screen.findByRole('button', { name: 'agent.worktree.mode.isolated' }))
    await user.click(await screen.findByTestId('agent-worktree-base-ref-trigger'))

    expect(screen.getByTestId('agent-git-branch-section-local')).toHaveTextContent('13')
    expect(screen.getByTestId('agent-git-branch-section-remote')).toHaveTextContent('3')

    // Large sections collapse prefix groups by default and expand on click.
    const codexGroup = screen.getByTestId('agent-git-branch-group-local-codex')
    expect(screen.queryByRole('button', { name: 'codex/alpha' })).toBeNull()
    await user.click(codexGroup)
    expect(screen.getByRole('button', { name: 'codex/alpha' })).toBeInTheDocument()

    // Searching auto-expands matching remote sections & prefix groups and lets users pick a remote base branch.
    await user.type(screen.getByTestId('agent-git-branch-search'), 'release/')
    expect(screen.queryByTestId('agent-git-branch-group-local-codex')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'origin/release/v2' }))

    expect(screen.queryByTestId('agent-git-branch-search')).toBeNull()
    expect(screen.getByTestId('agent-worktree-base-ref-trigger')).toHaveTextContent('origin/release/v2')

    await user.click(screen.getByTestId('agent-worktree-create-submit'))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith(
        'git.worktree.create_session',
        expect.objectContaining({
          workspace: expect.objectContaining({
            type: 'worktree',
            baseRef: 'origin/release/v2'
          })
        })
      )
    )
    expect(onWorktreeSessionCreated).toHaveBeenCalledWith({ id: 'session-wt-remote' })
  })

  it('supports compact mid-conversation variant without segmented current-directory pill', async () => {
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
          defaultBranchName: 'cherry/worktree-mid',
          branches: [{ name: 'main', fullRef: 'refs/heads/main', isCurrent: true, isRemote: false }]
        }
      }
      if (route === 'git.worktree.create_session') {
        return { id: 'session-wt-mid' }
      }
      return null
    })

    const user = userEvent.setup()
    const { onWorktreeSessionCreated } = renderControl(vi.fn(), 'compact')

    const trigger = await screen.findByTestId('agent-worktree-mode-isolated')
    expect(screen.queryByTestId('agent-worktree-mode-current')).toBeNull()

    await user.click(trigger)
    await user.click(await screen.findByTestId('agent-worktree-create-submit'))

    await waitFor(() => expect(mocks.ipcRequest).toHaveBeenCalledWith('git.worktree.create_session', expect.anything()))
    expect(onWorktreeSessionCreated).toHaveBeenCalledWith({ id: 'session-wt-mid' })
  })
})
