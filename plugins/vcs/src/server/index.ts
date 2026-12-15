import path from 'node:path'

import { type CallContext, defineServerPlugin, implement } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook, agentWorkspaceProvisionerToken } from '@cherrystudio/plugin-sdk/server/agent'

import { createGitContextProvider } from './agentContext'
import { createGit } from './git'
import { getWorkspaceCurrentBranch, inspectBranchSwitch, listGitRefs, switchBranch } from './refs'
import { vcsRpcContract } from './rpcContract'
import { readVcsSettings } from './settings'
import { createWorktreeProvisioner } from './worktreeProvisioner'

export const VCS_PLUGIN_ID = 'builtin.vcs'

export const vcsServerPlugin = defineServerPlugin({
  id: VCS_PLUGIN_ID,
  hooks: [{ id: agentContextProviderHook.id, onError: 'pass' }],
  setup(ctx) {
    const getSettings = () => readVcsSettings(ctx.storage)
    const git = createGit(ctx.system, process.platform, {
      getExecutableOverride: async () => (await getSettings()).gitExecutablePath || undefined
    })
    const legacyWorktreesRoot = path.join(ctx.paths.data, 'worktrees')
    const defaultWorktreesRoot = ctx.paths.home ? path.join(ctx.paths.home, 'worktrees') : legacyWorktreesRoot
    ctx.registerProvider(
      agentWorkspaceProvisionerToken,
      createWorktreeProvisioner({
        git,
        worktreesRoot: defaultWorktreesRoot,
        legacyWorktreesRoot: defaultWorktreesRoot !== legacyWorktreesRoot ? legacyWorktreesRoot : undefined,
        logger: ctx.logger,
        getSettings
      })
    )
    ctx.hooks.tap(agentContextProviderHook, createGitContextProvider(git, { getSettings }))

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
        },
        branch: {
          inspectSwitch: osContract.branch.inspectSwitch.handler(({ input, context }) =>
            inspectBranchSwitch(git, input.workspacePath, input.targetRef, input.targetKind, context.signal)
          ),
          switch: osContract.branch.switch.handler(({ input, context }) =>
            switchBranch(git, input.workspacePath, input.targetRef, input.targetKind, input.strategy, context.signal)
          )
        }
      })
    )
  }
})
