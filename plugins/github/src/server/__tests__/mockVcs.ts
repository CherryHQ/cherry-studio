import { vi } from 'vitest'

import { parseTargetBranchRef, type VcsProvider } from '@cherrystudio/plugin-vcs/contract'
interface MockVcsState {
  readonly branch: string | null
  readonly dirtyCount: number
  readonly targetBranch: string | null
  readonly hasConflicts: boolean
}

export function createMockVcs(overrides?: Partial<MockVcsState>): {
  provider: VcsProvider
  checkoutBranch: ReturnType<typeof vi.fn>
  stage: ReturnType<typeof vi.fn>
  commit: ReturnType<typeof vi.fn>
  push: ReturnType<typeof vi.fn>
  pull: ReturnType<typeof vi.fn>
} {
  const state: MockVcsState = {
    branch: 'feat/test-pr',
    dirtyCount: 2,
    targetBranch: 'main',
    hasConflicts: false,
    ...overrides
  }
  const checkoutBranch = vi.fn(async () => {})
  const stage = vi.fn(async () => {})
  const commit = vi.fn(async () => ({ sha: 'a'.repeat(40) }))
  const push = vi.fn(async () => {})
  const pull = vi.fn(async () => {})

  const provider: VcsProvider = {
    id: 'cherry.git',
    detectRepository: vi.fn(async () => ({
      root: '/repo',
      commonDir: '/repo/.git',
      isLinkedWorktree: false,
      remotes: [{ name: 'origin', url: 'git@github.com:CherryHQ/cherry-studio.git' }]
    })),
    getStatus: vi.fn(async () => ({
      head: state.branch
        ? { kind: 'branch' as const, name: state.branch }
        : { kind: 'detached' as const, sha: 'b'.repeat(40) },
      upstream: state.branch ? `origin/${state.branch}` : null,
      ahead: 2,
      behind: 1,
      dirtyCount: state.dirtyCount,
      stagedCount: state.dirtyCount,
      unstagedCount: 0,
      untrackedCount: 0,
      hasConflicts: state.hasConflicts
    })),
    listBranches: vi.fn(async () => []),
    resolveTargetBranch: vi.fn(async () => (state.targetBranch ? parseTargetBranchRef(state.targetBranch) : null)),
    checkoutBranch,
    listCommits: vi.fn(async () => []),
    getDiffSummary: vi.fn(async () => []),
    getFileDiff: vi.fn(async () => ({
      path: 'a.txt',
      previousPath: null,
      kind: 'modified' as const,
      binary: false,
      patch: '',
      truncated: false
    })),
    stage,
    unstage: vi.fn(async () => {}),
    discard: vi.fn(async () => {}),
    commit,
    push,
    pull,
    fetch: vi.fn(async () => {}),
    listConflicts: vi.fn(async () => []),
    worktree: {
      list: vi.fn(async () => []),
      create: vi.fn(async () => ({
        path: '/repo-wt',
        head: { kind: 'branch' as const, name: 'wt' },
        isMain: false,
        isLocked: false,
        isPrunable: false
      })),
      remove: vi.fn(async () => {})
    },
    captureTreeSnapshot: vi.fn(async () => ({ treeOid: 'c'.repeat(40), headOid: 'd'.repeat(40) }))
  }
  return { provider, checkoutBranch, stage, commit, push, pull }
}
