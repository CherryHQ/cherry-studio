import { application } from '@application'
import { resolvePathVariantsSafe } from '@data/services/AgentWorkspaceEnvironmentService'
import {
  overlapsClaims,
  resolveStorageRoots,
  storageClaims,
  type StorageRoots
} from '@main/ai/agents/workspaceStoragePaths'

import type { CleanupStepResult } from './shared'

export function protectedStoragePaths(roots: StorageRoots) {
  if (!roots.complete || !roots.isCurrent()) return undefined
  return new Set([...roots.defaultWorktreesRoots, ...roots.activeRoots, ...roots.reposRoots, ...storageClaims()])
}

// Keep the live claim check and acquisition synchronous. An earlier size scan cannot grant deletion permission.
export async function withCleanupReservation<T>(
  paths: readonly string[],
  run: () => Promise<T>,
  blocked: T
): Promise<T> {
  const release: Array<() => void> = []
  try {
    try {
      const protectedPaths = protectedStoragePaths(await resolveStorageRoots())
      if (!protectedPaths) return blocked
      const claims = [...protectedPaths].map(resolvePathVariantsSafe)
      const storage = application.get('AgentWorkspaceStorageService')
      for (const target of paths) {
        if (overlapsClaims(target, claims)) return blocked
        release.push(storage.reserveRemovalPath(target))
      }
    } catch {
      return blocked
    }
    return await run()
  } finally {
    for (const unlock of release) unlock()
  }
}

export function protectCleanup(target: string, run: () => Promise<CleanupStepResult>) {
  return withCleanupReservation<CleanupStepResult>([target], run, { state: 'skipped' })
}
