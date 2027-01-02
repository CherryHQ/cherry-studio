import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { VcsScope, VersionControlOperations } from '@cherrystudio/plugin-sdk'

import type { VcsChangedFile, VcsDiffScope, VcsProvider, VcsStatus } from '../contract'
import type { createGitRefReader } from './gitRefReader'
import { formatRefDisplayName } from './refs'
import type { createTurnSnapshotManager } from './turnSnapshots'
import type { GitVcsProvider } from './vcsProvider'

export const VCS_WORKING_SCOPE_ID = 'vcs:working'
const VCS_STAGED_SCOPE_ID = 'vcs:staged'
const VCS_UNSTAGED_SCOPE_ID = 'vcs:unstaged'

const VCS_TARGET_SCOPE_PREFIX = 'vcs:target:'
const VCS_COMMIT_SCOPE_PREFIX = 'vcs:commit:'
const VCS_TURN_SCOPE_PREFIX = 'vcs:turn:'

function makeVcsTargetScopeId(ref: string): string {
  return `${VCS_TARGET_SCOPE_PREFIX}${encodeURIComponent(ref)}`
}

function parseVcsTargetScopeId(scopeId: string): string | null {
  if (!scopeId.startsWith(VCS_TARGET_SCOPE_PREFIX)) return null
  try {
    const ref = decodeURIComponent(scopeId.slice(VCS_TARGET_SCOPE_PREFIX.length))
    return ref || null
  } catch {
    return null
  }
}

function makeVcsCommitScopeId(sha: string): string {
  return `${VCS_COMMIT_SCOPE_PREFIX}${sha}`
}

function parseVcsCommitScopeId(scopeId: string): string | null {
  if (!scopeId.startsWith(VCS_COMMIT_SCOPE_PREFIX)) return null
  const sha = scopeId.slice(VCS_COMMIT_SCOPE_PREFIX.length)
  return /^[a-f0-9]{4,64}$/i.test(sha) ? sha : null
}
function refMatchesBranch(ref: string, branch: string): boolean {
  return ref === branch || ref === `refs/heads/${branch}`
}

export function toVcsDiffScope(scopeId: string): VcsDiffScope | null {
  switch (scopeId) {
    case VCS_WORKING_SCOPE_ID:
      return { kind: 'working' }
    case VCS_STAGED_SCOPE_ID:
      return { kind: 'staged' }
    case VCS_UNSTAGED_SCOPE_ID:
      return { kind: 'unstaged' }
    default: {
      const targetBranch = parseVcsTargetScopeId(scopeId)
      if (targetBranch) return { kind: 'target', targetBranch }
      const commitSha = parseVcsCommitScopeId(scopeId)
      if (commitSha) return { kind: 'commit', sha: commitSha }
      // Carry the immutable tree pair with the selection, without a second snapshot lookup.
      if (!scopeId.startsWith(VCS_TURN_SCOPE_PREFIX)) return null
      const match = /^vcs:turn:([^:]+):([a-f0-9]{40,64}):([a-f0-9]{40,64})$/.exec(scopeId)
      if (!match) return null
      try {
        return {
          kind: 'turn',
          assistantMessageId: decodeURIComponent(match[1]),
          beforeTreeOid: match[2],
          afterTreeOid: match[3]
        }
      } catch {
        return null
      }
    }
  }
}

export function comparisonScope(status: VcsStatus, ref: string | null): VcsScope | undefined {
  if (!ref || (status.head.kind === 'branch' && refMatchesBranch(ref, status.head.name))) return
  const label = formatRefDisplayName(ref)
  return {
    id: makeVcsTargetScopeId(ref),
    kind: 'comparison',
    group: 'workspace',
    comparisonRef: { value: ref, label },
    triggerKey: 'changes.scope.compare_branch',
    labelKey: 'changes.scope.compare_ref',
    emptyKey: 'changes.empty.branch',
    values: { ref: label }
  }
}

export function availableStatus(error: unknown, signal: AbortSignal) {
  signal.throwIfAborted()
  if (
    hasErrorCode(error, 'GIT_NOT_REPO') ||
    hasErrorCode(error, 'GIT_NOT_FOUND') ||
    hasErrorCode(error, PluginErrorCode.CANCELLED)
  )
    return null
  throw error
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === code
}

export interface DiffFilesHints {
  readonly untrackedPaths?: readonly string[]
  readonly knownHeadOid?: string | null
  readonly workingSummary?: readonly VcsChangedFile[]
}

