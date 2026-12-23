import { describe, expect, it, vi } from 'vitest'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { AgentDiffSourceContext, AgentSessionScope } from '@cherrystudio/plugin-sdk/ui/agent'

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
  signal?: AbortSignal
  omitRpcClient?: boolean
}): AgentDiffSourceContext {
  const rpc = {
    changes: {
      turns: overrides?.turns ?? vi.fn().mockResolvedValue([]),
      status: overrides?.status ?? vi.fn(),
      summary: overrides?.summary ?? vi.fn(),
      fileDiff: overrides?.fileDiff ?? vi.fn()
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
  partial?: Partial<{ dirtyCount: number; stagedCount: number; unstagedCount: number; untrackedCount: number }>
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
    const scopes = await vcsDiffSource.listScopes(ctx)
    expect(scopes).toMatchObject([{ group: 'history', kind: 'turn' }])
    expect(turns).toHaveBeenCalledWith({ workspacePath: '/repo', sessionId: 'sess-1', limit: 30 }, expect.anything())
    await vcsDiffSource.listFiles(ctx, scopes[0].id)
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
      { workspacePath: '/repo', scope: { kind: 'working' }, filePath: 'src/renamed.ts' },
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
      { workspacePath: '/repo', scope: { kind: 'working' }, filePath: 'src/renamed.ts', full: true },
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
