import { type CallOptions, defineProvider } from '@cherrystudio/plugin-sdk'

export interface VcsRemoteInfo {
  readonly name: string
  readonly url: string
}

export interface VcsRepository {
  /** Top level of the checkout `cwd` belongs to. */
  readonly root: string
  /** Shared `.git` directory of the repository and all its worktrees. */
  readonly commonDir: string
  /** True when `root` is a linked worktree rather than the main checkout. */
  readonly isLinkedWorktree: boolean
  readonly remotes: readonly VcsRemoteInfo[]
}

export type VcsHead =
  | { readonly kind: 'branch'; readonly name: string }
  | { readonly kind: 'detached'; readonly sha: string }

export interface VcsPushTarget {
  readonly remote: string
  readonly branch: string
}

export interface VcsFetchSource {
  readonly remote: string
  readonly ref: string
}

export interface VcsStatus {
  readonly head: VcsHead
  /** Tracking ref of the current branch, e.g. `origin/main`; `null` when unset. */
  readonly upstream: string | null
  readonly ahead: number
  readonly behind: number
  /** Paths with any staged, unstaged, or untracked change. */
  readonly dirtyCount: number
  readonly stagedCount: number
  readonly unstagedCount: number
  readonly untrackedCount: number
  readonly hasConflicts: boolean
  /** Effective push destination from Git push config (`branch.<name>.pushRemote`, `remote.pushDefault`, tracking); `null` when unset. */
  readonly pushTarget?: VcsPushTarget | null
  /** Repository/global `remote.pushDefault` remote name if configured; `null` when unset. */
  readonly pushDefaultRemote?: string | null
}

export interface VcsBranch {
  readonly name: string
  readonly kind: 'local' | 'remote'
  readonly isCurrent: boolean
  readonly isDefault: boolean
  readonly checkedOutInWorktree: boolean
}

export interface VcsCommit {
  readonly sha: string
  readonly shortSha: string
  readonly subject: string
  readonly author: string
  /** Author date as epoch milliseconds. */
  readonly authoredAt: number
}

export type VcsFileChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'type-changed' | 'untracked'

export interface VcsChangedFile {
  readonly path: string
  /** Original path for renames and copies; `null` otherwise. */
  readonly previousPath: string | null
  readonly kind: VcsFileChangeKind
  readonly additions: number
  readonly deletions: number
  readonly binary: boolean
}

export interface VcsFileDiff {
  readonly path: string
  readonly previousPath: string | null
  readonly kind: VcsFileChangeKind
  readonly binary: boolean
  /** Unified diff text; empty when `binary` is true. */
  readonly patch: string
  /** True when `patch` was cut at the provider's size limit. */
  readonly truncated: boolean
}

export interface VcsConflictFile {
  readonly path: string
  readonly base: string | null
  readonly ours: string | null
  readonly theirs: string | null
}

export interface VcsWorktreeInfo {
  readonly path: string
  readonly head: VcsHead
  /** True for the repository's main checkout rather than a linked worktree. */
  readonly isMain: boolean
  readonly isLocked: boolean
  readonly isPrunable: boolean
}

/**
 * What a diff is taken against. `target` compares the working tree to the merge
 * base with `targetBranch`; `turn` compares two captured tree snapshots.
 */
export type VcsDiffScope =
  | { readonly kind: 'working' }
  | { readonly kind: 'staged' }
  | { readonly kind: 'unstaged' }
  | { readonly kind: 'target'; readonly targetBranch: string }
  | { readonly kind: 'commit'; readonly sha: string }
  | {
      readonly kind: 'turn'
      readonly assistantMessageId: string
      readonly beforeTreeOid: string
      readonly afterTreeOid: string
    }

export interface VcsCheckoutBranchInput {
  readonly branch: string
  readonly create?: boolean
  readonly baseRef?: string
}

export interface VcsListCommitsInput {
  /** Base of the range; the merge base with `HEAD` is used when given. */
  readonly baseRef?: string
  readonly limit?: number
}

export interface VcsFileDiffOptions extends CallOptions {
  /** When true, lift the default patch truncation budget up to the provider's hard safety cap. */
  readonly full?: boolean
}

export interface VcsCommitInput {
  readonly message: string
  readonly amend?: boolean
  /**
   * When non-empty, commits the current working-tree content of these paths
   * (via `git commit --only`, including untracked files and staged
   * renames/deletions) and updates their index entries while leaving unrelated
   * staged changes intact. When omitted or empty, commits the staged index.
   */
  readonly paths?: readonly string[]
}

