/**
 * Shared workspace path containment checks for Cherry Studio file tools.
 *
 * Canonicalizes symlinks so outside targets cannot look lexically inside, and fails closed on
 * dangling symlinks, ambiguous path syntax, or resolution failures.
 */

import fs from 'node:fs'
import path from 'node:path'

import { canonicalizePathForContainment, isOutsidePath, isSameOrInside } from '@main/utils/file'

const AMBIGUOUS_HOME_PATH_PATTERN = /^~(?:$|[\\/]|[^\\/]+[\\/])/
const URI_SCHEME_PATH_PATTERN = /^(?:file:|[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)/i
const WINDOWS_DRIVE_RELATIVE_PATH_PATTERN = /^[a-zA-Z]:(?![\\/])/

export interface PathContainmentOptions {
  readonly targetPath: string
  readonly basePath: string
  readonly requiredRoots: readonly string[]
  readonly optionalRoots?: readonly string[]
  /** Exact regular files; the attachment path itself must not be a symlink. */
  readonly allowedFiles?: readonly string[]
  readonly allowMissingTarget: boolean
  readonly allowMissingRoots?: boolean
}

export function isAmbiguousContainmentPath(candidate: string): boolean {
  if (!candidate || candidate !== candidate.trim()) return true
  if (AMBIGUOUS_HOME_PATH_PATTERN.test(candidate) || URI_SCHEME_PATH_PATTERN.test(candidate)) return true
  return process.platform === 'win32' && WINDOWS_DRIVE_RELATIVE_PATH_PATTERN.test(candidate)
}

export async function isPathWithinAllowedRoots(options: PathContainmentOptions): Promise<boolean> {
  if (
    !options.basePath ||
    options.basePath !== options.basePath.trim() ||
    isAmbiguousContainmentPath(options.targetPath)
  ) {
    return false
  }

  const absoluteTarget = path.isAbsolute(options.targetPath)
    ? path.resolve(options.targetPath)
    : path.resolve(options.basePath, options.targetPath)
  const allowMissingRoots = options.allowMissingRoots ?? false

  const [canonicalRequired, canonicalOptional, canonicalTarget] = await Promise.all([
    Promise.all(
      options.requiredRoots.map((root) =>
        canonicalizePathForContainment(path.resolve(root), { allowMissing: allowMissingRoots })
      )
    ),
    Promise.all(
      (options.optionalRoots ?? []).map((root) =>
        canonicalizePathForContainment(path.resolve(root), { allowMissing: allowMissingRoots })
      )
    ),
    canonicalizePathForContainment(absoluteTarget, { allowMissing: options.allowMissingTarget })
  ])

  if (!canonicalTarget || canonicalRequired.some((root) => root === undefined)) return false
  const roots = [
    ...canonicalRequired.filter((root): root is string => root !== undefined),
    ...canonicalOptional.filter((root): root is string => root !== undefined)
  ]
  if (roots.some((root) => isSameOrInside(canonicalTarget, root))) return true

  // Attachments inside a configured root are governed by that root; skipping their
  // exact-file allowance keeps a swapped parent symlink from escaping containment.
  const lexicalRoots = [...options.requiredRoots, ...(options.optionalRoots ?? [])].map((root) => path.resolve(root))
  const allowedFiles = await Promise.all(
    (options.allowedFiles ?? [])
      .filter((candidate) => !lexicalRoots.some((root) => isSameOrInside(path.resolve(candidate), root)))
      .map(canonicalAllowedFile)
  )
  return allowedFiles.some((file) => file !== undefined && file === canonicalTarget)
}

async function canonicalAllowedFile(candidate: string): Promise<string | undefined> {
  const resolved = path.resolve(candidate)
  const canonical = await canonicalizePathForContainment(resolved, { allowMissing: false })
  if (!canonical) return undefined
  try {
    return (await fs.promises.lstat(resolved)).isFile() ? canonical : undefined
  } catch {
    return undefined
  }
}

function canonicalPathForContainmentSync(candidatePath: string): string | undefined {
  let current = path.resolve(candidatePath)
  const missingSuffix: string[] = []

  while (true) {
    try {
      return path.resolve(fs.realpathSync.native(current), ...missingSuffix)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        return undefined
      }
    }

    // Fail closed if a missing segment is a dangling symlink or unreadable.
    try {
      fs.lstatSync(current)
      return undefined
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        return undefined
      }
    }

    const parent = path.dirname(current)
    if (parent === current) return undefined
    missingSuffix.unshift(path.basename(current))
    current = parent
  }
}

export function isPathWithinRootSync(targetPath: string, rootPath: string): boolean {
  if (!rootPath || rootPath !== rootPath.trim() || isAmbiguousContainmentPath(targetPath)) return false

  const resolvedRoot = path.resolve(rootPath)
  const resolvedTarget = path.resolve(resolvedRoot, targetPath)
  const canonicalRoot = canonicalPathForContainmentSync(resolvedRoot)
  const canonicalTarget = canonicalPathForContainmentSync(resolvedTarget)
  if (!canonicalRoot || !canonicalTarget) return false

  const relative = path.relative(canonicalRoot, canonicalTarget)
  return relative === '' || !isOutsidePath(relative)
}
