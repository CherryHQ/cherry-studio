import { beforeEach, describe, expect, it, vi } from 'vitest'

import { GitChangesError } from '@main/services/git'
import type * as GitModule from '@main/services/git'
import { gitChangesErrorCodes } from '@shared/ipc/errors/gitChanges'

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  getFileDiff: vi.fn(),
  undoFile: vi.fn(),
  commit: vi.fn(),
  push: vi.fn(),
  generateCommitMessage: vi.fn(),
  switchBranch: vi.fn()
}))

vi.mock('@main/services/git', async (importOriginal) => {
  const actual = await importOriginal<typeof GitModule>()
  return {
    ...actual,
    gitChangesService: {
      getStatus: mocks.getStatus,
      getFileDiff: mocks.getFileDiff,
      undoFile: mocks.undoFile,
      commit: mocks.commit,
      push: mocks.push,
      generateCommitMessage: mocks.generateCommitMessage,
      switchBranch: mocks.switchBranch
    }
  }
})

import { gitChangesHandlers } from '../gitChanges'

const ctx = { senderId: 'w1' }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gitChangesHandlers', () => {
  it('maps GitChangesError into IpcError with code and structured details', async () => {
    mocks.commit.mockRejectedValue(
      new GitChangesError(gitChangesErrorCodes.GIT_CHANGES_MIXED_STAGED_WARNING, 'Mixed staged/unstaged changes', {
        paths: ['src/index.ts']
      })
    )

    await expect(
      gitChangesHandlers['git.changes.commit'](
        { workspaceId: 'ws-1', message: 'msg', paths: [{ path: 'src/index.ts' }] },
        ctx
      )
    ).rejects.toMatchObject({
      code: gitChangesErrorCodes.GIT_CHANGES_MIXED_STAGED_WARNING,
      data: { paths: ['src/index.ts'] }
    })
  })

  it('delegates all 7 git.changes.* routes cleanly', async () => {
    mocks.getStatus.mockResolvedValue({ isGitRepo: false, gitAvailable: false, files: [], branches: [] })
    mocks.getFileDiff.mockResolvedValue({
      path: 'a.ts',
      summaryOnly: false,
      isUntracked: false,
      isUnbornHead: false,
      patch: '',
      additions: 1,
      deletions: 0
    })
    mocks.undoFile.mockResolvedValue({ path: 'a.ts', strategy: 'restore_head', trashedPaths: [] })
    mocks.commit.mockResolvedValue({ commitHash: 'abc', shortHash: 'abc', branch: 'main', committedPaths: ['a.ts'] })
    mocks.push.mockResolvedValue({ remote: 'origin', branch: 'main', stdout: '', stderr: '' })
    mocks.generateCommitMessage.mockResolvedValue({ message: 'feat: update a', truncated: false })
    mocks.switchBranch.mockResolvedValue({ branch: 'feat/x', created: true })

    expect((await gitChangesHandlers['git.changes.status']({ workspaceId: 'ws-1' }, ctx)).isGitRepo).toBe(false)
    expect((await gitChangesHandlers['git.changes.diff']({ workspaceId: 'ws-1', path: 'a.ts' }, ctx)).path).toBe('a.ts')
    expect((await gitChangesHandlers['git.changes.undo']({ workspaceId: 'ws-1', path: 'a.ts' }, ctx)).strategy).toBe(
      'restore_head'
    )
    expect(
      (
        await gitChangesHandlers['git.changes.commit'](
          { workspaceId: 'ws-1', message: 'msg', paths: [{ path: 'a.ts' }] },
          ctx
        )
      ).shortHash
    ).toBe('abc')
    expect((await gitChangesHandlers['git.changes.push']({ workspaceId: 'ws-1' }, ctx)).remote).toBe('origin')
    expect(
      (
        await gitChangesHandlers['git.changes.generate_commit_message'](
          { workspaceId: 'ws-1', paths: [{ path: 'a.ts' }] },
          ctx
        )
      ).message
    ).toBe('feat: update a')
    expect(
      (
        await gitChangesHandlers['git.changes.switch_branch'](
          { workspaceId: 'ws-1', branch: 'feat/x', create: true },
          ctx
        )
      ).created
    ).toBe(true)
  })
})
