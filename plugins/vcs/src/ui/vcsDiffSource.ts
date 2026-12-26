import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type {
  AgentDiffSourceContribution,
  DiffFileContent,
  DiffFileSummary,
  DiffScopeDescriptor
} from '@cherrystudio/plugin-sdk/ui/agent'

import type {
  VcsCommitDto,
  VcsDiffScopeDto,
  VcsRpcContract,
  VcsStatusDto,
  VcsTurnSnapshotDto
} from '../server/rpcContract'
import { formatRefDisplayName } from './groupGitRefs'
import { subscribeVcsChangesUpdated } from './vcsChangesEvents'
import { VcsDiffScopeAdornment } from './VcsDiffHeaderActions'
import {
  makeVcsCommitScopeId,
  makeVcsTargetScopeId,
  parseVcsCommitScopeId,
  parseVcsTargetScopeId,
  VCS_DIFF_SOURCE_ID,
  VCS_STAGED_SCOPE_ID,
  VCS_TURN_SCOPE_PREFIX,
  VCS_UNSTAGED_SCOPE_ID,
  VCS_WORKING_SCOPE_ID
} from './vcsDiffScopeIds'

export { notifyVcsChangesUpdated } from './vcsChangesEvents'
export { VCS_DIFF_SOURCE_ID, VCS_STAGED_SCOPE_ID, VCS_UNSTAGED_SCOPE_ID, VCS_WORKING_SCOPE_ID } from './vcsDiffScopeIds'

type CompleteVcsTurnSnapshotDto = Extract<VcsTurnSnapshotDto, { completeness: 'complete' }>

function isCompleteTurnSnapshot(turn: VcsTurnSnapshotDto): turn is CompleteVcsTurnSnapshotDto {
  return turn.completeness === 'complete'
}

function refMatchesBranch(ref: string, branch: string): boolean {
  return ref === branch || ref === `refs/heads/${branch}`
}

