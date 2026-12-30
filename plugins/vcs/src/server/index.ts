import path from 'node:path'

import { type CallContext, defineServerPlugin, implement } from '@cherrystudio/plugin-sdk/server'
import * as agent from '@cherrystudio/plugin-sdk/server/agent'

import manifest from '../../plugin.json' with { type: 'json' }
import { vcsProviderToken, vcsTargetBranchChangedEvent } from '../contract'
import { VCS_CLONE_PROGRESS_EVENT, VCS_TURN_SNAPSHOTS_UPDATED_EVENT } from '../contract/events'
import { createGitContextProvider } from './agentContext'
import { cloneGitRepository, preflightGitClone } from './clone'
import { createGit } from './git'
import { createGitRefReader } from './gitRefReader'
import {
  readWorkspaceDefaultMode,
  readWorkspaceProjectSettings,
  writeWorkspaceDefaultBase,
  writeWorkspaceDefaultMode
} from './projectSettings'
import { switchBranch } from './refs'
import { createRepositoryStorageProvider } from './repositoryStorageProvider'
import { vcsRpcContract } from './rpcContract'
import { DEFAULT_VCS_SETTINGS, readVcsSettings, resolveWorktreesRoot } from './settings'
import { surfaces } from './surfaces'
import { createTurnSnapshotManager } from './turnSnapshots'
import { createGitVcsProvider } from './vcsProvider'
import { createWorkspaceStorageProvider } from './workspaceStorageProvider'
import { createWorktreeProvisioner, resolveWorktreeDefaultBase } from './worktreeProvisioner'

// Older SDK 1.0 hosts link the namespace but do not export storage capabilities.
const {
  agentContextProviderHook,
  agentWorkspaceProvisionerToken,
  agentRepositoryStorageProviderToken,
  agentWorkspaceStorageProviderToken,
  agentTurnBeforeHook,
  agentTurnAfterHook
} = agent

