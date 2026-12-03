import path from 'node:path'

import { type CallContext, defineServerPlugin, implement } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook, agentWorkspaceProvisionerToken } from '@cherrystudio/plugin-sdk/server/agent'

import { createGitContextProvider } from './agentContext'
import { createGit } from './git'
import { getWorkspaceCurrentBranch, listGitRefs } from './refs'
import { vcsRpcContract } from './rpcContract'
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

    const osContract = implement(vcsRpcContract).$context<CallContext>()
    ctx.registerRpcRouter(
      osContract.router({
        worktree: {
          listRefs: osContract.worktree.listRefs.handler(({ input, context }) =>
            listGitRefs(git, input.parentPath, { query: input.query, limit: input.limit }, context.signal)
          ),
          getCurrentBranch: osContract.worktree.getCurrentBranch.handler(({ input, context }) =>
            getWorkspaceCurrentBranch(git, input.workspacePath, context.signal)
          )
        }
      })
    )
  }
})
