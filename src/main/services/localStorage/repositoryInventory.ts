import { application } from '@application'
import { resolvePathVariantsSafe } from '@data/services/AgentWorkspaceEnvironmentService'
import { overlapsClaims, resolveStorageRoots, storageClaims } from '@main/ai/agents/workspaceStoragePaths'
import type { LocalStorageReposSnapshot } from '@shared/types/localStorage'

import { mapInventory, measureDirectory, readOwnedDirectories } from './inventory'

export async function listRepos(): Promise<LocalStorageReposSnapshot> {
  const roots = await resolveStorageRoots()
  const registry = application.get('PluginRegistryService')
  const { complete, directories } = await readOwnedDirectories(roots, roots.repos, (entry) =>
    registry.runPluginOperation(entry.pluginId, (ctx) => entry.provider.listRepos(ctx))
  )
  const measured = await mapInventory(directories, async (repo) => ({
    ...repo,
    ...(await measureDirectory(repo.path))
  }))
  const claims = storageClaims().map(resolvePathVariantsSafe)
  const storage = application.get('AgentWorkspaceStorageService')
  return {
    completeness: complete && roots.isCurrent() ? 'complete' : 'partial',
    repos: measured.map((repo) => ({
      ...repo,
      inUse: repo.inUse || overlapsClaims(repo.path, claims) || storage.hasOverlappingReservation(repo.path)
    }))
  }
}
