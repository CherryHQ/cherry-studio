import { FileDiff, GitBranch } from 'lucide-react'

import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import {
  agentDiffSourcePoint,
  agentRightPanelSlot,
  agentSessionSidebarBadgeSlot,
  agentWorkspaceInlineStatusSlot,
  agentWorkspaceProvisionerOptionsSlot,
  agentWorkspaceSettingsSlot,
  agentWorkspaceSourceSlot
} from '@cherrystudio/plugin-sdk/ui/agent'

import { gitProviderId, gitWorktreeId } from '../contract'
import vcsPluginSvg from './assets/vcs-plugin.svg'
import { GitBranchStatusPill } from './GitBranchStatusPill'
import { GitCloneWorkspaceSource } from './GitCloneWorkspaceSource'
import { GitDiffPanel, VCS_CHANGES_PANEL_ID } from './GitDiffPanel'
import { GitLogoIcon } from './GitLogoIcon'
import { GitProjectSettings } from './GitProjectSettings'
import { vcsDiffSource } from './vcsDiffSource'
import { VcsSettingsCard } from './VcsSettingsCard'
import { VcsWorktreeSidebarBadge } from './VcsWorktreeSidebarBadge'
import { WorktreeBaseRefPicker } from './WorktreeBaseRefPicker'

const localeLoaders = Object.fromEntries(
  Object.entries(import.meta.glob<{ default: Record<string, string> }>('../locales/*.json')).map(([file, load]) => [
    file.slice(file.lastIndexOf('/') + 1, -'.json'.length),
    load
  ])
)

export const vcsUiPlugin = defineUiPlugin({
  id: gitProviderId,
  icon: GitLogoIcon,
  svgIcon: vcsPluginSvg,
  i18n: {
    loaders: localeLoaders
  },
  settings: {
    titleKey: 'plugin.title',
    descriptionKey: 'plugin.description',
    icon: GitLogoIcon,
    component: VcsSettingsCard,
    componentPlacement: 'top',
    componentTitleKey: 'settings.status.title',
    schema: [
      {
        key: 'worktree.branchPrefix',
        type: 'string',
        sectionKey: 'settings.section.worktree',
        inputKind: 'code',
        labelKey: 'settings.worktree.branch_prefix.label',
        descriptionKey: 'settings.worktree.branch_prefix.description',
        placeholderKey: 'settings.worktree.branch_prefix.placeholder',
        defaultValue: 'cherry/'
      },
      {
        key: 'worktree.rootDir',
        type: 'string',
        sectionKey: 'settings.section.worktree',
        inputKind: 'directory',
        labelKey: 'settings.worktree.root_dir.label',
        descriptionKey: 'settings.worktree.root_dir.description',
        placeholderKey: 'settings.worktree.root_dir.placeholder',
        defaultValue: ''
      },
      {
        key: 'worktree.deleteBranchDefault',
        type: 'select',
        sectionKey: 'settings.section.worktree',
        labelKey: 'settings.worktree.delete_branch.label',
        descriptionKey: 'settings.worktree.delete_branch.description',
        defaultValue: 'when-safe',
        options: [
          { value: 'when-safe', labelKey: 'settings.worktree.delete_branch.when_safe' },
          { value: 'always', labelKey: 'settings.worktree.delete_branch.always' },
          { value: 'never', labelKey: 'settings.worktree.delete_branch.never' }
        ]
      },
      {
        key: 'worktree.startFromRemote',
        type: 'boolean',
        sectionKey: 'settings.section.worktree',
        labelKey: 'settings.worktree.start_from_remote.label',
        descriptionKey: 'settings.worktree.start_from_remote.description',
        defaultValue: false
      },
      {
        key: 'git.injectAgentContext',
        type: 'boolean',
        sectionKey: 'settings.section.git',
        labelKey: 'settings.git.inject_agent_context.label',
        descriptionKey: 'settings.git.inject_agent_context.description',
        defaultValue: true
      },
      {
        key: 'git.executablePath',
        type: 'string',
        sectionKey: 'settings.section.git',
        inputKind: 'path',
        labelKey: 'settings.git.executable_path.label',
        descriptionKey: 'settings.git.executable_path.description',
        placeholderKey: 'settings.git.executable_path.placeholder',
        defaultValue: ''
      }
    ]
  },
  setup(ctx) {
    ctx.slots.register(agentWorkspaceProvisionerOptionsSlot, {
      id: 'worktree-options',
      provisionerId: gitWorktreeId,
      component: WorktreeBaseRefPicker
    })
    ctx.slots.register(agentWorkspaceInlineStatusSlot, {
      id: 'git-branch-status',
      component: GitBranchStatusPill
    })
    ctx.slots.register(agentWorkspaceSettingsSlot, {
      id: 'worktree-project-settings',
      component: GitProjectSettings
    })
    ctx.slots.register(agentWorkspaceSourceSlot, {
      id: 'git-clone',
      order: 10,
      labelKey: 'workspace.source.git_clone.label',
      icon: GitLogoIcon,
      svgIcon: vcsPluginSvg,
      component: GitCloneWorkspaceSource
    })
    ctx.slots.register(agentRightPanelSlot, {
      id: VCS_CHANGES_PANEL_ID,
      overview: { order: 10 },
      order: 10,
      icon: FileDiff,
      titleKey: 'panel.diff.title',
      widthPreset: 'inspector',
      resolve: (scope) => {
        if (!scope.workspacePath) return null
        return {
          instanceKey: `vcs-changes:${scope.workspacePath}`,
          readiness: 'ready',
          canMaximize: true
        }
      },
      component: GitDiffPanel
    })
    ctx.slots.register(agentSessionSidebarBadgeSlot, {
      id: 'worktree',
      order: 10,
      labelKey: 'sidebar.badge.worktree.label',
      icon: GitBranch,
      defaultVisible: false,
      component: VcsWorktreeSidebarBadge
    })
    ctx.contribute(agentDiffSourcePoint, vcsDiffSource)
  }
})