export default defineServerPlugin({
  id: manifest.name,
  version: manifest.version,
  setup(ctx) {
    const getSettings = () => readVcsSettings(ctx.storage).catch(() => DEFAULT_VCS_SETTINGS)
    const git = createGit(ctx.system, process.platform, {
      getExecutableOverride: async () => (await getSettings()).gitExecutablePath || undefined
    })
    const activeCloneDirs = new Set<string>()
    const lifetime = new AbortController()
    ctx.onDispose(() => {
      lifetime.abort()
      activeCloneDirs.clear()
    })
    const refs = createGitRefReader(git, ctx.memoryCache, lifetime.signal)
    const provider = createGitVcsProvider(git, {
      tempDir: path.join(ctx.paths.data, 'tmp'),
      storage: ctx.storage,
      onCheckout: refs.invalidate
    })
    ctx.registerProvider(vcsProviderToken, provider)
    const {
      repositories: reposRoot,
      userAssets: defaultWorktreesRoot,
      legacyWorktrees: legacyWorktreesRoot
    } = ctx.paths
    if (!reposRoot) throw new Error('Missing repositories root')
    ctx.registerSurfaces({
      declaration: surfaces,
      identity: async () => ctx.pluginId,
      read: async () => ({ actions: [] })
    })
    ctx.registerProvider(
      agentWorkspaceProvisionerToken,
      createWorktreeProvisioner({
        git,
        worktreesRoot: defaultWorktreesRoot,
        legacyWorktreesRoot: defaultWorktreesRoot !== legacyWorktreesRoot ? legacyWorktreesRoot : undefined,
        logger: ctx.logger,
        getSettings,
        readProjectMode: (workspaceId) => readWorkspaceDefaultMode(ctx.storage, workspaceId),
        writeProjectMode: (workspaceId, mode) => writeWorkspaceDefaultMode(ctx.storage, workspaceId, mode),
        readProjectSettings: (workspaceId) => readWorkspaceProjectSettings(ctx.storage, workspaceId),
        writeProjectDefaultBase: (workspaceId, defaultBase) =>
          writeWorkspaceDefaultBase(ctx.storage, workspaceId, defaultBase)
      })
    )
    if (agentWorkspaceStorageProviderToken) {
      ctx.registerProvider(
        agentWorkspaceStorageProviderToken,
        createWorkspaceStorageProvider({
          defaultWorktreesRoot,
          getSettings: () => readVcsSettings(ctx.storage),
          logger: ctx.logger
        })
      )
    }
    if (agentRepositoryStorageProviderToken) {
      ctx.registerProvider(
        agentRepositoryStorageProviderToken,
        createRepositoryStorageProvider({ git, reposRoot, activeCloneDirs, logger: ctx.logger })
      )
    }
    ctx.hooks.tap(agentContextProviderHook, createGitContextProvider(git, { getSettings }))

    const turnSnapshots = createTurnSnapshotManager({
      provider,
      cache: ctx.persistCache,
      logger: ctx.logger,
      onSnapshotSaved: (payload) => {
        ctx.events.emit(VCS_TURN_SNAPSHOTS_UPDATED_EVENT, payload, { sessionId: payload.sessionId })
      }
    })
    ctx.hooks.tap(agentTurnBeforeHook, (input, call) => turnSnapshots.onTurnBefore(input, { signal: call.signal }))
    ctx.hooks.tap(agentTurnAfterHook, (input, call) => turnSnapshots.onTurnAfter(input, { signal: call.signal }))

    const osContract = implement(vcsRpcContract).$context<CallContext>()
    ctx.registerRpcRouter(
      osContract.router({
        env: {
          status: osContract.env.status.handler(async ({ context }) => {
            const [envStatus, settings] = await Promise.all([git.getEnvironmentStatus(context.signal), getSettings()])
            return {
              ...envStatus,
              worktreesRoot: resolveWorktreesRoot(defaultWorktreesRoot, settings.worktreeRootDir)
            }
          })
        },
        repo: {
          getReposRoot: osContract.repo.getReposRoot.handler(() => ({ reposRoot })),
          preflightClone: osContract.repo.preflightClone.handler(async ({ input, context }) => {
            const result = await preflightGitClone(git, {
              url: input.url,
              branch: input.branch,
              reposRoot,
              signal: context.signal,
              activeCloneDirs
            })
            return result.status === 'ready'
              ? { status: 'ready', path: result.path, defaultName: result.defaultName }
              : { status: 'clone', targetPath: result.targetDir, defaultName: result.defaultName }
          }),
          clone: osContract.repo.clone.handler(({ input, context }) =>
            cloneGitRepository(git, {
              url: input.url,
              branch: input.branch,
              reposRoot,
              signal: context.signal,
              activeCloneDirs,
              onProgress: input.operationId
                ? (update) => {
                    ctx.events.emit(
                      VCS_CLONE_PROGRESS_EVENT,
                      {
                        operationId: input.operationId!,
                        ...update
                      },
                      { operationId: input.operationId! }
                    )
                  }
                : undefined
            })
          )
        },
        worktree: {
          getCachedRefs: osContract.worktree.getCachedRefs.handler(({ input }) => refs.getCachedRefs(input)),
          listRefs: osContract.worktree.listRefs.handler(({ input, context }) => refs.listRefs(input, context.signal)),
          getCurrentBranch: osContract.worktree.getCurrentBranch.handler(({ input, context }) =>
            refs.getCurrentBranch(input, context.signal)
          ),
          getBaseDefaults: osContract.worktree.getBaseDefaults.handler(async ({ input, context }) => {
            const [settings, projectSettings] = await Promise.all([
              getSettings(),
              input.workspaceId ? readWorkspaceProjectSettings(ctx.storage, input.workspaceId) : Promise.resolve(null)
            ])
            const resolved = await resolveWorktreeDefaultBase(
              git,
              input.parentPath,
              { startFromRemote: settings.worktreeStartFromRemote, saved: projectSettings?.defaultBase },
              context.signal
            ).catch(() => ({ baseRef: undefined, remote: null, preferRemote: settings.worktreeStartFromRemote }))
            return {
              startFromRemote: settings.worktreeStartFromRemote,
              preferRemote: resolved.preferRemote,
              ...(resolved.baseRef ? { baseRef: resolved.baseRef } : {}),
              remote: resolved.remote
            }
          }),
          setBaseDefault: osContract.worktree.setBaseDefault.handler(async ({ input }) => {
            await writeWorkspaceDefaultBase(ctx.storage, input.workspaceId, {
              baseRef: input.baseRef,
              fetchRemote: input.fetchRemote,
              fetchRef: input.fetchRef,
              preferRemote: input.preferRemote
            })
            return { ok: true as const }
          })
        },
        project: {
          getDefaultMode: osContract.project.getDefaultMode.handler(async ({ input }) => ({
            mode: await readWorkspaceDefaultMode(ctx.storage, input.workspaceId)
          })),
          setDefaultMode: osContract.project.setDefaultMode.handler(async ({ input }) => ({
            mode: await writeWorkspaceDefaultMode(ctx.storage, input.workspaceId, input.mode)
          }))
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
          resolveTargetBranch: osContract.changes.resolveTargetBranch.handler(async ({ input, context }) => {
            const target = await provider.resolveTargetBranch(input.workspacePath, {
              signal: context.signal,
              sessionId: input.sessionId
            })
            return {
              branch: target?.ref ?? null
            }
          }),
          setTargetBranch: osContract.changes.setTargetBranch.handler(async ({ input, context }) => {
            const target = await provider.setSessionTargetBranch(
              input.workspacePath,
              input.sessionId,
              input.targetBranch,
              {
                signal: context.signal
              }
            )
            ctx.events.emit(
              vcsTargetBranchChangedEvent,
              {
                workspacePath: input.workspacePath,
                sessionId: input.sessionId,
                target
              },
              { sessionId: input.sessionId, workspacePath: input.workspacePath }
            )
            return {
              branch: target.ref
            }
          }),
          commits: osContract.changes.commits.handler(async ({ input, context }) => [
            ...(await provider.listCommits(
              input.workspacePath,
              { baseRef: input.baseRef, limit: input.limit },
              { signal: context.signal }
            ))
          ]),
          turns: osContract.changes.turns.handler(({ input }) =>
            turnSnapshots.listTurns(input.workspacePath, { sessionId: input.sessionId, limit: input.limit })
          ),
          summary: osContract.changes.summary.handler(async ({ input, context }) => [
            ...(await provider.getDiffSummary(input.workspacePath, input.scope, { signal: context.signal }))
          ]),
          fileDiff: osContract.changes.fileDiff.handler(({ input, context }) =>
            provider.getFileDiff(input.workspacePath, input.scope, input.filePath, {
              signal: context.signal,
              full: input.full,
              ...(input.kind !== undefined || input.previousPath !== undefined
                ? { hint: { kind: input.kind, previousPath: input.previousPath } }
                : undefined)
            })
          ),
          checkIgnored: osContract.changes.checkIgnored.handler(async ({ input, context }) =>
            provider.checkIgnored
              ? [...(await provider.checkIgnored(input.workspacePath, input.paths, { signal: context.signal }))]
              : []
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
          }),
          pull: osContract.changes.pull.handler(async ({ input, context }) => {
            await provider.pull(input.workspacePath, undefined, { signal: context.signal })
            return { ok: true as const }
          })
        }
      })
    )
  }
})
