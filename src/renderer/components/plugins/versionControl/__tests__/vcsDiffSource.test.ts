import { describe, expect, it, vi } from 'vitest'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import type { AgentDiffSourceContext } from '@renderer/utils/agentPluginSlots'

import {
  notifyVcsChangesUpdated,
  VCS_STAGED_SCOPE_ID,
  VCS_UNSTAGED_SCOPE_ID,
  VCS_WORKING_SCOPE_ID,
  vcsDiffSource
} from '../vcsDiffSource'

const baseScope: AgentSessionScope = {
  sessionId: 'sess-1',
  workspaceId: 'ws-1',
  workspacePath: '/repo',
  isStreaming: false
}

function makeSourceContext(overrides?: {
  workspacePath?: string | null
  turns?: ReturnType<typeof vi.fn>
  status?: ReturnType<typeof vi.fn>
  summary?: ReturnType<typeof vi.fn>
  fileDiff?: ReturnType<typeof vi.fn>
  checkIgnored?: ReturnType<typeof vi.fn>
  commits?: ReturnType<typeof vi.fn>
  resolveTargetBranch?: ReturnType<typeof vi.fn>
  getCurrentBranch?: ReturnType<typeof vi.fn>
  signal?: AbortSignal
  omitRpcClient?: boolean
}): AgentDiffSourceContext {
  const rpc = {
    worktree: {
      getCurrentBranch: overrides?.getCurrentBranch ?? vi.fn().mockResolvedValue({ branch: null })
    },
    changes: {
      turns: overrides?.turns ?? vi.fn().mockResolvedValue([]),
      status: overrides?.status ?? vi.fn(),
      summary: overrides?.summary ?? vi.fn(),
      fileDiff: overrides?.fileDiff ?? vi.fn(),
      checkIgnored: overrides?.checkIgnored ?? vi.fn().mockResolvedValue([]),
      commits: overrides?.commits ?? vi.fn().mockResolvedValue([]),
      resolveTargetBranch: overrides?.resolveTargetBranch ?? vi.fn().mockResolvedValue({ branch: null })
    }
  }

  return {
    scope: {
      ...baseScope,
      workspacePath:
        overrides && overrides.workspacePath !== undefined ? overrides.workspacePath : baseScope.workspacePath
    },
    signal: overrides?.signal,
    ...(overrides?.omitRpcClient
      ? undefined
      : {
          createRpcClient: () => rpc as never
        }),
    t: (key) => `tr:${key}`
  }
}

function makeStatus(
  partial?: Partial<{
    head: { kind: 'branch'; name: string } | { kind: 'detached'; sha: string } | { kind: 'unborn'; name: string }
    dirtyCount: number
    stagedCount: number
    unstagedCount: number
    untrackedCount: number
  }>
) {
  return {
    head: { kind: 'branch' as const, name: 'main' },
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    hasConflicts: false,
    ...partial
  }
}

