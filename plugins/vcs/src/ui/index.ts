import { GitBranch } from 'lucide-react'

import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import {
  agentDiffSourcePoint,
  agentSessionDetailsSlot,
  agentWorkspaceInlineStatusSlot,
  agentWorkspaceProvisionerOptionsSlot
} from '@cherrystudio/plugin-sdk/ui/agent'

import { gitProviderId, gitWorktreeId } from '../contract'
import vcsPluginSvg from './assets/vcs-plugin.svg'
import { GitBranchStatusPill } from './GitBranchStatusPill'
import { GitChangesSection } from './GitChangesSection'
import { vcsDiffSource } from './vcsDiffSource'
import { WorktreeBaseRefPicker } from './WorktreeBaseRefPicker'

const localeLoaders = Object.fromEntries(
  Object.entries(import.meta.glob<{ default: Record<string, string> }>('../locales/*.json')).map(([file, load]) => [
    file.slice(file.lastIndexOf('/') + 1, -'.json'.length),
    load
  ])
)

export const vcsUiPlugin = defineUiPlugin({
  id: gitProviderId,
  icon: GitBranch,
  svgIcon: vcsPluginSvg,
  i18n: {
    loaders: localeLoaders
  },
  settings: {
    titleKey: 'plugin.title',
    descriptionKey: 'plugin.description',
    icon: GitBranch,
    svgIcon: vcsPluginSvg,
    schema: [
      {
        key: 'worktree.branchPrefix',
        type: 'string',
        labelKey: 'settings.worktree.branch_prefix.label',
        descriptionKey: 'settings.worktree.branch_prefix.description',
        placeholderKey: 'settings.worktree.branch_prefix.placeholder',
        defaultValue: 'cherry/'
      },
      {
        key: 'worktree.rootDir',
        type: 'string',
        labelKey: 'settings.worktree.root_dir.label',
        descriptionKey: 'settings.worktree.root_dir.description',
        placeholderKey: 'settings.worktree.root_dir.placeholder',
        defaultValue: ''
      },
      {
        key: 'worktree.deleteBranchDefault',
        type: 'select',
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
        key: 'git.injectAgentContext',
        type: 'boolean',
        labelKey: 'settings.git.inject_agent_context.label',
        descriptionKey: 'settings.git.inject_agent_context.description',
        defaultValue: true
      },
      {
        key: 'git.executablePath',
        type: 'string',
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
    ctx.slots.register(agentSessionDetailsSlot, {
      id: 'git-changes',
      component: GitChangesSection
    })
    ctx.contribute(agentDiffSourcePoint, vcsDiffSource)
  }
})
