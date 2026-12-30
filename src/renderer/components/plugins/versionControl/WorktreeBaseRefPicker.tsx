import { useEffect, useRef, useState } from 'react'

import type { VersionControlContract } from '@cherrystudio/plugin-sdk'
import type {
  VcsBaseSelection,
  VcsRefItem,
  VersionControlOperations
} from '@cherrystudio/protocol/domain/version-control'
import { Button, Selector, Switch } from '@cherrystudio/ui'
import { usePluginRpcClient, usePluginTranslation } from '@renderer/hooks/plugins/pluginScope'
import type { AgentWorkspaceProvisionerOptionsProps } from '@renderer/utils/agentPluginSlots'

import { useWorkspaceBranch } from './useWorkspaceBranch'
import type { ChangeEvent } from './vcsChangesEvents'
import { VcsRefPicker, useVcsRefPicker } from './VcsRefPickerPopover'

function WorktreeUpstreamHint({ item }: { readonly item: VcsRefItem }) {
  if (item.kind !== 'local' || !item.remote) return null
  const { name: source, hint } = item.remote
  return (
    <span className="max-w-28 truncate text-[11px] text-muted-foreground" title={source}>
      {hint}
    </span>
  )
}

function WorktreeRemoteFooter({
  selection,
  onToggle
}: {
  readonly selection?: VcsBaseSelection
  readonly onToggle: (item: VcsRefItem, wantRemote: boolean) => void
}) {
  const { t } = usePluginTranslation()
  const { state } = useVcsRefPicker()
  const item = state.activeItem
  if (!item?.remote) return null
  const label = t('worktree.options.use_upstream', { ref: item.remote.name })
  const checked = selection?.ref === item.ref && selection.usingRemote && selection.label === item.remote.name

  return (
    <Selector.Footer>
      <label title={label} className="flex h-10 cursor-pointer items-center justify-between gap-3 px-3 text-xs">
        <span className="truncate">{label}</span>
        <Switch size="xs" aria-label={label} checked={checked} onCheckedChange={(next) => onToggle(item, next)} />
      </label>
    </Selector.Footer>
  )
}

/**
 * Inline base-ref selector rendered beside the empty-session workspace mode
 * selector. Lists unified local and remote refs with search, status tags, and a
 * persistent remote-fetch preference inherited across branch selections.
 */
type Props = AgentWorkspaceProvisionerOptionsProps & { changeEvent?: ChangeEvent }

export function WorktreeBaseRefPicker(props: Props) {
  return (
    <WorkspaceBaseRefPicker key={`${props.intent ?? ''}:${props.workspaceId ?? ''}:${props.parentPath}`} {...props} />
  )
}

function WorkspaceBaseRefPicker({ workspaceId, changeEvent, parentPath, intent, value, onChange, disabled }: Props) {
  const { t } = usePluginTranslation()
  const rpc = usePluginRpcClient<VersionControlContract>()
  const [currentBranch, setCurrentBranch] = useWorkspaceBranch(parentPath, true, changeEvent)
  type Defaults = VersionControlOperations['refs']['getBaseDefaults']['output']
  const [selection, setSelection] = useState<Defaults | null>()
  const [attempt, retry] = useState(0)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const published = useRef<unknown>(null)

  useEffect(() => {
    if (value && value === published.current) return
    published.current = null
    setSelection(undefined)
    const options =
      value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
    const controller = new AbortController()
    void rpc.refs
      .getBaseDefaults({ parentPath, workspaceId, intent, options }, { signal: controller.signal })
      .then((defaults) => {
        if (controller.signal.aborted) return
        setSelection(defaults)
        if (!defaults.defaulted || !defaults.options) return
        published.current = { ...defaults.retained, ...defaults.options }
        onChangeRef.current(published.current)
      })
      .catch(() => {
        if (!controller.signal.aborted) setSelection(null)
      })
    return () => controller.abort()
  }, [attempt, intent, parentPath, rpc, workspaceId, value])

  if (selection === null) {
    return (
      <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => retry((n) => n + 1)}>
        {t('changes.refresh')}
      </Button>
    )
  }

  const selectBase = (item: VcsRefItem, wantRemote: boolean) => {
    const next = wantRemote ? item.preferredBase : item.base
    if (!selection || !next.options) return
    setSelection({ ...next, retained: selection.retained, persist: selection.persist })
    published.current = { ...selection.retained, ...next.options }
    onChange(published.current)
    if (selection.persist && workspaceId) {
      void rpc.refs.setBaseDefault({ workspaceId, options: next.options }).catch(() => {})
    }
  }
  const preferRemote = selection?.preferRemote ?? false
  const displayRef = selection?.label ?? currentBranch
  const triggerText = !selection
    ? t('common.loading')
    : displayRef
      ? t('worktree.options.based_on', { ref: displayRef })
      : t('worktree.options.select_base')

  return (
    <VcsRefPicker.Root
      parentPath={parentPath}
      activeRef={selection?.ref}
      disabled={disabled || !selection}
      onCurrentBranchChange={setCurrentBranch}
      onSelect={(item) => selectBase(item, preferRemote)}>
      <VcsRefPicker.Trigger text={triggerText} testId="worktree-base-ref-trigger" />
      <VcsRefPicker.Content side="top">
        <VcsRefPicker.List>
          {(row) => (
            <VcsRefPicker.BranchRow row={row} hint={preferRemote ? <WorktreeUpstreamHint item={row.item} /> : null} />
          )}
        </VcsRefPicker.List>
        <WorktreeRemoteFooter selection={selection} onToggle={selectBase} />
      </VcsRefPicker.Content>
    </VcsRefPicker.Root>
  )
}
