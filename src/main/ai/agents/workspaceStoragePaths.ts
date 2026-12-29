import { lstatSync } from 'node:fs'
import path from 'node:path'

import { application } from '@application'
import {
  agentWorkspaceStorageProviderToken,
  agentRepositoryStorageProviderToken
} from '@cherrystudio/plugin-sdk/server/agent'
import {
  agentWorkspaceEnvironmentService,
  containsResolvedPath,
  resolvePathVariantsSafe,
  type SafePathVariants
} from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { loggerService } from '@logger'

const logger = loggerService.withContext('StorageRoots')

// Released rows do not distinguish kept files from a completed deletion.
export function protectedEnvironmentPaths(excludeId?: string) {
  return agentWorkspaceEnvironmentService.listStoragePaths().flatMap(({ id, path, releasedAt }) => {
    if (excludeId !== undefined && id === excludeId) return []
    if (releasedAt === null) return [path]
    try {
      return lstatSync(path, { throwIfNoEntry: false }) ? [path] : []
    } catch {
      return [path]
    }
  })
}

export function storageClaims() {
  return [...protectedEnvironmentPaths(), ...agentWorkspaceService.listStorageClaims().map(({ path }) => path)]
}

export function overlapsClaims(targetPath: string, claims: readonly SafePathVariants[]) {
  const target = resolvePathVariantsSafe(targetPath)
  return (
    !target.canonical ||
    claims.some(
      (claim) => !claim.canonical || containsResolvedPath(target, claim) || containsResolvedPath(claim, target)
    )
  )
}

type Registration = { readonly pluginId: string; readonly provider: unknown }

function sameProviders(before: readonly Registration[], now: readonly Registration[]) {
  return (
    before.length === now.length &&
    before.every((old) => now.some((current) => current.pluginId === old.pluginId && current.provider === old.provider))
  )
}

function absolute(root: string) {
  if (!path.isAbsolute(root) || path.resolve(root) === path.parse(root).root)
    throw new Error('Expected an absolute storage directory')
  return path.resolve(root)
}

function distinct(paths: string[]) {
  return [...new Set(paths)].sort()
}

export async function resolveStorageRoots() {
  const registry = application.get('PluginRegistryService')
  const environments = registry.getProviderEntries(agentWorkspaceStorageProviderToken)
  const repositories = registry.getProviderEntries(agentRepositoryStorageProviderToken)
  const isCurrent = () =>
    sameProviders(environments, registry.getProviderEntries(agentWorkspaceStorageProviderToken)) &&
    sameProviders(repositories, registry.getProviderEntries(agentRepositoryStorageProviderToken))
  const [envResults, repoResults] = await Promise.all([
    Promise.allSettled(
      environments.map(async ({ pluginId, provider }) => {
        const roots = await registry.runPluginOperation(pluginId, (ctx) => provider.getRoots(ctx))
        return {
          pluginId,
          provider,
          kind: 'workspace' as const,
          root: absolute(roots.defaultEnvironmentsRoot),
          active: absolute(roots.activeEnvironmentsRoot)
        }
      })
    ),
    Promise.allSettled(
      repositories.map(async ({ pluginId, provider }) => {
        const root = await registry.runPluginOperation(pluginId, (ctx) => provider.getRoot(ctx))
        return { kind: 'repository' as const, pluginId, provider, root: absolute(root) }
      })
    )
  ])
  const errors = [...envResults, ...repoResults].filter((x) => x.status === 'rejected')
  for (const failure of errors) logger.warn('Storage provider root unavailable', { error: failure.reason })
  const workspaces = envResults.flatMap((x) => (x.status === 'fulfilled' ? [x.value] : []))
  const repos = repoResults.flatMap((x) => (x.status === 'fulfilled' ? [x.value] : []))
  // Preserve old locations for accounting and cache protection, never as authority for deletion.
  const defaultWorktreesRoots = distinct([
    application.getPath('feature.plugins.user_assets.worktrees'),
    ...workspaces.map((x) => x.root)
  ])
  const reposRoots = distinct([application.getPath('feature.plugins.user_assets.repos'), ...repos.map((x) => x.root)])
  return {
    workspaces,
    repos,
    isCurrent,
    complete: errors.length === 0 && isCurrent(),
    defaultWorktreesRoots,
    reposRoots,
    activeRoots: workspaces.length ? distinct(workspaces.map((x) => x.active)) : defaultWorktreesRoots,
    repositoryRoots: repos.length ? distinct(repos.map((x) => x.root)) : reposRoots
  }
}

export type StorageRoots = Awaited<ReturnType<typeof resolveStorageRoots>>
