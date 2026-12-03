import { GitBranch } from 'lucide-react'

import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceInlineStatusSlot, agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'

import { GitBranchStatusPill } from './GitBranchStatusPill'
import { WorktreeBaseRefPicker } from './WorktreeBaseRefPicker'

const localeLoaders = Object.fromEntries(
  Object.entries(import.meta.glob<{ default: Record<string, string> }>('../locales/*.json')).map(([file, load]) => [
    file.slice(file.lastIndexOf('/') + 1, -'.json'.length),
    load
  ])
)

export const vcsUiPlugin = defineUiPlugin({
  id: 'builtin.vcs',
  setup(ctx) {
    ctx.i18n.registerLoaders(localeLoaders)
    ctx.settings.register({
      titleKey: 'plugin.title',
      descriptionKey: 'plugin.description',
      icon: GitBranch
    })
    ctx.slots.register(agentWorkspaceProvisionerOptionsSlot, {
      id: 'worktree-options',
      provisionerId: 'worktree',
      component: WorktreeBaseRefPicker
    })
    ctx.slots.register(agentWorkspaceInlineStatusSlot, {
      id: 'git-branch-status',
      component: GitBranchStatusPill
    })
  }
})
