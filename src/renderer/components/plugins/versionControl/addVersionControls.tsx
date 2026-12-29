import { FileDiff, GitBranch } from 'lucide-react'

import type { ExtensionPoint, PluginIconDescriptor } from '@cherrystudio/plugin-sdk/ui'
import {
  agentDiffSourcePoint,
  agentSessionDetailsSlot,
  agentSessionHeaderSlot,
  agentSessionSidebarBadgeSlot,
  agentWorkspaceInlineStatusSlot,
  agentWorkspaceProvisionerOptionsSlot,
  agentWorkspaceSettingsSlot,
  agentWorkspaceSourceSlot
} from '@cherrystudio/plugin-sdk/ui/agent'
import type { PublishedDeclaration } from '@shared/utils/pluginSurfaces'

import { GitBranchStatusPill } from './GitBranchStatusPill'
import { GitChangesSection } from './GitChangesSection'
import { GitCloneWorkspaceSource } from './GitCloneWorkspaceSource'
import { GitProjectSettings } from './GitProjectSettings'
import { GitQuickActions } from './GitQuickActions'
import { vcsDiffSource } from './vcsDiffSource'
import { VcsWorktreeSidebarBadge } from './VcsWorktreeSidebarBadge'
import { WorktreeBaseRefPicker } from './WorktreeBaseRefPicker'

export function addVersionControls(
  {
    header,
    summary,
    branch,
    projectSettings,
    options,
    clone,
    badge,
    diff
  }: NonNullable<PublishedDeclaration['versionControl']>,
  pluginId: string,
  artwork: PluginIconDescriptor,
  id: (key: string) => string,
  add: <T>(point: ExtensionPoint<T>, contribution: T) => void
) {
  if (header) add(agentSessionHeaderSlot, { ...header, id: id(header.id), icon: GitBranch, component: GitQuickActions })
  if (summary)
    add(agentSessionDetailsSlot, { ...summary, id: id(summary.id), icon: FileDiff, component: GitChangesSection })
  if (branch) add(agentWorkspaceInlineStatusSlot, { ...branch, id: id(branch.id), component: GitBranchStatusPill })
  if (projectSettings)
    add(agentWorkspaceSettingsSlot, { ...projectSettings, id: id(projectSettings.id), component: GitProjectSettings })
  if (options)
    add(agentWorkspaceProvisionerOptionsSlot, { ...options, id: id(options.id), component: WorktreeBaseRefPicker })
  if (clone)
    add(agentWorkspaceSourceSlot, { ...clone, id: id(clone.id), ...artwork, component: GitCloneWorkspaceSource })
  if (badge)
    add(agentSessionSidebarBadgeSlot, {
      id: id(badge.id),
      order: badge.order,
      labelKey: badge.labelKey,
      defaultVisible: badge.defaultVisible,
      icon: GitBranch,
      component: ({ scope }) => (
        <VcsWorktreeSidebarBadge scope={scope} pluginId={pluginId} provisionerId={badge.provisionerId} />
      )
    })
  if (diff) add(agentDiffSourcePoint, { ...vcsDiffSource, ...diff, id: id(diff.id) })
}
