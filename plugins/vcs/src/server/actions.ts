import { createHash } from 'node:crypto'

import {
  PluginError,
  PluginErrorCode,
  type VcsActionResult,
  type VersionControlOperations
} from '@cherrystudio/plugin-sdk'
import type { ServerPluginContext } from '@cherrystudio/plugin-sdk/server'

import type { VcsChangedFile, VcsProvider, VcsStatus } from '../contract'
import { normalizeWorkspaceKeyPath } from './repo'

type Commit = VersionControlOperations['changes']['execute']['input']
type Sync = Pick<Commit, 'workspacePath' | 'target' | 'revision'> & { actionId: 'pull' | 'push' }
type Action =
  | { id: 'pull' | 'push'; labelKey: string; count: number }
  | { id: 'commit' | 'commit-push'; labelKey: string; titleKey: string }

export function quickActions(status: VcsStatus) {
  const { head, upstream, hasConflicts, ahead, behind, dirtyCount } = status
  const target = head.kind === 'branch' ? head.name : null
  const actions: Action[] = []
  if (hasConflicts) return { target, actions }
  if (dirtyCount) {
    actions.push({ id: 'commit', labelKey: 'changes.commit.submit', titleKey: 'changes.commit.title' })
    if (target)
      actions.push({ id: 'commit-push', labelKey: 'changes.commit.submit_push', titleKey: 'changes.commit_push.title' })
  }
  if (behind > 0) actions.push({ id: 'pull', labelKey: 'changes.quick.pull', count: behind })
  if (target && (ahead > 0 || (!upstream && !dirtyCount)))
    actions.push({ id: 'push', labelKey: ahead ? 'changes.quick.push' : 'changes.quick.publish', count: ahead })
  return { target, actions }
}

/** Bind a confirmation to local content, including edits which leave the line counts unchanged. */
export function reviewRevision(path: string, status: VcsStatus, files: readonly VcsChangedFile[]) {
  const hash = createHash('sha256').update(JSON.stringify([normalizeWorkspaceKeyPath(path), status]))
  for (const { path, previousPath, kind, contentDigest, additions, deletions } of files)
    hash.update(JSON.stringify([path, previousPath, kind, contentDigest, additions, deletions]))
  return hash.digest('hex')
}

async function reviewedFiles(
  provider: VcsProvider,
  path: string,
  status: VcsStatus,
  revision: string,
  signal: AbortSignal
) {
  const files = await provider.getDiffSummary(path, { kind: 'working' }, { signal })
  signal.throwIfAborted()
  if (!files.length || status.hasConflicts || reviewRevision(path, status, files) !== revision)
    rejectAction('changes.action.stale', 'Working tree changed since review')
  return files
}

export async function suggestCommit(
  provider: VcsProvider,
  model: ServerPluginContext['model'],
  system: string,
  { workspacePath, revision }: VersionControlOperations['changes']['suggest']['input'],
  signal: AbortSignal
) {
  const read = async () =>
    reviewedFiles(provider, workspacePath, await provider.getStatus(workspacePath, { signal }), revision, signal)
  const files = await read()
  // Send only bounded, repository-relative metadata. Never expose source text or absolute paths.
  let prompt = `Local changes (${files.length} files):\n`
  for (const { path, kind, additions, deletions } of files) {
    const line = JSON.stringify({ path, kind, additions, deletions }) + '\n'
    if (prompt.length + line.length > 16000) {
      prompt += 'Additional files omitted.'
      break
    }
    prompt += line
  }
  const message = await model.generateText({ model: 'quick', system, prompt, signal })
  signal.throwIfAborted()
  await read()
  return message.trim()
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
  request: Commit | Sync,
  signal: AbortSignal
): Promise<VcsActionResult> {
  const { workspacePath, actionId, target } = request
  const before = await provider.getStatus(workspacePath, { signal })
  const current = quickActions(before)
  if (current.target !== target) rejectAction('changes.action.stale', 'Current branch changed')
  if (before.hasConflicts) rejectAction('changes.commit.conflicts', 'Resolve conflicts first')
  if (actionId === 'commit-push' && !target) rejectAction('changes.push.detached_head', 'Cannot push a detached HEAD')
  const action = current.actions.find((entry) => entry.id === actionId)
  if (!action) rejectAction('changes.action.stale', 'Action is no longer available')
  if (!('titleKey' in action)) {
    const working = before.dirtyCount
      ? await provider.getDiffSummary(workspacePath, { kind: 'working' }, { signal })
      : []
    signal.throwIfAborted()
    if (reviewRevision(workspacePath, before, working) !== request.revision)
      rejectAction('changes.action.stale', 'Repository changed since opening the menu')
    if ('message' in request) rejectAction('changes.action.stale', 'Unexpected commit action')
    if (actionId === 'pull') {
      await provider.pull(workspacePath, undefined, { signal })
      return { kind: 'success', labelKey: 'changes.toast.pull_success' }
    }
    await provider.push(workspacePath, pushTarget(before, target), { signal })
    return { kind: 'success', labelKey: 'changes.toast.action_success' }
  }
  if (!('message' in request)) rejectAction('changes.action.stale', 'Commit review required')
  const { message, revision } = request
  if (!message.trim()) rejectAction('changes.commit.empty_message', 'Missing commit message')
  const files = await reviewedFiles(provider, workspacePath, before, revision, signal)
  const paths = files.map((file) => file.path)
  const { sha } = await provider.commit(workspacePath, { message: message.trim(), paths }, { signal })
  const values = { sha: sha.slice(0, 7) }
  if (actionId === 'commit') return { kind: 'success', labelKey: 'changes.commit.success', revision: sha, values }
  try {
    const after = await provider.getStatus(workspacePath, { signal })
    if (
      after.headOid !== sha ||
      after.upstream !== before.upstream ||
      JSON.stringify(after.pushTarget) !== JSON.stringify(before.pushTarget)
    )
      rejectAction('changes.push.branch_changed', 'Push target changed after commit')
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
