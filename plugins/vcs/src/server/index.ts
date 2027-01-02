import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { type CallContext, defineServerPlugin, implement } from '@cherrystudio/plugin-sdk/server'
import {
  agentContextProviderHook,
  agentWorkspaceProvisionerToken,
  agentTurnAfterHook,
  agentTurnBeforeHook
} from '@cherrystudio/plugin-sdk/server/agent'

import manifest from '../../plugin.json' with { type: 'json' }
import { vcsProviderToken, vcsTargetBranchChangedEvent } from '../contract'
import { versionControlEvents } from '../contract/events'
import { executeAction, suggestCommit } from './actions'
import { createGitContextProvider } from './agentContext'
import { createChangesReader } from './changesReader'
import { changesSummary } from './changesSummary'
import { CheckoutMetadataWatcher } from './checkoutWatcher'
import { cloneGitRepository, preflightGitClone, previewClone, cloneRejection } from './clone'
import {
  branchView,
  baseSelection,
  environmentView,
  projectMode,
  readBaseOptions,
  switchAction,
  validateProjectMode
} from './controls'
import { createDiffScopes, toVcsDiffScope } from './diffScopes'
import { createGit } from './git'
import { createGitRefReader } from './gitRefReader'
import {
  normalizeDefaultBase,
  readWorkspaceDefaultMode,
  readWorkspaceProjectSettings,
  writeWorkspaceDefaultBase,
  writeWorkspaceDefaultMode
} from './projectSettings'
import { switchBranch, formatRefDisplayName } from './refs'
import { RepoEngineRegistry } from './repoEngine'
import { RepoHealthAndMaintenance } from './repoMaintenance'
import { vcsRpcContract } from './rpcContract'
import { readVcsSettings, resolveWorktreesRoot } from './settings'
import { ShadowCheckpointStore } from './shadowCheckpointStore'
import { surfaces } from './surfaces'
import { createTurnSnapshotManager } from './turnSnapshots'
import { createGitVcsProvider } from './vcsProvider'
import { readGitSurface } from './worktreeBadge'
import { createWorktreeProvisioner, resolveWorktreeDefaultBase } from './worktreeProvisioner'

