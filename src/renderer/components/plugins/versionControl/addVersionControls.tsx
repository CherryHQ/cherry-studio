import { defineEvent } from '@cherrystudio/plugin-sdk'
import type { ExtensionPoint } from '@renderer/types/plugin'
import {
  agentDiffSourcePoint,
  agentWorkspaceInlineStatusSlot,
  agentWorkspaceProvisionerOptionsSlot,
  agentWorkspaceSettingsSlot,
  agentWorkspaceSourceSlot
} from '@renderer/utils/agentPluginSlots'
import type { PluginIconComponent, PluginSvgIcon } from '@renderer/utils/pluginUi'
import type { PublishedDeclaration } from '@shared/utils/pluginSurfaces'

import { VcsBranchStatusPill } from './VcsBranchStatusPill'
import { VcsCloneWorkspaceSource } from './VcsCloneWorkspaceSource'
import { createVcsDiffSource } from './vcsDiffSource'
import { VcsProjectSettings } from './VcsProjectSettings'
import { WorktreeBaseRefPicker } from './WorktreeBaseRefPicker'

export function addVersionControls(
  pluginId: string,
  {
    changeEvent: event,
    branch,
    projectSettings,
    options,
    clone,
    diff
  }: NonNullable<PublishedDeclaration['versionControl']>,
  artwork: (entry: { icon?: string; artwork?: string }) => { icon: PluginIconComponent; svgIcon?: PluginSvgIcon },
  id: (key: string) => string,
  add: <T>(point: ExtensionPoint<T>, contribution: T) => void
) {
  const changeEvent = event ? defineEvent<{ workspacePath: string }>(pluginId, event) : undefined
  if (branch)
    add(agentWorkspaceInlineStatusSlot, {
      ...branch,
      id: id(branch.id),
      component: (props) => <VcsBranchStatusPill {...props} changeEvent={changeEvent} />
    })
  if (projectSettings)
    add(agentWorkspaceSettingsSlot, { ...projectSettings, id: id(projectSettings.id), component: VcsProjectSettings })
  if (options)
    add(agentWorkspaceProvisionerOptionsSlot, {
      ...options,
      id: id(options.id),
      component: (props) => <WorktreeBaseRefPicker {...props} changeEvent={changeEvent} />
    })
  if (clone)
    add(agentWorkspaceSourceSlot, {
      ...clone,
      id: id(clone.id),
      ...artwork(clone),
      component: (props) => <VcsCloneWorkspaceSource {...props} progressEvent={clone.progressEvent} />
    })
  if (diff) add(agentDiffSourcePoint, { ...createVcsDiffSource(diff.events), order: diff.order, id: id(diff.id) })
}
