import { type CallOptions, defineEvent, defineProvider } from '@cherrystudio/plugin-sdk'

import { versionControlEvents } from './events'

export {
  type CloneProgressStream,
  type CloneProgressUpdate,
  createCloneProgressStream,
  parseCloneProgressPercent,
  sanitizeCloneLogLine
} from './cloneProgress'

export interface VcsRemoteInfo {
  readonly name: string
  readonly url: string
  /** Unexpanded repository-local `remote.<name>.url` when it differs from `url` (e.g. under `insteadOf`). */
  readonly configuredUrl?: string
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
  /** Absent until the first commit. */
  readonly headOid?: string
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
  /** Remote and ref from which this branch was provisioned (e.g. a fetched review ref), if recorded; `null` when unset. */
  readonly fetchSource?: VcsFetchSource | null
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
  /** Content-sensitive revision digest for caching and reviewed invalidation. */
  readonly contentDigest?: string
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
  /** Optional summary hint allowing path-scoped diff lookup without a full-repo status scan. */
  readonly hint?: {
    readonly kind?: VcsFileChangeKind
    readonly previousPath?: string | null
  }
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
  /** Untracked paths skipped because they exceeded the snapshot byte cap. */
  readonly skippedOversizedPaths?: readonly string[]
}

export interface VcsTargetBranchOptions extends CallOptions {
  readonly sessionId?: string
}

export type VcsTargetBranchSource = 'manual' | 'inferred' | 'worktree' | 'default'

export interface VcsTargetBranch {
  /** Git ref suitable for local Git operations (diff, merge-base, rev-parse), e.g. `refs/remotes/origin/release`. */
  readonly ref: string
  /** Bare branch name without ref namespace or remote prefix, e.g. `release` or `feature/v2`. */
  readonly branchName: string
  /** Ref namespace kind (`local` under `refs/heads/`, `remote` under `refs/remotes/`, or `other`). */
  readonly kind: 'local' | 'remote' | 'other'
  /** Remote name when `kind === 'remote'` (e.g. `origin` or `upstream`); `null` otherwise. */
  readonly remoteName: string | null
  /** Optional provenance describing how this target branch was resolved. */
  readonly source?: VcsTargetBranchSource
}

export interface VcsTargetBranchHintInput {
  /** Local branch name this hint applies to; ignored automatically after switching branches. */
  readonly branch: string
  /** Ordered candidate refs (e.g. remote tracking ref first, local branch fallback); first existing commit ref wins. */
  readonly candidates: readonly string[]
}

function splitRemoteRefName(
  remoteShort: string,
  remoteNames: readonly string[]
): { readonly remoteName: string | null; readonly branchName: string } {
  const byLongest = [...remoteNames].filter(Boolean).sort((a, b) => b.length - a.length)
  for (const remoteName of byLongest) {
    const prefix = `${remoteName}/`
    if (remoteShort.startsWith(prefix)) {
      const branchName = remoteShort.slice(prefix.length)
      if (branchName) return { remoteName, branchName }
    }
  }
  const slash = remoteShort.indexOf('/')
  if (slash > 0 && slash < remoteShort.length - 1) {
    return {
      remoteName: remoteShort.slice(0, slash),
      branchName: remoteShort.slice(slash + 1)
    }
  }
  return { remoteName: null, branchName: remoteShort }
}

/** Git comparisons keep the exact ref. Consumers can use the branch name without guessing its namespace. */
export function parseTargetBranchRef(
  ref: string,
  fullRefName: string | null = null,
  remoteNames: readonly string[] = []
): VcsTargetBranch {
  const canonical = fullRefName?.trim() || ref
  if (canonical.startsWith('refs/heads/')) {
    return { ref, branchName: canonical.slice('refs/heads/'.length), kind: 'local', remoteName: null }
  }
  if (canonical.startsWith('refs/remotes/')) {
    const remote = splitRemoteRefName(canonical.slice('refs/remotes/'.length), remoteNames)
    return { ref, kind: 'remote', ...remote }
  }
  return { ref, branchName: ref, kind: 'other', remoteName: null }
}

export interface VcsTargetBranchChangedPayload {
  readonly workspacePath: string
  readonly sessionId: string
  readonly target: VcsTargetBranch
  readonly source?: 'manual' | 'inferred'
}

export interface VcsProvider {
  readonly id: string
  detectRepository(cwd: string, opts?: CallOptions): Promise<VcsRepository | null>
  getStatus(cwd: string, opts?: CallOptions): Promise<VcsStatus>
  listBranches(cwd: string, opts?: CallOptions): Promise<readonly VcsBranch[]>
  resolveTargetBranch(cwd: string, opts?: VcsTargetBranchOptions): Promise<VcsTargetBranch | null>
  /** Sets or clears a non-manual inferred target branch hint (e.g. open PR base) without overriding a manual selection. */
  setSessionTargetBranchHint?(
    cwd: string,
    sessionId: string,
    hint: VcsTargetBranchHintInput | null,
    opts?: CallOptions
  ): Promise<VcsTargetBranch | null>
  checkoutBranch(cwd: string, input: VcsCheckoutBranchInput, opts?: CallOptions): Promise<void>
  listCommits(cwd: string, input?: VcsListCommitsInput, opts?: CallOptions): Promise<readonly VcsCommit[]>
  getDiffSummary(cwd: string, scope: VcsDiffScope, opts?: CallOptions): Promise<readonly VcsChangedFile[]>
  getFileDiff(cwd: string, scope: VcsDiffScope, filePath: string, opts?: VcsFileDiffOptions): Promise<VcsFileDiff>
  /** Returns the subset of repository-relative `paths` ignored by Git ignore rules. */
  checkIgnored?(cwd: string, paths: readonly string[], opts?: CallOptions): Promise<readonly string[]>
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
export const gitProviderId = 'cherry.git'
export const vcsTargetBranchChangedEvent = defineEvent<VcsTargetBranchChangedPayload>(
  gitProviderId,
  versionControlEvents.target,
  { visibility: 'public' }
)
export const VCS_TARGET_BRANCH_CHANGED_EVENT = vcsTargetBranchChangedEvent.event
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