export default defineServerPlugin({
  id: manifest.name,
  version: manifest.version,
  setup(ctx) {
    const getSettings = () => readVcsSettings(ctx.storage)
    const git = createGit(ctx.system, process.platform, {
      getExecutableOverride: async () => (await getSettings()).gitExecutablePath || undefined
    })
    const activeCloneDirs = new Set<string>()
    const lifetime = new AbortController()
    const metadataWatcher = new CheckoutMetadataWatcher({
      onGitMetaChanged: ({ commonDir, worktreeRoot }) => {
        const engine = engines.getEngineByCommonDir(commonDir)
        if (!engine) return
        const trackedWorkspaces = engine.getTrackedWorkspaces()
        const affectedPaths = worktreeRoot
          ? [
              ...new Set([
                worktreeRoot,
                ...trackedWorkspaces.filter((ws) => ws === worktreeRoot || ws.startsWith(`${worktreeRoot}${path.sep}`))
              ])
            ]
          : trackedWorkspaces

        engine.invalidateCheckout(worktreeRoot)
        if (affectedPaths.length > 0) {
          refs.invalidate(affectedPaths)
          for (const wsPath of affectedPaths) {
            ctx.query.removeQueries({
              queryKey: ['changes', wsPath],
              predicate: (q) => q.state.fetchStatus === 'idle'
            })
            ctx.events.emit(versionControlEvents.changes, { workspacePath: wsPath }, { workspacePath: wsPath })
          }
        }
      }
    })
    const engines = new RepoEngineRegistry(git, {
      onRepoResolved: (repo, engine) => {
        maintenance.schedule(repo, engine)
        const tracker = engine.tracker(repo.root, repo.gitDir)
        const watched = metadataWatcher.watchCheckout(engine.commonDir, repo.gitDir, repo.root)
        tracker.setWatchingGitMeta(watched)
      },
      onEngineEvicted: (commonDir) => {
        metadataWatcher.unwatchRepo(commonDir)
      }
    })
    const maintenance = new RepoHealthAndMaintenance(git, engines, {
      getMode: async () => (await getSettings()).gitAutoIndexMaintenance,
      logger: ctx.logger
    })
    ctx.onDispose(() => {
      lifetime.abort()
      metadataWatcher.dispose()
      maintenance.dispose()
      engines.dispose()
      activeCloneDirs.clear()
    })
    const refs = createGitRefReader(git, ctx.query, lifetime.signal, engines)
    const shadowStore = new ShadowCheckpointStore(
      git,
      {
        checkpointsRoot: path.join(ctx.paths.data, 'checkpoints'),
        shadowIndexRoot: path.join(ctx.paths.cache || path.join(ctx.paths.data, 'cache'), 'vcs', 'shadow-indexes')
      },
      engines
    )
    const provider = createGitVcsProvider(git, {
      tempDir: path.join(ctx.paths.data, 'tmp'),
      storage: ctx.storage,
      engines,
      shadowStore,
      getMaxUntrackedFileBytes: async () => (await getSettings()).turnSnapshotMaxUntrackedFileBytes,
      onTargetBranchHintChanged: ({ workspacePath, sessionId, target }) => {
        changes.invalidate(workspacePath)
        if (target) {
          ctx.events.emit(
            vcsTargetBranchChangedEvent,
            {
              workspacePath,
              sessionId,
              target,
              source: 'inferred'
            },
            { sessionId, workspacePath }
          )
        }
      }
    })
    function observe<Args extends unknown[], Result>(write: (workspacePath: string, ...args: Args) => Promise<Result>) {
      return (workspacePath: string, ...args: Args) => mutate(workspacePath, () => write(workspacePath, ...args))
    }
    // Publish a change after each provider request. Combined commands below publish once for the complete operation.
    const published = {
      ...provider,
      checkoutBranch: observe(provider.checkoutBranch),
      stage: observe(provider.stage),
      unstage: observe(provider.unstage),
      discard: observe(provider.discard),
      commit: observe(provider.commit),
      push: observe(provider.push),
      pull: observe(provider.pull),
      fetch: observe(provider.fetch)
    }
    ctx.registerProvider(vcsProviderToken, published)
    const {
      repositories: reposRoot,
      userAssets: defaultWorktreesRoot,
      legacyWorktrees: legacyWorktreesRoot
    } = ctx.paths
    if (!reposRoot) throw new Error('Missing repositories root')
    ctx.registerProvider(
      agentWorkspaceProvisionerToken,
      createWorktreeProvisioner({
        git,
        worktreesRoot: defaultWorktreesRoot,
        legacyWorktreesRoot: defaultWorktreesRoot !== legacyWorktreesRoot ? legacyWorktreesRoot : undefined,
        logger: ctx.logger,
        engines,
        getSettings,
        readProjectMode: (workspaceId) => readWorkspaceDefaultMode(ctx.storage, workspaceId),
        writeProjectMode: (workspaceId, mode) => writeWorkspaceDefaultMode(ctx.storage, workspaceId, mode),
        readProjectSettings: (workspaceId) => readWorkspaceProjectSettings(ctx.storage, workspaceId),
        writeProjectDefaultBase: (workspaceId, defaultBase) =>
          writeWorkspaceDefaultBase(ctx.storage, workspaceId, defaultBase)
      })
    )
    ctx.hooks.tap(agentContextProviderHook, createGitContextProvider(git, { getSettings, engines }))

    const turnSnapshots = createTurnSnapshotManager({
      provider,
      cache: ctx.cache,
      logger: ctx.logger,
      onSnapshotSaved: (payload) => {
        changes.invalidate(payload.workspacePath)
        ctx.events.emit(versionControlEvents.turn, payload, {
          sessionId: payload.sessionId,
          workspacePath: payload.workspacePath
        })
      }
    })
    ctx.hooks.tap(agentTurnBeforeHook, (input, call) => turnSnapshots.onTurnBefore(input, { signal: call.signal }))
    ctx.hooks.tap(agentTurnAfterHook, (input, call) => turnSnapshots.onTurnAfter(input, { signal: call.signal }))

    async function mutate<T>(workspacePath: string, operation: () => Promise<T>): Promise<T> {
      const repoBefore = await engines.resolveRepo(workspacePath).catch(() => null)
      const endMutation = repoBefore ? metadataWatcher.beginMutation(repoBefore.commonDir) : undefined
      try {
        return await operation()
      } finally {
        if (endMutation) {
          endMutation()
        } else {
          const repoAfter = await engines.resolveRepo(workspacePath).catch(() => null)
          if (repoAfter) metadataWatcher.suppress(repoAfter.commonDir)
        }
        // A failed push or checkout can still leave committed changes on disk.
        const engine = repoBefore ? engines.getEngineByCommonDir(repoBefore.commonDir) : undefined
        const scopedPaths = engine ? [...new Set([workspacePath, ...engine.getTrackedWorkspaces()])] : [workspacePath]
        engines.invalidate(workspacePath)
        refs.invalidate(scopedPaths)
        changes.invalidate(workspacePath)
        ctx.events.emit(versionControlEvents.changes, { workspacePath }, { workspacePath }, { source: 'mutation' })
      }
    }

    const diff = createDiffScopes(provider, refs, turnSnapshots, {
      readStatus: (workspacePath, signal) => changes.status(workspacePath, signal)
    })
    const changes = createChangesReader(ctx.query, provider, diff)
    ctx.registerSurfaces({
      declaration: surfaces,
      identity: async () => ctx.pluginId,
      // Native controls consume mutation events. Mounted summaries observe the same queries directly.
      shouldRefresh: () => false,
      async read(scope, signal, reader) {
        const snapshot = readGitSurface(scope)
        const path = scope.workspacePath
        if (!path || !reader?.demand.includes('summary')) return snapshot
        changes.watch(path, reader)
        const overview = await changes.overview(path, scope.sessionId, signal)
        if (!overview) return snapshot
        return {
          ...snapshot,
          ...changesSummary({ ...overview, locale: scope.locale, workspacePath: path, provider, mutate })
        }
      }
    })
    const osContract = implement(vcsRpcContract).$context<CallContext>()
    ctx.registerRpcRouter(
      osContract.router({
        env: {
          status: osContract.env.status.handler(async ({ context }) => {
            const [envStatus, settings] = await Promise.all([git.getEnvironmentStatus(context.signal), getSettings()])
            return environmentView(envStatus, resolveWorktreesRoot(defaultWorktreesRoot, settings.worktreeRootDir))
          })
        },
        repo: {
          preview: osContract.repo.preview.handler(({ input }) => previewClone(reposRoot, input.url, input.branch)),
          preflightClone: osContract.repo.preflightClone.handler(async ({ input, context }) => {
            const result = await preflightGitClone(git, {
              url: input.url,
              branch: input.branch,
              reposRoot,
              signal: context.signal,
              activeCloneDirs
            }).catch((error) => cloneRejection(error, input.branch))
            if (result.status === 'rejected') return result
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
                      versionControlEvents.clone,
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
        refs: {
          getCachedRefs: osContract.refs.getCachedRefs.handler(({ input }) => {
            const cached = refs.getCachedRefs(input)
            return cached && branchView(cached)
          }),
          listRefs: osContract.refs.listRefs.handler(async ({ input, context }) =>
            branchView(await refs.listRefs(input, context.signal))
          ),
          getCurrentBranch: osContract.refs.getCurrentBranch.handler(({ input, context }) =>
            refs.getCurrentBranch(input, context.signal)
          ),
          getBaseDefaults: osContract.refs.getBaseDefaults.handler(async ({ input, context }) => {
            const { selected, persist, retained } = readBaseOptions(input)
            if (selected?.baseRef || selected?.fetchRef || input.intent === 'fork')
              return { ...baseSelection(selected ?? {}), retained, persist }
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
              ...baseSelection({
                baseRef: resolved.baseRef,
                ...(resolved.remote ? { fetchRemote: resolved.remote.remote, fetchRef: resolved.remote.ref } : {}),
                preferRemote: resolved.preferRemote
              }),
              defaulted: true,
              retained,
              persist
            }
          }),
          setBaseDefault: osContract.refs.setBaseDefault.handler(async ({ input }) => {
            const selection = normalizeDefaultBase(input.options)
            if (!selection) throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Missing base selection')
            await writeWorkspaceDefaultBase(ctx.storage, input.workspaceId, selection)
            return { ok: true as const }
          })
        },
        project: {
          getDefaultMode: osContract.project.getDefaultMode.handler(async ({ input }) => ({
            ...projectMode,
            mode: await readWorkspaceDefaultMode(ctx.storage, input.workspaceId)
          })),
          setDefaultMode: osContract.project.setDefaultMode.handler(async ({ input }) => ({
            mode: await writeWorkspaceDefaultMode(ctx.storage, input.workspaceId, validateProjectMode(input.mode))
          }))
        },
        branch: {
          inspectSwitch: osContract.branch.inspectSwitch.handler(async ({ input, context }) =>
            switchAction(await refs.inspectSwitch(input, context.signal))
          ),
          switch: osContract.branch.switch.handler(({ input, context }) =>
            mutate(input.workspacePath, async () => {
              const resolved = await engines.resolve(input.workspacePath, context.signal)
              const runSwitch = () =>
                switchBranch(
                  git,
                  input.workspacePath,
                  input.targetRef,
                  input.targetKind,
                  input.strategy,
                  context.signal
                )
              const result = resolved
                ? await resolved.engine.scheduler.runWrite(runSwitch, context.signal)
                : await runSwitch()
              return {
                branch: result.branch,
                labelKey: result.stashed ? 'branch.switch.stashed_success' : 'branch.switch.success'
              }
            })
          )
        },
        changes: {
          suggest: osContract.changes.suggest.handler(async ({ input, context }) =>
            suggestCommit(provider, ctx.model, (await getSettings()).gitCommitPrompt, input, context.signal)
          ),
          turns: osContract.changes.turns.handler(({ input }) =>
            turnSnapshots.listTurns(input.workspacePath, { sessionId: input.sessionId, limit: input.limit })
          ),
          scopes: osContract.changes.scopes.handler(({ input, context }) => diff.scopes(input, context.signal)),
          setTargetBranch: osContract.changes.setTargetBranch.handler(async ({ input, context }) => {
            const target = await provider.setSessionTargetBranch(
              input.workspacePath,
              input.sessionId,
              input.targetBranch,
              {
                signal: context.signal
              }
            )
            changes.invalidate(input.workspacePath)
            ctx.events.emit(
              vcsTargetBranchChangedEvent,
              {
                workspacePath: input.workspacePath,
                sessionId: input.sessionId,
                target,
                source: 'manual'
              },
              { sessionId: input.sessionId, workspacePath: input.workspacePath }
            )
            return {
              branch: target.ref,
              label: formatRefDisplayName(target.ref)
            }
          }),
          summary: osContract.changes.summary.handler(({ input, context }) =>
            changes.files(input.workspacePath, context.signal, input.scopeId)
          ),
          fileDiff: osContract.changes.fileDiff.handler(async ({ input, context }) => {
            const scope = toVcsDiffScope(input.scopeId)
            if (!scope) throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Unknown change scope')
            const file = await provider.getFileDiff(input.workspacePath, scope, input.filePath, {
              signal: context.signal,
              full: input.full,
              hint: { kind: input.kind, previousPath: input.previousPath }
            })
            return { format: 'patch' as const, ...file }
          }),
          checkIgnored: osContract.changes.checkIgnored.handler(async ({ input, context }) =>
            provider.checkIgnored
              ? [...(await provider.checkIgnored(input.workspacePath, input.paths, { signal: context.signal }))]
              : []
          ),
          stage: osContract.changes.stage.handler(async ({ input, context }) => {
            await published.stage(input.workspacePath, input.paths, { signal: context.signal })
            return { ok: true as const }
          }),
          unstage: osContract.changes.unstage.handler(async ({ input, context }) => {
            await published.unstage(input.workspacePath, input.paths, { signal: context.signal })
            return { ok: true as const }
          }),
          discard: osContract.changes.discard.handler(async ({ input, context }) => {
            await published.discard(input.workspacePath, input.paths, { signal: context.signal })
            return { ok: true as const }
          }),
          execute: osContract.changes.execute.handler(({ input, context }) =>
            mutate(input.workspacePath, () => executeAction(provider, input, context.signal))
          )
        }
      })
    )
  }
})
