import { useEffect, useRef } from 'react'

import { usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import type { AgentWorkspaceProvisionerOptionsProps } from '@cherrystudio/plugin-sdk/ui/agent'
import { Switch } from '@cherrystudio/ui'

import type { GitRefItem, VcsRpcContract } from '../server/rpcContract'
import { GitRefPickerPopover } from './GitRefPickerPopover'
import { formatRefDisplayName, toQualifiedLocalRef } from './groupGitRefs'
import { useWorkspaceBranch } from './useWorkspaceBranch'

/**
 * Inline base-ref selector rendered beside the empty-session workspace mode
 * selector. Lists unified local and remote refs with search and status tags.
 */
export function WorktreeBaseRefPicker(props: AgentWorkspaceProvisionerOptionsProps) {
  return <WorkspaceBaseRefPicker key={props.parentPath} {...props} />
}

function WorkspaceBaseRefPicker({
  parentPath,
  intent,
  value,
  onChange,
  disabled
}: AgentWorkspaceProvisionerOptionsProps) {
  const { t } = usePluginTranslation()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const [currentBranch, setCurrentBranch] = useWorkspaceBranch(parentPath, true)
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
      .getBaseDefaults({ parentPath }, { signal: controller.signal })
      .then((defaults) => {
        if (controller.signal.aborted || !defaults.remote) return
        const latest = readValue(valueRef.current)
        if ((typeof latest?.baseRef === 'string' && latest.baseRef) || typeof latest?.fetchRef === 'string') return
        onChangeRef.current({
          ...latest,
          fetchRemote: defaults.remote.remote,
          fetchRef: defaults.remote.ref
        })
      })
      .catch(() => {})
    return () => controller.abort()
  }, [intent, parentPath, rpc])

  const valueObj = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
  const selectedBaseRef = typeof valueObj?.baseRef === 'string' && valueObj.baseRef ? valueObj.baseRef : undefined
  const activeRef = selectedBaseRef ?? (currentBranch ? toQualifiedLocalRef(currentBranch) : undefined)
  const remoteBase =
    typeof valueObj?.fetchRemote === 'string' &&
    typeof valueObj.fetchRef === 'string' &&
    valueObj.fetchRef.startsWith('refs/heads/')
      ? valueObj.fetchRemote + '/' + formatRefDisplayName(valueObj.fetchRef)
      : undefined
  const usesUpstream = (item: GitRefItem) =>
    Boolean(
      item.upstream &&
      activeRef === item.ref &&
      item.upstream.remote === valueObj?.fetchRemote &&
      item.upstream.ref === valueObj.fetchRef
    )
  const selectBase = (item: GitRefItem, useUpstream: boolean) => {
    const options = { ...valueObj, baseRef: item.ref } as Record<string, unknown>
    delete options.fetchRemote
    delete options.fetchRef
    if (useUpstream && item.upstream) {
      options.fetchRemote = item.upstream.remote
      options.fetchRef = item.upstream.ref
    }
    onChange(options)
  }
  const displayRef =
    remoteBase ?? (selectedBaseRef ? formatRefDisplayName(selectedBaseRef) : (currentBranch ?? undefined))
  const triggerText = displayRef
    ? t('worktree.options.based_on', { ref: displayRef })
    : t('worktree.options.select_base')

  return (
    <GitRefPickerPopover
      pinActiveRef={Boolean(selectedBaseRef)}
      parentPath={parentPath}
      activeRef={activeRef}
      loadInitialBranch={false}
      triggerText={triggerText}
      triggerTestId="worktree-base-ref-trigger"
      side="top"
      disabled={disabled}
      onCurrentBranchChange={setCurrentBranch}
      onSelect={(item) => selectBase(item, usesUpstream(item))}
      renderFooter={(item) => {
        if (!item.upstream) return null
        const source = item.upstream.remote + '/' + formatRefDisplayName(item.upstream.ref)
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
