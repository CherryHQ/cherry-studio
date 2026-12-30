import {
  PluginError,
  PluginErrorCode,
  type VcsActionResult,
  type VcsActionStatus,
  type VersionControlOperations
} from '@cherrystudio/plugin-sdk'

import type { VcsProvider, VcsStatus } from '../contract'

type Request = VersionControlOperations['changes']['execute']['input']

export function quickActions(status: VcsStatus): VcsActionStatus {
  const { head, upstream, hasConflicts, ahead, behind, dirtyCount } = status
  const target = head.kind === 'branch' ? head.name : null
  const actions: VcsActionStatus['actions'] = []
  if (behind > 0)
    actions.push({
      id: 'pull',
      kind: 'sync',
      direction: 'down',
      labelKey: 'changes.quick.pull',
      count: behind,
      disabled: hasConflicts
    })
  if (target && (ahead > 0 || (!upstream && !dirtyCount))) {
    actions.push({
      id: 'push',
      kind: 'sync',
      direction: 'up',
      labelKey: ahead ? 'changes.quick.push' : 'changes.quick.publish',
      count: ahead,
      disabled: hasConflicts
    })
  }
  if (dirtyCount && !hasConflicts) {
    actions.push(
      { id: 'commit', kind: 'message', labelKey: 'changes.commit.submit', titleKey: 'changes.commit.title' },
      {
        id: 'commit-push',
        kind: 'message',
        labelKey: 'changes.commit.submit_push',
        titleKey: 'changes.commit_push.title',
        primary: true,
        disabled: !target
      }
    )
  }
  return {
    target,
    label: target ?? 'HEAD',
    dirtyCount,
    summary: hasConflicts ? 'changes.commit.conflicts' : dirtyCount ? 'changes.file_count' : undefined,
    actions
  }
}

function rejectAction(labelKey: string, message: string): never {
  throw new PluginError(PluginErrorCode.CONFLICT, message, { outcome: 'response-received', data: { labelKey } })
}

function pushTarget(status: VcsStatus, expectedBranch: string | null) {
  if (status.head.kind !== 'branch') rejectAction('changes.push.detached_head', 'Cannot push a detached HEAD')
  if (status.head.name !== expectedBranch) rejectAction('changes.push.branch_changed', 'Current branch changed')
  if (status.hasConflicts) rejectAction('changes.commit.conflicts', 'Resolve conflicts first')
  return { branch: status.head.name, setUpstream: status.upstream === null }
}

export async function executeAction(
  provider: VcsProvider,
  { workspacePath, actionId, target, message, paths }: Request,
  signal: AbortSignal
): Promise<VcsActionResult> {
  const before = await provider.getStatus(workspacePath, { signal })
  const current = quickActions(before)
  if (current.target !== target) rejectAction('changes.action.stale', 'Current branch changed')
  if (before.hasConflicts) rejectAction('changes.commit.conflicts', 'Resolve conflicts first')
  if (actionId === 'commit-push' && !target) rejectAction('changes.push.detached_head', 'Cannot push a detached HEAD')
  const action = current.actions.find((entry) => entry.id === actionId)
  if (!action || action.disabled) rejectAction('changes.action.stale', 'Action is no longer available')
  if (action.kind === 'sync') {
    if (message !== undefined || paths !== undefined)
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Unexpected message or paths')
    if (actionId === 'pull') {
      await provider.pull(workspacePath, undefined, { signal })
      return { kind: 'success', labelKey: 'changes.toast.pull_success' }
    }
    await provider.push(workspacePath, pushTarget(before, target), { signal })
    return { kind: 'success', labelKey: 'changes.toast.action_success' }
  }
  if (!message?.trim()) rejectAction('changes.commit.empty_message', 'Missing commit message')
  const { sha } = await provider.commit(workspacePath, { message: message.trim(), paths }, { signal })
  const values = { sha: sha.slice(0, 7) }
  if (actionId === 'commit') return { kind: 'success', labelKey: 'changes.commit.success', revision: sha, values }
  try {
    const after = await provider.getStatus(workspacePath, { signal })
    await provider.push(workspacePath, pushTarget(after, target), { signal })
    return { kind: 'success', labelKey: 'changes.commit_push.success', revision: sha, values }
  } catch (error) {
    // Preserve the completed local revision so retrying never submits the same change twice.
    const data = error instanceof PluginError ? error.data : undefined
    const labelKey =
      data && typeof data === 'object' && 'labelKey' in data && typeof data.labelKey === 'string'
        ? data.labelKey
        : undefined
    return { kind: 'partial', revision: sha, labelKey, message: error instanceof Error ? error.message : String(error) }
  }
}
