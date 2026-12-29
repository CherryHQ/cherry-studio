import fs from 'node:fs/promises'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

export interface SafePathVariants {
  readonly resolved: string
  readonly variants: readonly string[]
  readonly canonical: boolean
}

export function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === code
}

function isStrictlyInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function isSegmentContained(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

export async function resolveCanonicalSafe(targetPath: string): Promise<string | null> {
  try {
    return await fs.realpath(targetPath)
  } catch {
    return null
  }
}

export async function resolvePathVariantsSafe(rawPath: string): Promise<SafePathVariants> {
  const resolved = path.resolve(rawPath)
  let current = resolved
  const trailing: string[] = []
  while (true) {
    try {
      const real = await fs.realpath(current)
      const fullReal = trailing.length === 0 ? real : path.join(real, ...trailing.reverse())
      return {
        resolved,
        variants: fullReal === resolved ? [resolved] : [resolved, fullReal],
        canonical: true
      }
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) {
        const parent = path.dirname(current)
        if (parent === current) {
          return { resolved, variants: [resolved], canonical: true }
        }
        trailing.push(path.basename(current))
        current = parent
        continue
      }
      return { resolved, variants: [resolved], canonical: false }
    }
  }
}

function containsResolvedPath(container: SafePathVariants, candidate: SafePathVariants): boolean {
  return container.variants.some((p) => candidate.variants.some((c) => isSegmentContained(p, c)))
}

export function overlapsAny(candidate: SafePathVariants, targets: readonly SafePathVariants[]): boolean {
  return targets.some((target) => containsResolvedPath(candidate, target) || containsResolvedPath(target, candidate))
}

export function isContainedInAny(candidate: SafePathVariants, containers: readonly SafePathVariants[]): boolean {
  return containers.some((container) => containsResolvedPath(container, candidate))
}

export async function hasGitMarker(dirPath: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(dirPath, '.git'))
    return true
  } catch {
    return false
  }
}

async function hasSymlinkSegmentBetween(root: string, target: string): Promise<boolean> {
  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(target)
  const relative = path.relative(resolvedRoot, resolvedTarget)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return true
  }
  let current = resolvedRoot
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    try {
      const stats = await fs.lstat(current)
      if (stats.isSymbolicLink()) return true
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return false
      return true
    }
  }
  return false
}

export async function pruneEmptyParents(startDir: string, stopAtRoot: string): Promise<void> {
  const resolvedRoot = path.resolve(stopAtRoot)
  let current = path.resolve(startDir)
  while (isStrictlyInside(resolvedRoot, current)) {
    try {
      await fs.rmdir(current)
    } catch {
      return
    }
    current = path.dirname(current)
  }
}

export async function assertRemovableManagedChild(root: string, targetPath: string, label: string): Promise<string> {
  let rootStats
  try {
    rootStats = await fs.lstat(root)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) {
      throw new PluginError(PluginErrorCode.NOT_FOUND, `${label} root does not exist`)
    }
    throw error
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `${label} root is not a valid directory`)
  }

  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(targetPath)
  if (!isStrictlyInside(resolvedRoot, resolvedTarget)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Refusing to remove path outside ${label} root`)
  }
  if (await hasSymlinkSegmentBetween(resolvedRoot, resolvedTarget)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Refusing to remove symlinked path inside ${label} root`)
  }

  let targetStats
  try {
    targetStats = await fs.lstat(resolvedTarget)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) {
      throw new PluginError(PluginErrorCode.NOT_FOUND, `Target ${label} directory no longer exists`)
    }
    throw error
  }
  if (targetStats.isSymbolicLink() || !targetStats.isDirectory()) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Target ${label} path is not a directory`)
  }

  const [canonicalRoot, canonicalTarget] = await Promise.all([
    resolveCanonicalSafe(resolvedRoot),
    resolveCanonicalSafe(resolvedTarget)
  ])
  if (!canonicalRoot || !canonicalTarget || !isStrictlyInside(canonicalRoot, canonicalTarget)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Target ${label} path escapes managed root`)
  }
  return resolvedTarget
}
