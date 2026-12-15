import { realpathSync } from 'node:fs'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

function resolveWithExistingAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  try {
    return realpathSync(resolved)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err
    }
  }

  const trailingSegments: string[] = []
  let current = resolved
  while (true) {
    const parent = path.dirname(current)
    trailingSegments.unshift(path.basename(current))
    if (parent === current) {
      return resolved
    }
    current = parent
    try {
      const realAncestor = realpathSync(current)
      return path.join(realAncestor, ...trailingSegments)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err
      }
    }
  }
}

function isRelativePathInside(relativePath: string): boolean {
  return relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath)
}

/**
 * Asserts that `targetPath` resolves (via `realpathSync` and `path.relative`) inside `rootPath`.
 * Rejects symlink escapes, parent traversal, and sibling-prefix paths.
 */
export function assertPathInside(targetPath: string, rootPath: string): string {
  if (targetPath.includes('\0') || rootPath.includes('\0')) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Path must not contain null bytes')
  }

  const realRoot = realpathSync(path.resolve(rootPath))
  const realTarget = resolveWithExistingAncestor(targetPath)
  const rel = path.relative(realRoot, realTarget)

  if (!isRelativePathInside(rel)) {
    throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Resolved path escapes the allowed root directory')
  }

  return realTarget
}

/**
 * Resolves `relPath` relative to `rootPath` and guarantees containment inside `rootPath`.
 * Rejects absolute inputs, `..` segments, and symlink escapes.
 */
export function resolveContainedPath(rootPath: string, relPath: string): string {
  if (relPath.includes('\0') || rootPath.includes('\0')) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Path must not contain null bytes')
  }
  if (path.isAbsolute(relPath)) {
    throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Relative path must not be absolute')
  }
  const segments = relPath.split(/[\\/]/)
  if (segments.includes('..')) {
    throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Relative path must not contain ".." segments')
  }

  const candidate = path.resolve(rootPath, relPath)
  return assertPathInside(candidate, rootPath)
}
