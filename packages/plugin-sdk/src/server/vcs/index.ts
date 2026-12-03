import type { CallOptions } from '../../shared'

export type TreeOid = string
export type CommitSha = string

export type VcsHead =
  | { readonly kind: 'branch'; readonly name: string; readonly oid: CommitSha; readonly upstream?: string }
  | { readonly kind: 'detached'; readonly oid: CommitSha }
  | { readonly kind: 'unborn'; readonly defaultBranch?: string }

export interface VcsRepoIdentity {
  readonly providerId: string
  readonly repoKey: string
  readonly repoCommonDir: string
  readonly worktreeRoot: string
  readonly primaryRoot: string
  readonly isWorktree: boolean
}

export type VcsFileStatusCode = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'conflicted'

export interface VcsFileChange {
  readonly path: string
  readonly oldPath?: string
  readonly status: VcsFileStatusCode
  readonly staged: boolean
  readonly unstaged: boolean
  readonly additions?: number
  readonly deletions?: number
  readonly isBinary?: boolean
}

export interface VcsStatus {
  readonly repo: VcsRepoIdentity
  readonly head: VcsHead
  readonly ahead: number
  readonly behind: number
  readonly hasConflicts: boolean
  readonly files: readonly VcsFileChange[]
}

export type VcsDiffScope =
  | { readonly kind: 'unstaged' }
  | { readonly kind: 'staged' }
  | { readonly kind: 'working' }
  | { readonly kind: 'target-branch'; readonly targetBranch: string }
  | { readonly kind: 'commit'; readonly sha: CommitSha }
  | { readonly kind: 'turn'; readonly beforeTreeOid: TreeOid; readonly afterTreeOid: TreeOid }

export interface VcsFileDiff {
  readonly path: string
  readonly oldPath?: string
  readonly status: VcsFileStatusCode
  readonly patch: string
  readonly additions: number
  readonly deletions: number
  readonly isBinary: boolean
  readonly fingerprint: string
}

export interface VcsDiffResult {
  readonly scope: VcsDiffScope
  readonly files: readonly VcsFileDiff[]
}

export interface VcsBranch {
  readonly name: string
  readonly oid: CommitSha
  readonly isCurrent: boolean
  readonly isRemote: boolean
  readonly upstream?: string
}

export interface VcsWorktree {
  readonly path: string
  readonly head: VcsHead
  readonly isMain: boolean
  readonly isBare: boolean
  readonly prunable: boolean
}

export interface VcsCommitSummary {
  readonly sha: CommitSha
  readonly shortSha: string
  readonly subject: string
  readonly authorName: string
  readonly authoredAt: string
}

export type TurnVcsSnapshot =
  | {
      readonly status: 'captured'
      readonly beforeTreeOid: TreeOid
      readonly afterTreeOid: TreeOid
      readonly headOidBefore?: CommitSha
      readonly headOidAfter?: CommitSha
      readonly capturedAt: number
    }
  | { readonly status: 'skipped-large' | 'skipped-no-repo'; readonly reason: string; readonly capturedAt: number }
  | { readonly status: 'failed'; readonly error: string; readonly capturedAt: number }

export interface VcsWorktreeCreateInput {
  readonly path: string
  readonly branchName: string
  readonly baseRef: string
  readonly createBranch: boolean
}

export interface VcsCommitInput {
  readonly message: string
  readonly amend?: boolean
}

export interface VcsSyncInput {
  readonly mode: 'fetch' | 'pull' | 'push'
  readonly remote?: string
  readonly branch?: string
  readonly setUpstream?: boolean
  readonly forceWithLease?: boolean
}

export interface VcsProvider {
  readonly id: string
  readonly label: string
  detectRepo(workspacePath: string, opts?: CallOptions): Promise<VcsRepoIdentity | null>
  getStatus(repoRoot: string, opts?: CallOptions): Promise<VcsStatus>
  getDiff(repoRoot: string, scope: VcsDiffScope, filePath?: string, opts?: CallOptions): Promise<VcsDiffResult>
  stage(repoRoot: string, paths: readonly string[], opts?: CallOptions): Promise<void>
  unstage(repoRoot: string, paths: readonly string[], opts?: CallOptions): Promise<void>
  discard(repoRoot: string, paths: readonly string[], opts?: CallOptions): Promise<void>
  commit(repoRoot: string, input: VcsCommitInput, opts?: CallOptions): Promise<{ readonly sha: CommitSha }>
  sync(repoRoot: string, input: VcsSyncInput, opts?: CallOptions): Promise<void>
  listBranches(repoRoot: string, opts?: CallOptions): Promise<readonly VcsBranch[]>
  listCommits(
    repoRoot: string,
    range: { readonly baseRef?: string; readonly limit?: number },
    opts?: CallOptions
  ): Promise<readonly VcsCommitSummary[]>
  checkoutBranch(repoRoot: string, branch: string, create?: boolean, opts?: CallOptions): Promise<void>
  listWorktrees(repoRoot: string, opts?: CallOptions): Promise<readonly VcsWorktree[]>
  createWorktree(repoRoot: string, input: VcsWorktreeCreateInput, opts?: CallOptions): Promise<VcsWorktree>
  removeWorktree(repoRoot: string, worktreePath: string, force?: boolean, opts?: CallOptions): Promise<void>
  captureTreeSnapshot(repoRoot: string, opts?: CallOptions): Promise<TreeOid>
  hasTreeObject(repoRoot: string, treeOid: TreeOid, opts?: CallOptions): Promise<boolean>
}

declare module '..' {
  interface ServerProviderMap {
    vcs: VcsProvider
  }
}
