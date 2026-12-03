import { beforeEach, describe, expect, it, vi } from 'vitest'

import { GitWorktreeError } from '@main/services/git'
import { gitWorktreeErrorCodes } from '@shared/ipc/errors/gitWorktree'

const { appGetMock } = vi.hoisted(() => ({ appGetMock: vi.fn() }))
vi.mock('@application', () => ({ application: { get: appGetMock } }))

import { gitWorktreeHandlers } from '../gitWorktree'

const gitWorktreeService = {
  inspectWorkspace: vi.fn(),
  cancelCreate: vi.fn(),
  inspectRemoval: vi.fn(),
  removeWorktree: vi.fn(),
  reconcileNow: vi.fn()
}

const ctx = { senderId: 'w1' }

beforeEach(() => {
  vi.clearAllMocks()
  appGetMock.mockImplementation((name: string) => {
    if (name === 'GitWorktreeService') return gitWorktreeService
    throw new Error(`Unexpected application.get(${name})`)
  })
})

describe('gitWorktreeHandlers', () => {
  it('maps GitWorktreeError into IpcError with code and structured details', async () => {
    gitWorktreeService.removeWorktree.mockRejectedValue(
      new GitWorktreeError(gitWorktreeErrorCodes.GIT_WORKTREE_REQUIRES_FORCE, 'Dirty worktree', { dirtyCount: 2 })
    )

    await expect(gitWorktreeHandlers['git.worktree.remove']({ workspaceId: 'ws-1' }, ctx)).rejects.toMatchObject({
      code: gitWorktreeErrorCodes.GIT_WORKTREE_REQUIRES_FORCE,
      data: { dirtyCount: 2 }
    })
  })

  it('delegates inspect_workspace, cancel_create, and reconcile', async () => {
    gitWorktreeService.inspectWorkspace.mockResolvedValue({
      isGitRepo: false,
      gitAvailable: false,
      hasCommits: false,
      currentBranch: null,
      defaultBaseRef: null,
      defaultBranchName: '',
      branches: []
    })
    gitWorktreeService.cancelCreate.mockReturnValue(true)
    gitWorktreeService.reconcileNow.mockResolvedValue({ markedRemovedWorkspaceIds: ['ws-old'], prunedRepoCount: 1 })

    expect((await gitWorktreeHandlers['git.worktree.inspect_workspace']({ workspaceId: 'ws-1' }, ctx)).isGitRepo).toBe(
      false
    )
    expect(await gitWorktreeHandlers['git.worktree.cancel_create']({ operationId: 'op-1' }, ctx)).toEqual({
      cancelled: true
    })
    expect(await gitWorktreeHandlers['git.worktree.reconcile'](undefined, ctx)).toEqual({
      markedRemovedWorkspaceIds: ['ws-old'],
      prunedRepoCount: 1
    })
  })
})
