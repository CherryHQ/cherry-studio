import { usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import type { AgentWorkspaceProvisionerOptionsProps } from '@cherrystudio/plugin-sdk/ui/agent'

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

function WorkspaceBaseRefPicker({ parentPath, value, onChange, disabled }: AgentWorkspaceProvisionerOptionsProps) {
  const { t } = usePluginTranslation()
  const [currentBranch, setCurrentBranch] = useWorkspaceBranch(parentPath, true)

  const valueObj = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
  const selectedBaseRef = typeof valueObj?.baseRef === 'string' && valueObj.baseRef ? valueObj.baseRef : undefined
  const activeRef = selectedBaseRef ?? (currentBranch ? toQualifiedLocalRef(currentBranch) : undefined)
  const displayRef = selectedBaseRef ? formatRefDisplayName(selectedBaseRef) : (currentBranch ?? undefined)
  const triggerText = displayRef
    ? t('worktree.options.based_on', { ref: displayRef })
    : t('worktree.options.select_base')

  return (
    <GitRefPickerPopover
      parentPath={parentPath}
      activeRef={activeRef}
      currentBranch={currentBranch}
      triggerText={triggerText}
      triggerTestId="worktree-base-ref-trigger"
      disabled={disabled}
      onCurrentBranchChange={setCurrentBranch}
      onSelect={(item) => onChange({ ...valueObj, baseRef: item.ref })}
    />
  )
}
