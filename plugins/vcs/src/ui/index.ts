import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'

import { WorktreeOptionsForm } from './WorktreeOptionsForm'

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
    ctx.slots.register(agentWorkspaceProvisionerOptionsSlot, {
      id: 'worktree-options',
      provisionerId: 'worktree',
      component: WorktreeOptionsForm
    })
  }
})
