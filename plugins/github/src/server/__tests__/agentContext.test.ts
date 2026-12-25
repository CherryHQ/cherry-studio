import { describe, expect, it, vi } from 'vitest'

import { createGitHubAgentContextProvider } from '../agentContext'
import type { GitHubAdapter } from '../githubAdapter'
import type { WorkspaceGitHubStatus } from '../rpcContract'
import { DEFAULT_GITHUB_SETTINGS } from '../settings'

function status(overrides?: Partial<WorkspaceGitHubStatus>): WorkspaceGitHubStatus {
  return {
    isGitRepo: true,
    isGitHubRepo: true,
    host: 'github.com',
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    branch: 'feat/test',
    defaultBranch: 'main',
    targetBranch: 'main',
    isDefaultBranch: false,
    hasUpstream: true,
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    workingTreeClean: true,
    hasConflicts: false,
    ghInstalled: true,
    ghAuthenticated: true,
    pr: {
      number: 7,
      title: 'Support gh CLI',
      state: 'OPEN',
      isDraft: false,
      url: 'https://github.com/CherryHQ/cherry-studio/pull/7',
      headRefName: 'feat/test',
      baseRefName: 'main',
      reviewDecision: null,
      checksTotal: 1,
      checksPassed: 0,
      checksFailed: 1,
      checksPending: 0
    },
    ...overrides
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const callCtx = {
  signal: new AbortController().signal,
  pluginId: 'builtin.github',
  generation: 1
}

describe('createGitHubAgentContextProvider', () => {
  it('does not block the first slow lookup and serves the cached PR on the next turn', async () => {
    const pending = deferred<WorkspaceGitHubStatus>()
    const getWorkspaceStatus = vi.fn(() => pending.promise)
    const provider = createGitHubAgentContextProvider({ getWorkspaceStatus } as unknown as GitHubAdapter, {
      initialWaitMs: 5
    })

    const first = await provider({ workspacePath: '/repo' }, callCtx)
    expect(first).toBeNull()
    expect(getWorkspaceStatus).toHaveBeenCalledTimes(1)

    pending.resolve(status())
    const second = await vi.waitFor(async () => {
      const item = await provider({ workspacePath: '/repo' }, callCtx)
      if (!item) throw new Error('Expected cached PR context')
      expect(item.id).toBe('github.pr')
      return item
    })
    expect(second.content).toContain('#7 "Support gh CLI"')
    expect(second.content).toContain('1 failed')
    expect(getWorkspaceStatus).toHaveBeenCalledTimes(1)
  })

  it('serves a stale item immediately while refreshing in the background', async () => {
    let now = 1_000
    const first = deferred<WorkspaceGitHubStatus>()
    const second = deferred<WorkspaceGitHubStatus>()
    const getWorkspaceStatus = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const provider = createGitHubAgentContextProvider({ getWorkspaceStatus } as unknown as GitHubAdapter, {
      freshTtlMs: 100,
      staleTtlMs: 500,
      initialWaitMs: 5,
      now: () => now
    })

    await provider({ workspacePath: '/repo' }, callCtx)
    first.resolve(status())
    const initial = await vi.waitFor(async () => {
      const item = await provider({ workspacePath: '/repo' }, callCtx)
      if (!item) throw new Error('Expected cached PR context')
      expect(item.id).toBe('github.pr')
      return item
    })

    now += 200
    const stale = await provider({ workspacePath: '/repo' }, callCtx)
    expect(stale).toBe(initial)
    expect(getWorkspaceStatus).toHaveBeenCalledTimes(2)

    second.resolve(status({ pr: { ...status().pr!, number: 8, title: 'Fresh PR' } }))
    const refreshed = await vi.waitFor(async () => {
      const item = await provider({ workspacePath: '/repo' }, callCtx)
      if (!item) throw new Error('Expected refreshed PR context')
      expect(item.content).toContain('#8 "Fresh PR"')
      return item
    })
    expect(refreshed.content).toContain('#8 "Fresh PR"')
    expect(getWorkspaceStatus).toHaveBeenCalledTimes(2)
  })

  it('skips lookup when context injection is disabled', async () => {
    const getWorkspaceStatus = vi.fn()
    const provider = createGitHubAgentContextProvider({ getWorkspaceStatus } as unknown as GitHubAdapter, {
      getSettings: async () => ({ ...DEFAULT_GITHUB_SETTINGS, agentInjectContext: false })
    })

    expect(await provider({ workspacePath: '/repo' }, callCtx)).toBeNull()
    expect(getWorkspaceStatus).not.toHaveBeenCalled()
  })
})
