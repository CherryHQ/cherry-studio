import fs from 'node:fs/promises'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { ServerPluginContext } from '@cherrystudio/plugin-sdk/server'
import type { AgentWorkspaceStorageProvider } from '@cherrystudio/plugin-sdk/server/agent'

import { resolveWorktreesRoot, type VcsPluginSettings } from './settings'
import {
  type SafePathVariants,
  isNodeError,
  resolvePathVariantsSafe,
  isContainedInAny,
  overlapsAny,
  hasGitMarker,
  pruneEmptyParents,
  assertRemovableManagedChild
} from './storagePaths'

async function scanOrphanWorktreeDirs(
  worktreesRoot: string,
  exclusions: readonly SafePathVariants[]
): Promise<string[]> {
  const rootStats = await fs.lstat(worktreesRoot).catch((error: unknown) => {
    if (isNodeError(error, 'ENOENT')) return undefined
    throw error
  })
  if (!rootStats || rootStats.isSymbolicLink() || !rootStats.isDirectory()) return []
  const topEntries = await fs.readdir(worktreesRoot, { withFileTypes: true })
  const orphans: string[] = []
  for (const entry of topEntries) {
    if (entry.name.startsWith('.') || !entry.isDirectory() || entry.isSymbolicLink()) continue
    const level1Path = path.join(worktreesRoot, entry.name)
    const level1Variants = await resolvePathVariantsSafe(level1Path)
    if (!level1Variants.canonical) continue
    if (isContainedInAny(level1Variants, exclusions)) continue

    if (!isManagedName(entry.name) || (await hasGitMarker(level1Path))) continue
    const children = await fs.readdir(level1Path, { withFileTypes: true })
    for (const child of children) {
      if (!child.isDirectory() || !isManagedName(child.name)) continue
      const candidate = path.join(level1Path, child.name)
      const variants = await resolvePathVariantsSafe(candidate)
      if (variants.canonical && !overlapsAny(variants, exclusions) && (await isEmptyDirectory(candidate)))
        orphans.push(candidate)
    }
  }
  return orphans.sort((a, b) => a.localeCompare(b))
}

// Names identify possible provisioning leftovers. Only an empty directory is safe without an ownership record.
function isManagedName(name: string) {
  return !name.startsWith('.') && /-[a-f0-9]{8}$/.test(name)
}

async function isEmptyDirectory(dir: string) {
  return (await fs.readdir(dir)).length === 0
}

export function createWorkspaceStorageProvider({
  defaultWorktreesRoot,
  getSettings,
  logger
}: {
  readonly defaultWorktreesRoot: string
  readonly getSettings: () => Promise<VcsPluginSettings>
  readonly logger: ServerPluginContext['logger']
}): AgentWorkspaceStorageProvider {
  return {
    id: 'git-storage',

    async getRoots() {
      const settings = await getSettings()
      return {
        activeEnvironmentsRoot: resolveWorktreesRoot(defaultWorktreesRoot, settings.worktreeRootDir),
        defaultEnvironmentsRoot: defaultWorktreesRoot
      }
    },

    async scanOrphanDirectories({ excludedPaths }) {
      const exclusions = await Promise.all(excludedPaths.map((p) => resolvePathVariantsSafe(p)))
      return scanOrphanWorktreeDirs(defaultWorktreesRoot, exclusions)
    },

    async removeOrphanDirectory({ path: targetPath, protectedPaths }) {
      const safeTarget = await assertRemovableManagedChild(defaultWorktreesRoot, targetPath, 'worktrees')
      const targetVariants = await resolvePathVariantsSafe(safeTarget)
      if (!targetVariants.canonical) {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Cannot safely canonicalize target worktree path')
      }
      const protectedVariants = await Promise.all(protectedPaths.map((p) => resolvePathVariantsSafe(p)))
      if (overlapsAny(targetVariants, protectedVariants)) {
        throw new PluginError(PluginErrorCode.CONFLICT, 'Refusing to remove a tracked or workspace-claimed directory')
      }
      const bucket = path.dirname(safeTarget)
      if (
        path.dirname(bucket) !== path.resolve(defaultWorktreesRoot) ||
        !isManagedName(path.basename(bucket)) ||
        !isManagedName(path.basename(safeTarget)) ||
        (await hasGitMarker(bucket))
      ) {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Not a managed checkout directory')
      }
      try {
        await fs.rmdir(safeTarget)
      } catch (error) {
        if (isNodeError(error, 'ENOTEMPTY') || isNodeError(error, 'EEXIST'))
          throw new PluginError(PluginErrorCode.CONFLICT, 'Directory is no longer empty')
        throw error
      }
      await pruneEmptyParents(bucket, defaultWorktreesRoot)
      logger.info('Removed orphan worktree directory', { path: safeTarget })
    }
  }
}