describe('vcsDiffSource', () => {
  it('returns empty scopes when workspacePath or createRpcClient is missing', async () => {
    await expect(vcsDiffSource.listScopes(makeSourceContext({ workspacePath: null }))).resolves.toEqual([])
    await expect(vcsDiffSource.listScopes(makeSourceContext({ omitRpcClient: true }))).resolves.toEqual([])
  })

  it('returns empty scopes on non-repo/missing-git/cancelled errors and rethrows unexpected errors', async () => {
    const notRepoCtx = makeSourceContext({
      status: vi.fn().mockRejectedValue(new PluginError('GIT_NOT_REPO', 'Not a Git repository'))
    })
    await expect(vcsDiffSource.listScopes(notRepoCtx)).resolves.toEqual([])

    const cancelledCtx = makeSourceContext({
      status: vi.fn().mockRejectedValue(new PluginError(PluginErrorCode.CANCELLED, 'Aborted'))
    })
    await expect(vcsDiffSource.listScopes(cancelledCtx)).resolves.toEqual([])

    const boomCtx = makeSourceContext({
      status: vi.fn().mockRejectedValue(new Error('unexpected failure'))
    })
    await expect(vcsDiffSource.listScopes(boomCtx)).rejects.toThrow('unexpected failure')
  })

  it('uses only completed changed Git tree pairs even when the working tree is clean', async () => {
    const pair = { assistantMessageId: 't:2', beforeTreeOid: 'a'.repeat(40), afterTreeOid: 'b'.repeat(40) }
    const turns = vi
      .fn()
      .mockResolvedValue([
        { ...pair, turnNumber: 2, completeness: 'complete' },
        { completeness: 'incomplete' },
        { ...pair, completeness: 'complete', afterTreeOid: pair.beforeTreeOid }
      ])
    const summary = vi.fn().mockResolvedValue([])
    const ctx = makeSourceContext({ status: vi.fn().mockResolvedValue(makeStatus()), turns, summary })
    expect(await vcsDiffSource.listScopes(ctx)).toEqual([])
    expect(turns).not.toHaveBeenCalled()
    const historyScopes = await vcsDiffSource.listHistoryScopes!(ctx)
    expect(historyScopes).toMatchObject([{ group: 'history', kind: 'turn' }])
    expect(turns).toHaveBeenCalledWith({ workspacePath: '/repo', sessionId: 'sess-1', limit: 30 }, expect.anything())
    await vcsDiffSource.listFiles(ctx, historyScopes[0].id)
    expect(summary).toHaveBeenCalledWith(
      { workspacePath: '/repo', scope: { kind: 'turn', ...pair } },
      expect.anything()
    )
    expect(turns).toHaveBeenCalledTimes(1)
  })

  it('returns clean empty array or dynamic working/staged/unstaged scopes matching repo state', async () => {
    const cleanCtx = makeSourceContext({ status: vi.fn().mockResolvedValue(makeStatus()) })
    await expect(vcsDiffSource.listScopes(cleanCtx)).resolves.toEqual([])

    const unstagedOnlyCtx = makeSourceContext({
      status: vi.fn().mockResolvedValue(makeStatus({ dirtyCount: 2, unstagedCount: 1, untrackedCount: 1 }))
    })
    await expect(vcsDiffSource.listScopes(unstagedOnlyCtx)).resolves.toEqual([
      {
        id: VCS_WORKING_SCOPE_ID,
        kind: 'workspace',
        group: 'workspace',
        label: 'tr:changes.scope.working',
        badge: '2',
        emptyMessage: 'tr:changes.empty'
      }
    ])

    const stagedOnlyCtx = makeSourceContext({
      status: vi.fn().mockResolvedValue(makeStatus({ dirtyCount: 3, stagedCount: 3 }))
    })
    await expect(vcsDiffSource.listScopes(stagedOnlyCtx)).resolves.toEqual([
      {
        id: VCS_WORKING_SCOPE_ID,
        kind: 'workspace',
        group: 'workspace',
        label: 'tr:changes.scope.working',
        badge: '3',
        emptyMessage: 'tr:changes.empty'
      },
      {
        id: VCS_STAGED_SCOPE_ID,
        kind: 'workspace',
        group: 'workspace',
        label: 'tr:changes.scope.staged',
        badge: '3',
        emptyMessage: 'tr:changes.empty'
      }
    ])

    const mixedCtx = makeSourceContext({
      status: vi
        .fn()
        .mockResolvedValue(makeStatus({ dirtyCount: 5, stagedCount: 2, unstagedCount: 2, untrackedCount: 1 }))
    })
    await expect(vcsDiffSource.listScopes(mixedCtx)).resolves.toEqual([
      {
        id: VCS_WORKING_SCOPE_ID,
        kind: 'workspace',
        group: 'workspace',
        label: 'tr:changes.scope.working',
        badge: '5',
        emptyMessage: 'tr:changes.empty'
      },
      {
        id: VCS_STAGED_SCOPE_ID,
        kind: 'workspace',
        group: 'workspace',
        label: 'tr:changes.scope.staged',
        badge: '2',
        emptyMessage: 'tr:changes.empty'
      },
      {
        id: VCS_UNSTAGED_SCOPE_ID,
        kind: 'workspace',
        group: 'workspace',
        label: 'tr:changes.scope.unstaged',
        badge: '3',
        emptyMessage: 'tr:changes.empty'
      }
    ])
  })

  it('adds target-branch and commit scopes and maps their ids back to VCS scopes', async () => {
    const resolveTargetBranch = vi.fn().mockResolvedValue({ branch: 'refs/heads/main' })
    const getCurrentBranch = vi.fn().mockResolvedValue({ branch: 'feat/x' })
    const commits = vi.fn().mockResolvedValue([
      {
        sha: 'abcdef1234567890',
        shortSha: 'abcdef1',
        subject: 'Fix bug',
        author: 'Dev',
        authoredAt: 1000
      }
    ])
    const status = vi
      .fn()
      .mockResolvedValue(makeStatus({ head: { kind: 'branch', name: 'feat/x' }, dirtyCount: 1, unstagedCount: 1 }))
    const summary = vi.fn().mockResolvedValue([])
    const fileDiff = vi.fn().mockResolvedValue({
      path: 'src/a.ts',
      previousPath: null,
      kind: 'modified',
      binary: false,
      patch: '',
      truncated: false
    })
    const ctx = makeSourceContext({ status, resolveTargetBranch, getCurrentBranch, commits, summary, fileDiff })

    const scopes = await vcsDiffSource.listScopes(ctx)
    expect(scopes).toEqual([
      {
        id: 'vcs:target:refs%2Fheads%2Fmain',
        kind: 'comparison',
        group: 'workspace',
        triggerLabel: 'tr:changes.scope.compare_branch',
        label: 'tr:changes.compare_prefix main',
        emptyMessage: 'tr:changes.empty.branch'
      },
      {
        id: VCS_WORKING_SCOPE_ID,
        kind: 'workspace',
        group: 'workspace',
        label: 'tr:changes.scope.working',
        badge: '1',
        emptyMessage: 'tr:changes.empty'
      }
    ])
    expect(resolveTargetBranch).toHaveBeenCalledWith({ workspacePath: '/repo', sessionId: 'sess-1' }, expect.anything())
    expect(getCurrentBranch).not.toHaveBeenCalled()
    expect(commits).not.toHaveBeenCalled()

    const historyScopes = await vcsDiffSource.listHistoryScopes!(ctx)
    expect(historyScopes).toEqual([
      {
        id: 'vcs:commit:abcdef1234567890',
        kind: 'snapshot',
        group: 'history',
        label: 'Git · abcdef1 Fix bug',
        emptyMessage: 'tr:changes.empty.commit'
      }
    ])
    expect(commits).toHaveBeenCalledWith(
      { workspacePath: '/repo', baseRef: 'refs/heads/main', limit: 50 },
      expect.anything()
    )

    await vcsDiffSource.listFiles(ctx, 'vcs:target:refs%2Fheads%2Fmain')
    expect(summary).toHaveBeenLastCalledWith(
      { workspacePath: '/repo', scope: { kind: 'target', targetBranch: 'refs/heads/main' } },
      expect.anything()
    )

    await vcsDiffSource.listFiles(ctx, 'vcs:commit:abcdef1234567890')
    expect(summary).toHaveBeenLastCalledWith(
      { workspacePath: '/repo', scope: { kind: 'commit', sha: 'abcdef1234567890' } },
      expect.anything()
    )

    await vcsDiffSource.loadFileDiff(ctx, 'vcs:target:refs%2Fheads%2Fmain', {
      path: 'src/a.ts',
      previousPath: null,
      kind: 'modified',
      additions: 1,
      deletions: 1,
      binary: false
    })
    expect(fileDiff).toHaveBeenLastCalledWith(
      {
        workspacePath: '/repo',
        scope: { kind: 'target', targetBranch: 'refs/heads/main' },
        filePath: 'src/a.ts',
        kind: 'modified',
        previousPath: null
      },
      expect.anything()
    )
  })

  it('omits the target scope when target equals current and falls back to recent commits when the base range is empty', async () => {
    const commits = vi
      .fn()
      .mockResolvedValue([
        { sha: '1111222233334444', shortSha: '1111222', subject: 'Same branch commit', author: 'Dev', authoredAt: 1 }
      ])
    const sameBranchCtx = makeSourceContext({
      status: vi.fn().mockResolvedValue(makeStatus()),
      resolveTargetBranch: vi.fn().mockResolvedValue({ branch: 'main' }),
      getCurrentBranch: vi.fn().mockResolvedValue({ branch: 'main' }),
      commits
    })

    const sameBranchScopes = await vcsDiffSource.listScopes(sameBranchCtx)
    expect(sameBranchScopes).toEqual([])
    const sameBranchHistory = await vcsDiffSource.listHistoryScopes!(sameBranchCtx)
    expect(sameBranchHistory).toEqual([
      {
        id: 'vcs:commit:1111222233334444',
        kind: 'snapshot',
        group: 'history',
        label: 'Git · 1111222 Same branch commit',
        emptyMessage: 'tr:changes.empty.commit'
      }
    ])
    expect(commits).toHaveBeenCalledWith({ workspacePath: '/repo', limit: 50 }, expect.anything())

    commits.mockReset()
    commits
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { sha: '4444333322221111', shortSha: '4444333', subject: 'Older commit', author: 'Dev', authoredAt: 1 }
      ])
    const fallbackCtx = makeSourceContext({
      status: vi.fn().mockResolvedValue(makeStatus()),
      resolveTargetBranch: vi.fn().mockResolvedValue({ branch: 'refs/heads/main' }),
      getCurrentBranch: vi.fn().mockResolvedValue({ branch: 'feat/x' }),
      commits
    })
    const fallbackScopes = await vcsDiffSource.listHistoryScopes!(fallbackCtx)
    expect(fallbackScopes).toContainEqual({
      id: 'vcs:commit:4444333322221111',
      kind: 'snapshot',
      group: 'history',
      label: 'Git · 4444333 Older commit',
      emptyMessage: 'tr:changes.empty.commit'
    })
    expect(commits).toHaveBeenNthCalledWith(
      1,
      { workspacePath: '/repo', baseRef: 'refs/heads/main', limit: 50 },
      expect.anything()
    )
    expect(commits).toHaveBeenNthCalledWith(2, { workspacePath: '/repo', limit: 30 }, expect.anything())
  })

  it('forwards workspace, scope, filePath, and signal in listFiles and loadFileDiff', async () => {
    const controller = new AbortController()
    const summaryMock = vi.fn().mockResolvedValue([
      {
        path: 'src/renamed.ts',
        previousPath: 'src/old.ts',
        kind: 'renamed',
        additions: 4,
        deletions: 1,
        binary: false
      }
    ])
    const fileDiffMock = vi.fn().mockResolvedValue({
      path: 'src/renamed.ts',
      previousPath: 'src/old.ts',
      kind: 'renamed',
      binary: false,
      patch: '@@ -1 +1 @@\n-old\n+new',
      truncated: false
    })
    const ctx = makeSourceContext({ summary: summaryMock, fileDiff: fileDiffMock, signal: controller.signal })

    const files = await vcsDiffSource.listFiles(ctx, VCS_STAGED_SCOPE_ID)
    expect(summaryMock).toHaveBeenCalledWith(
      { workspacePath: '/repo', scope: { kind: 'staged' } },
      { signal: controller.signal }
    )
    expect(files).toEqual([
      {
        path: 'src/renamed.ts',
        previousPath: 'src/old.ts',
        kind: 'renamed',
        additions: 4,
        deletions: 1,
        binary: false,
        fingerprint: 'renamed:src/old.ts:4:1:0'
      }
    ])

    await expect(vcsDiffSource.listFiles(ctx, 'vcs:unknown')).resolves.toEqual([])

    const diff = await vcsDiffSource.loadFileDiff(ctx, VCS_WORKING_SCOPE_ID, files[0])
    expect(fileDiffMock).toHaveBeenCalledWith(
      {
        workspacePath: '/repo',
        scope: { kind: 'working' },
        filePath: 'src/renamed.ts',
        kind: 'renamed',
        previousPath: 'src/old.ts'
      },
      { signal: controller.signal }
    )
    expect(diff).toEqual({
      format: 'patch',
      path: 'src/renamed.ts',
      previousPath: 'src/old.ts',
      kind: 'renamed',
      binary: false,
      patch: '@@ -1 +1 @@\n-old\n+new',
      truncated: false
    })

    await vcsDiffSource.loadFileDiff(ctx, VCS_WORKING_SCOPE_ID, files[0], { full: true })
    expect(fileDiffMock).toHaveBeenLastCalledWith(
      {
        workspacePath: '/repo',
        scope: { kind: 'working' },
        filePath: 'src/renamed.ts',
        kind: 'renamed',
        previousPath: 'src/old.ts',
        full: true
      },
      { signal: controller.signal }
    )

    const checkIgnored = vi.fn().mockResolvedValue(['.context/cherry-electron-dev/step2.mjs'])
    const ignoreCtx = makeSourceContext({ checkIgnored, signal: controller.signal })
    await expect(
      vcsDiffSource.classifyIgnoredPaths!(ignoreCtx, ['.context/cherry-electron-dev/step2.mjs', 'src/a.ts'])
    ).resolves.toEqual(new Set(['.context/cherry-electron-dev/step2.mjs']))
    expect(checkIgnored).toHaveBeenCalledWith(
      { workspacePath: '/repo', paths: ['.context/cherry-electron-dev/step2.mjs', 'src/a.ts'] },
      { signal: controller.signal }
    )
  })

  it('notifies only matching workspace subscribers and cleans up on unsubscribe', () => {
    const listenerA = vi.fn()
    const listenerB = vi.fn()
    const unsubA = vcsDiffSource.subscribe?.(baseScope, listenerA)
    const unsubB = vcsDiffSource.subscribe?.({ ...baseScope, workspacePath: '/other-repo' }, listenerB)

    notifyVcsChangesUpdated('/repo')
    expect(listenerA).toHaveBeenCalledTimes(1)
    expect(listenerB).not.toHaveBeenCalled()

    unsubA?.()
    notifyVcsChangesUpdated('/repo')
    expect(listenerA).toHaveBeenCalledTimes(1)

    unsubB?.()
  })
})