export function createDiffScopes(
  provider: Pick<VcsProvider, 'getStatus' | 'resolveTargetBranch' | 'listCommits' | 'getDiffSummary'> &
    Partial<Pick<GitVcsProvider, 'getDiffSummaryWithHints'>>,
  refs: Pick<ReturnType<typeof createGitRefReader>, 'getCurrentBranch'>,
  turns: Pick<ReturnType<typeof createTurnSnapshotManager>, 'listTurns'>,
  opts?: { readonly readStatus?: (workspacePath: string, signal: AbortSignal) => Promise<VcsStatus> }
) {
  function targetRef(workspacePath: string, sessionId: string | undefined, signal: AbortSignal) {
    return provider
      .resolveTargetBranch(workspacePath, { sessionId, signal })
      .then((value) => value?.ref.trim() || null)
      .catch(() => null)
  }
  async function scopes(
    { workspacePath, sessionId, history }: { workspacePath: string; sessionId?: string; history: boolean },
    signal: AbortSignal
  ) {
    const target = targetRef(workspacePath, sessionId, signal)
    const result: VcsScope[] = []
    if (!history) {
      const loadStatus = opts?.readStatus
        ? opts.readStatus(workspacePath, signal)
        : provider.getStatus(workspacePath, { signal })
      const status = await loadStatus.catch((error) => availableStatus(error, signal))
      if (!status) return []
      const comparison = comparisonScope(status, await target)
      if (comparison) result.push(comparison)
      const add = (id: string, labelKey: string, count: number) => {
        if (count)
          result.push({
            id,
            kind: 'workspace',
            group: 'workspace',
            labelKey,
            badge: String(count),
            emptyKey: 'changes.empty'
          })
      }
      add(VCS_WORKING_SCOPE_ID, 'changes.scope.working', status.dirtyCount)
      if (status.stagedCount) {
        add(VCS_STAGED_SCOPE_ID, 'changes.scope.staged', status.stagedCount)
        add(VCS_UNSTAGED_SCOPE_ID, 'changes.scope.unstaged', status.unstagedCount + status.untrackedCount)
      }
      return result
    }

    const [base, current, snapshots] = await Promise.all([
      target,
      refs.getCurrentBranch({ workspacePath }, signal).catch(() => null),
      sessionId && !signal.aborted ? turns.listTurns(workspacePath, { sessionId, limit: 30 }).catch(() => []) : []
    ])
    for (const turn of snapshots) {
      if (turn.completeness !== 'complete' || turn.beforeTreeOid === turn.afterTreeOid) continue
      result.push({
        id: `${VCS_TURN_SCOPE_PREFIX}${encodeURIComponent(turn.assistantMessageId)}:${turn.beforeTreeOid}:${turn.afterTreeOid}`,
        kind: 'turn',
        group: 'history',
        labelKey: 'changes.scope.history_turn',
        values: { n: turn.turnNumber },
        emptyKey: 'changes.empty'
      })
    }
    if (!signal.aborted) {
      const baseRef = base && current?.branch && !refMatchesBranch(base, current.branch) ? base : undefined
      let commits = await provider.listCommits(workspacePath, { baseRef, limit: 50 }, { signal }).catch(() => [])
      if (baseRef && !commits.length && !signal.aborted)
        commits = await provider.listCommits(workspacePath, { limit: 30 }, { signal }).catch(() => [])
      for (const commit of commits) {
        result.push({
          id: makeVcsCommitScopeId(commit.sha),
          kind: 'snapshot',
          group: 'history',
          labelKey: 'changes.scope.history_commit',
          values: { sha: commit.shortSha, subject: commit.subject },
          emptyKey: 'changes.empty.commit'
        })
      }
    }
    return result
  }

  async function files(
    workspacePath: string,
    scopeId: string,
    signal: AbortSignal,
    hints?: DiffFilesHints
  ): Promise<VersionControlOperations['changes']['summary']['output']> {
    const scope = toVcsDiffScope(scopeId)
    if (!scope) return []
    const files =
      hints && provider.getDiffSummaryWithHints
        ? await provider.getDiffSummaryWithHints(workspacePath, scope, { signal, ...hints })
        : await provider.getDiffSummary(workspacePath, scope, { signal })
    return files.map((file) => ({
      ...file,
      fingerprint: `${file.kind}:${file.previousPath ?? ''}:${file.additions}:${file.deletions}:${file.binary ? '1' : '0'}`
    }))
  }

  return { scopes, files, targetRef }
}
