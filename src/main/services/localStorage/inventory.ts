import path from 'node:path'

import { containsResolvedPath, resolvePathVariantsSafe } from '@data/services/AgentWorkspaceEnvironmentService'
import { loggerService } from '@logger'
import type { StorageRoots } from '@main/ai/agents/workspaceStoragePaths'
import { measurePaths } from '@main/services/cacheCleanup'
import type { LocalStorageCompleteness } from '@shared/types/localStorage'
import { Semaphore } from '@shared/utils/async'

const logger = loggerService.withContext('StorageInventory')

type Owner = StorageRoots['workspaces'][number] | StorageRoots['repos'][number]

export async function readOwnedDirectories<T extends Owner, D extends { path: string }>(
  roots: StorageRoots,
  providers: readonly T[],
  read: (entry: T) => Promise<readonly D[]>
) {
  let complete = roots.complete
  const batches = await Promise.all(
    providers.map(async (entry) => {
      try {
        const items = await read(entry)
        return items.flatMap((item) => {
          if (storageOwner(roots, item.path) !== entry) {
            complete = false
            return []
          }
          return [{ ...item, pluginId: entry.pluginId, providerId: entry.provider.id }]
        })
      } catch (error) {
        complete = false
        logger.warn('Could not read managed storage', { pluginId: entry.pluginId, error })
        return []
      }
    })
  )
  return { complete, directories: batches.flat().sort((a, b) => a.path.localeCompare(b.path)) }
}

export async function mapInventory<T, R>(items: readonly T[], inspect: (item: T) => Promise<R>): Promise<R[]> {
  const semaphore = new Semaphore(4)
  return Promise.all(items.map((item) => semaphore.runExclusive(() => inspect(item))))
}

export async function measureDirectory(path: string) {
  const { bytes, issues } = await measurePaths([{ item: 'managed', path }])
  const sizeCompleteness: LocalStorageCompleteness = issues.length ? 'partial' : 'complete'
  return { sizeBytes: issues.length && !bytes ? null : bytes, sizeCompleteness }
}

/** Resolve a display owner among the readable roots. Removal additionally requires a complete, live snapshot. */
export function storageOwner(roots: StorageRoots, targetPath: string) {
  if (!path.isAbsolute(targetPath)) return
  const target = resolvePathVariantsSafe(targetPath)
  if (!target.canonical) return
  const entries = [...roots.workspaces, ...roots.repos]
  const owners = entries.filter((entry) => {
    const root = resolvePathVariantsSafe(entry.root)
    return root.canonical && containsResolvedPath(root, target) && !containsResolvedPath(target, root)
  })
  if (owners.length !== 1) return
  const [owner] = owners
  if (entries.some((entry) => entry !== owner && containsResolvedPath(target, resolvePathVariantsSafe(entry.root))))
    return
  // A custom root can veto removal even though it never authorizes orphan discovery.
  for (const entry of roots.workspaces) {
    const active = resolvePathVariantsSafe(entry.active)
    if (containsResolvedPath(target, active) || (entry !== owner && containsResolvedPath(active, target))) return
  }
  return owner
}
