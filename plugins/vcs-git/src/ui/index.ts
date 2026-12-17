import { FileDiff } from 'lucide-react'

import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import {
  agentDiffSourcePoint,
  agentRightPanelSlot,
  agentWorkspaceInlineStatusSlot,
  agentWorkspaceProvisionerOptionsSlot
} from '@cherrystudio/plugin-sdk/ui/agent'

import { gitPluginId, gitWorktreeId } from '../contract'
import { DEFAULT_VCS_SETTINGS, VCS_SETTING_KEYS } from '../settings'
import vcsPluginSvg from './assets/vcs-plugin.svg'
import { GitBranchStatusPill } from './GitBranchStatusPill'
import { GitDiffPanel, VCS_CHANGES_PANEL_ID } from './GitDiffPanel'
import { GitLogoIcon } from './GitLogoIcon'
import { vcsDiffSource } from './vcsDiffSource'
import { VcsSettingsCard } from './VcsSettingsCard'
import { WorktreeBaseRefPicker } from './WorktreeBaseRefPicker'

const localeLoaders = Object.fromEntries(
  Object.entries(import.meta.glob<{ default: Record<string, string> }>('../locales/*.json')).map(([file, load]) => [
    file.slice(file.lastIndexOf('/') + 1, -'.json'.length),
    load
  ])
)

export const gitUiPlugin = defineUiPlugin({
  id: gitPluginId,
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
        key: VCS_SETTING_KEYS.worktreeBranchPrefix,
        type: 'string',
        sectionKey: 'settings.section.worktree',
        inputKind: 'code',
        labelKey: 'settings.worktree.branch_prefix.label',
        descriptionKey: 'settings.worktree.branch_prefix.description',
        placeholderKey: 'settings.worktree.branch_prefix.placeholder',
        defaultValue: DEFAULT_VCS_SETTINGS.worktreeBranchPrefix
      },
      {
        key: VCS_SETTING_KEYS.worktreeRootDir,
        type: 'string',
        sectionKey: 'settings.section.worktree',
        inputKind: 'directory',
        labelKey: 'settings.worktree.root_dir.label',
        descriptionKey: 'settings.worktree.root_dir.description',
        placeholderKey: 'settings.worktree.root_dir.placeholder',
        defaultValue: DEFAULT_VCS_SETTINGS.worktreeRootDir
      },
      {
        key: VCS_SETTING_KEYS.worktreeDeleteBranchDefault,
        type: 'select',
        sectionKey: 'settings.section.worktree',
        labelKey: 'settings.worktree.delete_branch.label',
        descriptionKey: 'settings.worktree.delete_branch.description',
        defaultValue: DEFAULT_VCS_SETTINGS.worktreeDeleteBranchDefault,
        options: [
          { value: 'when-safe', labelKey: 'settings.worktree.delete_branch.when_safe' },
          { value: 'always', labelKey: 'settings.worktree.delete_branch.always' },
          { value: 'never', labelKey: 'settings.worktree.delete_branch.never' }
        ]
      },
      {
        key: VCS_SETTING_KEYS.gitInjectAgentContext,
        type: 'boolean',
        sectionKey: 'settings.section.git',
        labelKey: 'settings.git.inject_agent_context.label',
        descriptionKey: 'settings.git.inject_agent_context.description',
        defaultValue: DEFAULT_VCS_SETTINGS.gitInjectAgentContext
      },
      {
        key: VCS_SETTING_KEYS.gitExecutablePath,
        type: 'string',
        sectionKey: 'settings.section.git',
        inputKind: 'path',
        labelKey: 'settings.git.executable_path.label',
        descriptionKey: 'settings.git.executable_path.description',
        placeholderKey: 'settings.git.executable_path.placeholder',
        defaultValue: DEFAULT_VCS_SETTINGS.gitExecutablePath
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
    ctx.slots.register(agentRightPanelSlot, {
      id: VCS_CHANGES_PANEL_ID,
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
    ctx.contribute(agentDiffSourcePoint, vcsDiffSource)
  }
})
