import {
  PluginError,
  PluginErrorCode,
  type VcsBaseSelection,
  type VersionControlOperations
} from '@cherrystudio/plugin-sdk'

import type { Git } from './git'
import { normalizeDefaultBase, type WorktreeProjectDefaultBase } from './projectSettings'
import { formatRefDisplayName } from './refs'
import type { GitBranchPage, GitRefItem, InspectSwitchResult } from './rpcContract'

export function environmentView(
  status: Awaited<ReturnType<Git['getEnvironmentStatus']>>,
  root: string
): VersionControlOperations['env']['status']['output'] {
  const missingTools = status.reason === 'macos_clt_missing'
  return {
    tone: status.installed ? 'success' : missingTools ? 'warning' : 'error',
    labelKey: status.installed
      ? 'settings.status.ready'
      : missingTools
        ? 'settings.status.clt_missing'
        : 'settings.status.missing',
    helpUrl: 'https://git-scm.com/downloads',
    fields: [
      { labelKey: 'settings.status.version_label', value: status.version ? 'v' + status.version : '—' },
      { labelKey: 'settings.status.binary_label', value: status.binaryPath ?? '—' },
      { labelKey: 'settings.status.worktrees_root_label', value: root, wide: true }
    ],
    ...(!status.installed && { hintKey: missingTools ? 'settings.status.clt_hint' : 'settings.status.missing_hint' }),
    ...(missingTools && { copyText: 'xcode-select --install' })
  }
}

export const projectMode = {
  labelKey: 'project.default_mode.label',
  descriptionKey: 'project.default_mode.description',
  options: [
    { value: 'current', labelKey: 'project.default_mode.current_checkout' },
    { value: 'worktree', labelKey: 'worktree.label' }
  ]
}

export function validateProjectMode(value: string) {
  if (value === 'current' || value === 'worktree') return value
  throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Unknown checkout mode')
}

export function switchAction({
  isCurrent,
  checkedOutInWorktree,
  targetBranchName,
  dirtyCount
}: InspectSwitchResult): VersionControlOperations['branch']['inspectSwitch']['output'] {
  if (isCurrent) return { action: 'current', targetBranchName }
  if (checkedOutInWorktree) return { action: 'blocked', reasonKey: 'branch.switch.worktree_conflict', targetBranchName }
  if (!dirtyCount) return { action: 'switch', strategy: 'normal', targetBranchName }
  return {
    action: 'confirm',
    targetBranchName,
    dirtyCount,
    choices: [
      { value: 'normal', labelKey: 'branch.switch.action_carry' },
      { value: 'stash', labelKey: 'branch.switch.action_stash' }
    ]
  }
}

export function baseSelection(options: WorktreeProjectDefaultBase): VcsBaseSelection {
  const { baseRef, fetchRemote, fetchRef, preferRemote } = options
  const remote = fetchRemote && fetchRef ? fetchRemote + '/' + formatRefDisplayName(fetchRef) : undefined
  return {
    ref: baseRef,
    label: remote || (baseRef && formatRefDisplayName(baseRef)),
    preferRemote: preferRemote ?? !!remote,
    usingRemote: !!remote,
    ...(baseRef || remote ? { options: { ...options } } : {})
  }
}

export function readBaseOptions(input: VersionControlOperations['refs']['getBaseDefaults']['input']) {
  const { baseRef, fetchRemote, fetchRef, preferRemote, ...retained } = input.options ?? {}
  const selected = normalizeDefaultBase({ baseRef, fetchRemote, fetchRef, preferRemote })
  return { selected, retained, persist: !!input.workspaceId && input.intent !== 'fork' }
}

function reference({ upstream, ...item }: GitRefItem) {
  const tracking = upstream && formatRefDisplayName(upstream.ref)
  const source = upstream && upstream.remote + '/' + tracking
  return {
    ...item,
    remoteName: item.kind === 'remote' ? item.name.split('/')[0] : undefined,
    remote: upstream && source ? { name: source, hint: tracking === item.name ? upstream.remote : source } : undefined,
    base: baseSelection({ baseRef: item.ref, preferRemote: false }),
    preferredBase: baseSelection({
      baseRef: item.ref,
      preferRemote: true,
      ...(upstream && { fetchRemote: upstream.remote, fetchRef: upstream.ref })
    })
  }
}

export function branchView(page: GitBranchPage) {
  return {
    ...page,
    items: page.items.map(({ name, local, remotes }) => ({
      name,
      local: local && reference(local),
      remotes: remotes.map(reference)
    }))
  }
}
