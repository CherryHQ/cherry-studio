import { useEffect, useRef, useState } from 'react'

import { usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import type { AgentWorkspaceProvisionerOptionsProps } from '@cherrystudio/plugin-sdk/ui/agent'
import { Switch } from '@cherrystudio/ui'

import type { GitRefItem, VcsRpcContract } from '../server/rpcContract'
import { GitRefPickerPopover } from './GitRefPickerPopover'
import { formatRefDisplayName, toQualifiedLocalRef } from './groupGitRefs'
import { useWorkspaceBranch } from './useWorkspaceBranch'

function remoteSourceForItem(item: GitRefItem): { remote: string; ref: string } | undefined {
  if (item.upstream) return item.upstream
  if (item.kind === 'remote') {
    const slash = item.name.indexOf('/')
    if (slash > 0 && slash < item.name.length - 1) {
      return {
        remote: item.name.slice(0, slash),
        ref: `refs/heads/${item.name.slice(slash + 1)}`
      }
    }
  }
  return undefined
}

/**
 * Inline base-ref selector rendered beside the empty-session workspace mode
 * selector. Lists unified local and remote refs with search, status tags, and a
 * persistent remote-fetch preference inherited across branch selections.
 */
export function WorktreeBaseRefPicker(props: AgentWorkspaceProvisionerOptionsProps) {
  return <WorkspaceBaseRefPicker key={`${props.workspaceId ?? ''}:${props.parentPath}`} {...props} />
}

function WorkspaceBaseRefPicker({
  workspaceId,
  parentPath,
  intent,
  value,
  onChange,
  disabled
}: AgentWorkspaceProvisionerOptionsProps) {
  const { t } = usePluginTranslation()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const [currentBranch, setCurrentBranch] = useWorkspaceBranch(parentPath, true)
  const [defaultPreferRemote, setDefaultPreferRemote] = useState(false)
  const valueRef = useRef(value)
  valueRef.current = value
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const requestedDefaultRef = useRef(false)

  const readValue = (current: unknown) =>
    typeof current === 'object' && current !== null ? (current as Record<string, unknown>) : null

  useEffect(() => {
    if (requestedDefaultRef.current || intent === 'fork') return
    requestedDefaultRef.current = true
    const initial = readValue(valueRef.current)
    if ((typeof initial?.baseRef === 'string' && initial.baseRef) || typeof initial?.fetchRef === 'string') return
    const controller = new AbortController()
    void rpc.worktree
      .getBaseDefaults({ parentPath, ...(workspaceId ? { workspaceId } : {}) }, { signal: controller.signal })
      .then((defaults) => {
        if (controller.signal.aborted) return
        const resolvedPreferRemote = defaults.preferRemote ?? defaults.startFromRemote
        setDefaultPreferRemote(resolvedPreferRemote)
        if (!defaults.baseRef && !defaults.remote) return
        const latest = readValue(valueRef.current)
        if ((typeof latest?.baseRef === 'string' && latest.baseRef) || typeof latest?.fetchRef === 'string') return
        const next: Record<string, unknown> = { ...latest }
        if (defaults.baseRef) next.baseRef = defaults.baseRef
        if (defaults.remote) {
          next.fetchRemote = defaults.remote.remote
          next.fetchRef = defaults.remote.ref
        }
        if (defaults.preferRemote !== undefined) next.preferRemote = defaults.preferRemote
        else if (defaults.remote) next.preferRemote = true
        onChangeRef.current(next)
      })
      .catch(() => {})
    return () => controller.abort()
  }, [intent, parentPath, rpc, workspaceId])

  const valueObj = readValue(value)
  const selectedBaseRef = typeof valueObj?.baseRef === 'string' && valueObj.baseRef ? valueObj.baseRef : undefined
  const activeRef = selectedBaseRef ?? (currentBranch ? toQualifiedLocalRef(currentBranch) : undefined)
  const remoteBase =
    typeof valueObj?.fetchRemote === 'string' &&
    typeof valueObj.fetchRef === 'string' &&
    valueObj.fetchRef.startsWith('refs/heads/')
      ? valueObj.fetchRemote + '/' + formatRefDisplayName(valueObj.fetchRef)
      : undefined
  const preferRemote =
    typeof valueObj?.preferRemote === 'boolean' ? valueObj.preferRemote : Boolean(remoteBase) || defaultPreferRemote

  const usesUpstream = (item: GitRefItem) => {
    const source = remoteSourceForItem(item)
    return Boolean(
      source && activeRef === item.ref && source.remote === valueObj?.fetchRemote && source.ref === valueObj.fetchRef
    )
  }

  const selectBase = (item: GitRefItem, wantRemote: boolean) => {
    const remoteSource = wantRemote ? remoteSourceForItem(item) : undefined
    const options = { ...valueObj, baseRef: item.ref, preferRemote: wantRemote } as Record<string, unknown>
    delete options.fetchRemote
    delete options.fetchRef
    if (remoteSource) {
      options.fetchRemote = remoteSource.remote
      options.fetchRef = remoteSource.ref
    }
    onChange(options)
    if (intent !== 'fork' && workspaceId) {
      void rpc.worktree
        .setBaseDefault?.({
          workspaceId,
          baseRef: item.ref,
          fetchRemote: remoteSource?.remote,
          fetchRef: remoteSource?.ref,
          preferRemote: wantRemote
        })
        .catch(() => {})
    }
  }

  const displayRef =
    remoteBase ?? (selectedBaseRef ? formatRefDisplayName(selectedBaseRef) : (currentBranch ?? undefined))
  const triggerText = displayRef
    ? t('worktree.options.based_on', { ref: displayRef })
    : t('worktree.options.select_base')

  return (
    <GitRefPickerPopover
      parentPath={parentPath}
      activeRef={activeRef}
      loadInitialBranch={false}
      triggerText={triggerText}
      triggerTestId="worktree-base-ref-trigger"
      side="top"
      disabled={disabled}
      onCurrentBranchChange={setCurrentBranch}
      onSelect={(item) => selectBase(item, preferRemote)}
      renderRowHint={(item) => {
        if (!preferRemote || item.kind !== 'local' || !item.upstream) return null
        const upstreamBranch = formatRefDisplayName(item.upstream.ref)
        const source = item.upstream.remote + '/' + upstreamBranch
        const hint = upstreamBranch === item.name ? item.upstream.remote : source
        return (
          <span className="max-w-28 truncate text-[11px] text-muted-foreground" title={source}>
            {hint}
          </span>
        )
      }}
      renderFooter={(item) => {
        const remoteSource = remoteSourceForItem(item)
        if (!remoteSource) return null
        const source = remoteSource.remote + '/' + formatRefDisplayName(remoteSource.ref)
        const label = t('worktree.options.use_upstream', { ref: source })
        return (
          <label
            title={label}
            className="flex h-10 shrink-0 cursor-pointer items-center justify-between gap-3 border-t border-border-subtle px-3 text-xs">
            <span className="truncate">{label}</span>
            <Switch
              size="xs"
              aria-label={label}
              checked={usesUpstream(item)}
              onCheckedChange={(checked) => selectBase(item, checked)}
            />
          </label>
        )
      }}
    />
  )
}
