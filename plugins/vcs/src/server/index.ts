import path from 'node:path'

import { type CallContext, defineServerPlugin, implement } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook, agentWorkspaceProvisionerToken } from '@cherrystudio/plugin-sdk/server/agent'

import { vcsProviderToken } from '../contract'
import { createGitContextProvider } from './agentContext'
import { createGit } from './git'
import { createGitRefReader } from './gitRefReader'
import { switchBranch } from './refs'
import { vcsRpcContract } from './rpcContract'
import { readVcsSettings } from './settings'
import { createGitVcsProvider } from './vcsProvider'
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
    const lifetime = new AbortController()
    ctx.onDispose(() => lifetime.abort())
    const refs = createGitRefReader(git, ctx.memoryCache, lifetime.signal)
    const provider = createGitVcsProvider(git, {
      tempDir: path.join(ctx.paths.data, 'tmp'),
      onCheckout: refs.invalidate
    })
    ctx.registerProvider(vcsProviderToken, provider)
    const legacyWorktreesRoot = path.join(ctx.paths.data, 'worktrees')
    const defaultWorktreesRoot = ctx.paths.userAssets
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
          getCachedRefs: osContract.worktree.getCachedRefs.handler(({ input }) => refs.getCachedRefs(input)),
          listRefs: osContract.worktree.listRefs.handler(({ input, context }) => refs.listRefs(input, context.signal)),
          getCurrentBranch: osContract.worktree.getCurrentBranch.handler(({ input, context }) =>
            refs.getCurrentBranch(input, context.signal)
          )
        },
        branch: {
          inspectSwitch: osContract.branch.inspectSwitch.handler(({ input, context }) =>
            refs.inspectSwitch(input, context.signal)
          ),
          switch: osContract.branch.switch.handler(async ({ input, context }) => {
            try {
              return await switchBranch(
                git,
                input.workspacePath,
                input.targetRef,
                input.targetKind,
                input.strategy,
                context.signal
              )
            } finally {
              refs.invalidate()
            }
          })
        },
        changes: {
          status: osContract.changes.status.handler(({ input, context }) =>
            provider.getStatus(input.workspacePath, { signal: context.signal })
          ),
          summary: osContract.changes.summary.handler(async ({ input, context }) => [
            ...(await provider.getDiffSummary(input.workspacePath, input.scope, { signal: context.signal }))
          ]),
          fileDiff: osContract.changes.fileDiff.handler(({ input, context }) =>
            provider.getFileDiff(input.workspacePath, input.scope, input.filePath, {
              signal: context.signal,
              full: input.full
            })
          ),
          stage: osContract.changes.stage.handler(async ({ input, context }) => {
            await provider.stage(input.workspacePath, input.paths, { signal: context.signal })
            return { ok: true as const }
          }),
          unstage: osContract.changes.unstage.handler(async ({ input, context }) => {
            await provider.unstage(input.workspacePath, input.paths, { signal: context.signal })
            return { ok: true as const }
          }),
          discard: osContract.changes.discard.handler(async ({ input, context }) => {
            await provider.discard(input.workspacePath, input.paths, { signal: context.signal })
            return { ok: true as const }
          }),
          commit: osContract.changes.commit.handler(({ input, context }) =>
            provider.commit(
              input.workspacePath,
              { message: input.message, amend: input.amend, paths: input.paths },
              { signal: context.signal }
            )
          ),
          push: osContract.changes.push.handler(async ({ input, context }) => {
            await provider.push(
              input.workspacePath,
              { remote: input.remote, branch: input.branch, setUpstream: input.setUpstream },
              { signal: context.signal }
            )
            return { ok: true as const }
          })
        }
      })
    )
  }
})