export interface VcsPushInput {
  readonly remote?: string
  readonly branch?: string
  /** Destination branch name on `remote` when different from local `branch`. */
  readonly remoteBranch?: string
  readonly setUpstream?: boolean
  readonly forceWithLease?: boolean
}

export interface VcsPullInput {
  readonly rebase?: boolean
}

export interface VcsCreateWorktreeInput {
  readonly branch: string
  readonly baseRef?: string
  readonly path: string
  readonly createBranch?: boolean
}

export interface VcsRemoveWorktreeInput {
  readonly force?: boolean
}

export interface VcsCaptureTreeSnapshotInput {
  readonly maxFiles: number
  readonly timeoutMs: number
}

export interface VcsTreeSnapshot {
  readonly treeOid: string
  readonly headOid: string | null
}

export interface VcsTargetBranchOptions extends CallOptions {
  readonly sessionId?: string
}

export interface VcsProvider {
  readonly id: string
  detectRepository(cwd: string, opts?: CallOptions): Promise<VcsRepository | null>
  getStatus(cwd: string, opts?: CallOptions): Promise<VcsStatus>
  listBranches(cwd: string, opts?: CallOptions): Promise<readonly VcsBranch[]>
  resolveTargetBranch(cwd: string, opts?: VcsTargetBranchOptions): Promise<string | null>
  checkoutBranch(cwd: string, input: VcsCheckoutBranchInput, opts?: CallOptions): Promise<void>
  listCommits(cwd: string, input?: VcsListCommitsInput, opts?: CallOptions): Promise<readonly VcsCommit[]>
  getDiffSummary(cwd: string, scope: VcsDiffScope, opts?: CallOptions): Promise<readonly VcsChangedFile[]>
  getFileDiff(cwd: string, scope: VcsDiffScope, filePath: string, opts?: VcsFileDiffOptions): Promise<VcsFileDiff>
  /** Stages `paths`; an empty list stages every change in the working tree. */
  stage(cwd: string, paths: readonly string[], opts?: CallOptions): Promise<void>
  unstage(cwd: string, paths: readonly string[], opts?: CallOptions): Promise<void>
  /** Drops staged and unstaged changes to `paths`, deleting untracked files. Rejects conflicted paths with `CONFLICT`. */
  discard(cwd: string, paths: readonly string[], opts?: CallOptions): Promise<void>
  /**
   * Commits the staged index, or when `input.paths` is non-empty, commits the current
   * working-tree content of those paths via `git commit --only` (overwriting their
   * index entries while preserving unrelated staged changes). Rejects conflicted targets with `CONFLICT`.
   */
  commit(cwd: string, input: VcsCommitInput, opts?: CallOptions): Promise<{ readonly sha: string }>
  push(cwd: string, input?: VcsPushInput, opts?: CallOptions): Promise<void>
  pull(cwd: string, input?: VcsPullInput, opts?: CallOptions): Promise<void>
  fetch(cwd: string, opts?: CallOptions): Promise<void>
  listConflicts(cwd: string, opts?: CallOptions): Promise<readonly VcsConflictFile[]>
  readonly worktree: {
    list(repoRoot: string, opts?: CallOptions): Promise<readonly VcsWorktreeInfo[]>
    create(repoRoot: string, input: VcsCreateWorktreeInput, opts?: CallOptions): Promise<VcsWorktreeInfo>
    remove(repoRoot: string, worktreePath: string, input?: VcsRemoveWorktreeInput, opts?: CallOptions): Promise<void>
  }
  captureTreeSnapshot(cwd: string, input: VcsCaptureTreeSnapshotInput, opts?: CallOptions): Promise<VcsTreeSnapshot>
}

export const vcsProviderToken = defineProvider<VcsProvider>('vcs.repository')

// The Git implementation owns its provisioner identity and branch collision policy.
export const gitProviderId = 'builtin.vcs'
export const gitWorktreeId = 'worktree'
export const gitWorktreeHeadMoved = 'GIT_WORKTREE_HEAD_MOVED'

export function gitReviewWorktree(input: { branch: string; remote: string; ref: string; expectedCommitOid?: string }) {
  return {
    pluginId: gitProviderId,
    provisionerId: gitWorktreeId,
    options: {
      branch: input.branch,
      fetchRemote: input.remote,
      fetchRef: input.ref,
      ...(input.expectedCommitOid ? { expectedCommitOid: input.expectedCommitOid } : {}),
      allowBranchFallback: true
    }
  }
}
