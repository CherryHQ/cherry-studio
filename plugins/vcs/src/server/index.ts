import path from 'node:path'

import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook, agentWorkspaceProvisionerToken } from '@cherrystudio/plugin-sdk/server/agent'

import { createGitContextProvider } from './agentContext'
import { createGit } from './git'
import { createWorktreeProvisioner } from './worktreeProvisioner'

export const VCS_PLUGIN_ID = 'builtin.vcs'

export const vcsServerPlugin = defineServerPlugin({
  id: VCS_PLUGIN_ID,
  setup(ctx) {
    const git = createGit(ctx.system)
    ctx.registerProvider(
      agentWorkspaceProvisionerToken,
      createWorktreeProvisioner({ git, worktreesRoot: path.join(ctx.paths.data, 'worktrees'), logger: ctx.logger })
    )
    ctx.hooks.tap(agentContextProviderHook, createGitContextProvider(git))
  }
})
