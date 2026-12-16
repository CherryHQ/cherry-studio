import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type {
  AgentDiffSourceContribution,
  DiffFileContent,
  DiffFileSummary,
  DiffScopeDescriptor
} from '@cherrystudio/plugin-sdk/ui/agent'

import type { VcsDiffScopeDto, VcsRpcContract, VcsStatusDto } from '../server/rpcContract'

export const VCS_DIFF_SOURCE_ID = 'vcs.changes'
export const VCS_WORKING_SCOPE_ID = 'vcs:working'
export const VCS_STAGED_SCOPE_ID = 'vcs:staged'
export const VCS_UNSTAGED_SCOPE_ID = 'vcs:unstaged'

const changeListeners = new Map<string, Set<() => void>>()

/** Notifies mounted diff review panels subscribed to `workspacePath` after local VCS mutations. */
export function notifyVcsChangesUpdated(workspacePath: string): void {
  const listeners = changeListeners.get(workspacePath)
  if (!listeners) return
  for (const listener of [...listeners]) {
    listener()
  }
}

function toVcsDiffScope(scopeId: string): VcsDiffScopeDto | null {
  switch (scopeId) {
    case VCS_WORKING_SCOPE_ID:
      return { kind: 'working' }
    case VCS_STAGED_SCOPE_ID:
      return { kind: 'staged' }
    case VCS_UNSTAGED_SCOPE_ID:
      return { kind: 'unstaged' }
    default:
      return null
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  if (error instanceof PluginError) return error.code === code
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === code
}

export const vcsDiffSource: AgentDiffSourceContribution = {
  id: VCS_DIFF_SOURCE_ID,
  order: 10,

  async listScopes(ctx) {
    const workspacePath = ctx.scope.workspacePath
    if (!workspacePath || !ctx.createRpcClient) return []

    const rpc = ctx.createRpcClient<VcsRpcContract>()
    let status: VcsStatusDto
    try {
      status = await rpc.changes.status({ workspacePath }, { signal: ctx.signal })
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

    if (status.dirtyCount === 0) return []

    const t = ctx.t ?? ((key: string) => key)
    const emptyMessage = t('changes.empty')
    const scopes: DiffScopeDescriptor[] = [
      {
        id: VCS_WORKING_SCOPE_ID,
        kind: 'workspace',
        group: 'workspace',
        label: t('changes.scope.working'),
        badge: String(status.dirtyCount),
        emptyMessage
      }
    ]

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
      fingerprint: `${file.kind}:${file.previousPath ?? ''}:${file.additions}:${file.deletions}:${file.binary ? '1' : '0'}`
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
      { workspacePath, scope: vcsScope, filePath: file.path, ...(options?.full ? { full: true } : undefined) },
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

  subscribe(scope, onChange) {
    const workspacePath = scope.workspacePath
    if (!workspacePath) return () => {}

    let listeners = changeListeners.get(workspacePath)
    if (!listeners) {
      listeners = new Set()
      changeListeners.set(workspacePath, listeners)
    }
    listeners.add(onChange)

    return () => {
      const current = changeListeners.get(workspacePath)
      if (!current) return
      current.delete(onChange)
      if (current.size === 0) {
        changeListeners.delete(workspacePath)
      }
    }
  }
}