function toVcsDiffScope(scopeId: string): VcsDiffScopeDto | null {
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

function hasErrorCode(error: unknown, code: string): boolean {
  if (error instanceof PluginError) return error.code === code
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === code
}

export const vcsDiffSource: AgentDiffSourceContribution = {
  id: VCS_DIFF_SOURCE_ID,
  order: 10,
  scopeAdornment: VcsDiffScopeAdornment,

  async listScopes(ctx) {
    const workspacePath = ctx.scope.workspacePath
    if (!workspacePath || !ctx.createRpcClient) return []

    const rpc = ctx.createRpcClient<VcsRpcContract>()
    const statusPromise = rpc.changes.status({ workspacePath }, { signal: ctx.signal })
    const targetPromise = rpc.changes
      .resolveTargetBranch({ workspacePath, sessionId: ctx.scope.sessionId }, { signal: ctx.signal })
      .catch(() => ({ branch: null }))
    const currentPromise = rpc.worktree
      .getCurrentBranch({ workspacePath }, { signal: ctx.signal })
      .catch(() => ({ branch: null }))

    let status: VcsStatusDto
    try {
      status = await statusPromise
    } catch (error) {
      if (
        ctx.signal?.aborted ||
        hasErrorCode(error, 'GIT_NOT_REPO') ||
        hasErrorCode(error, 'GIT_NOT_FOUND') ||
        hasErrorCode(error, PluginErrorCode.CANCELLED)
      ) {
        return []
      }
      throw error
    }

    const [targetRes, currentRes] = await Promise.all([targetPromise, currentPromise])

    const t = ctx.t ?? ((key: string) => key)
    const emptyMessage = t('changes.empty')
    const scopes: DiffScopeDescriptor[] = []

    const targetRef = targetRes.branch?.trim() || null
    const currentBranch = currentRes.branch?.trim() || null
    const sameAsCurrent = Boolean(targetRef && currentBranch && refMatchesBranch(targetRef, currentBranch))

    if (targetRef && !sameAsCurrent) {
      const displayRef = formatRefDisplayName(targetRef)
      scopes.push({
        id: makeVcsTargetScopeId(targetRef),
        kind: 'comparison',
        group: 'workspace',
        triggerLabel: t('changes.scope.compare_branch'),
        label: `${t('changes.compare_prefix')} ${displayRef}`,
        emptyMessage: t('changes.empty.branch', { ref: displayRef })
      })
    }

    if (status.dirtyCount) {
      scopes.push({
        id: VCS_WORKING_SCOPE_ID,
        kind: 'workspace',
        group: 'workspace',
        label: t('changes.scope.working'),
        badge: String(status.dirtyCount),
        emptyMessage
      })
    }

    if (status.stagedCount > 0) {
      scopes.push({
        id: VCS_STAGED_SCOPE_ID,
        kind: 'workspace',
        group: 'workspace',
        label: t('changes.scope.staged'),
        badge: String(status.stagedCount),
        emptyMessage
      })
      const unstagedTotal = status.unstagedCount + status.untrackedCount
      if (unstagedTotal > 0) {
        scopes.push({
          id: VCS_UNSTAGED_SCOPE_ID,
          kind: 'workspace',
          group: 'workspace',
          label: t('changes.scope.unstaged'),
          badge: String(unstagedTotal),
          emptyMessage
        })
      }
    }

    return scopes
  },

  async listHistoryScopes(ctx) {
    const workspacePath = ctx.scope.workspacePath
    if (!workspacePath || !ctx.createRpcClient) return []

    const rpc = ctx.createRpcClient<VcsRpcContract>()
    const t = ctx.t ?? ((key: string) => key)
    const emptyMessage = t('changes.empty')
    const scopes: DiffScopeDescriptor[] = []

    const [targetRes, currentRes, turns] = await Promise.all([
      rpc.changes
        .resolveTargetBranch({ workspacePath, sessionId: ctx.scope.sessionId }, { signal: ctx.signal })
        .catch(() => ({ branch: null })),
      rpc.worktree.getCurrentBranch({ workspacePath }, { signal: ctx.signal }).catch(() => ({ branch: null })),
      ctx.scope.sessionId && !ctx.signal?.aborted
        ? rpc.changes
            .turns({ workspacePath, sessionId: ctx.scope.sessionId, limit: 30 }, { signal: ctx.signal })
            .catch(() => [])
        : Promise.resolve([])
    ])

    for (const turn of turns) {
      if (!isCompleteTurnSnapshot(turn) || turn.beforeTreeOid === turn.afterTreeOid) continue
      scopes.push({
        id: `${VCS_TURN_SCOPE_PREFIX}${encodeURIComponent(turn.assistantMessageId)}:${turn.beforeTreeOid}:${turn.afterTreeOid}`,
        kind: 'turn',
        group: 'history',
        label: `Git · ${t('changes.scope.turn_number', { n: turn.turnNumber })}`,
        emptyMessage
      })
    }

    const targetRef = targetRes.branch?.trim() || null
    const currentBranch = currentRes.branch?.trim() || null
    const sameAsCurrent = Boolean(targetRef && currentBranch && refMatchesBranch(targetRef, currentBranch))
    const useBaseRange = Boolean(targetRef && currentBranch && !sameAsCurrent)
    let commits: readonly VcsCommitDto[] = []
    if (!ctx.signal?.aborted) {
      commits = await rpc.changes
        .commits(
          { workspacePath, ...(useBaseRange && targetRef ? { baseRef: targetRef } : {}), limit: 50 },
          { signal: ctx.signal }
        )
        .catch(() => [])
      if (commits.length === 0 && useBaseRange) {
        commits = await rpc.changes.commits({ workspacePath, limit: 30 }, { signal: ctx.signal }).catch(() => [])
      }
    }
    for (const commit of commits) {
      scopes.push({
        id: makeVcsCommitScopeId(commit.sha),
        kind: 'snapshot',
        group: 'history',
        label: `Git · ${commit.shortSha} ${commit.subject}`,
        emptyMessage: t('changes.empty.commit')
      })
    }

    return scopes
  },

  async listFiles(ctx, scopeId) {
    const workspacePath = ctx.scope.workspacePath
    const vcsScope = toVcsDiffScope(scopeId)
    if (!workspacePath || !vcsScope || !ctx.createRpcClient) return []

    const rpc = ctx.createRpcClient<VcsRpcContract>()
    const files = await rpc.changes.summary({ workspacePath, scope: vcsScope }, { signal: ctx.signal })
    return files.map<DiffFileSummary>((file) => ({
      path: file.path,
      previousPath: file.previousPath,
      kind: file.kind,
      additions: file.additions,
      deletions: file.deletions,
      binary: file.binary,
      fingerprint: `${file.kind}:${file.previousPath ?? ''}:${file.additions}:${file.deletions}:${file.binary ? '1' : '0'}`,
      ...(file.contentDigest ? { contentDigest: file.contentDigest } : undefined)
    }))
  },

  async loadFileDiff(ctx, scopeId, file, options): Promise<DiffFileContent> {
    const workspacePath = ctx.scope.workspacePath
    const vcsScope = toVcsDiffScope(scopeId)
    if (!workspacePath || !vcsScope || !ctx.createRpcClient) {
      return {
        format: 'patch',
        path: file.path,
        previousPath: file.previousPath,
        kind: file.kind,
        binary: file.binary,
        patch: '',
        truncated: false
      }
    }

    const rpc = ctx.createRpcClient<VcsRpcContract>()
    const diff = await rpc.changes.fileDiff(
      {
        workspacePath,
        scope: vcsScope,
        filePath: file.path,
        kind: file.kind,
        previousPath: file.previousPath,
        ...(options?.full ? { full: true } : undefined)
      },
      { signal: ctx.signal }
    )
    return {
      format: 'patch',
      path: diff.path,
      previousPath: diff.previousPath,
      kind: diff.kind,
      binary: diff.binary,
      patch: diff.patch,
      truncated: diff.truncated
    }
  },

  async classifyIgnoredPaths(ctx, paths) {
    const workspacePath = ctx.scope.workspacePath
    if (!workspacePath || paths.length === 0 || !ctx.createRpcClient) return new Set()
    const rpc = ctx.createRpcClient<VcsRpcContract>()
    try {
      const ignored = await rpc.changes.checkIgnored({ workspacePath, paths: [...paths] }, { signal: ctx.signal })
      return new Set(ignored)
    } catch {
      return new Set()
    }
  },

  subscribe(scope, onChange) {
    const workspacePath = scope.workspacePath
    if (!workspacePath) return () => {}
    return subscribeVcsChangesUpdated(workspacePath, onChange)
  }
}
