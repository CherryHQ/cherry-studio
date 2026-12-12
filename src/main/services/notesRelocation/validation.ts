import fs from 'node:fs'
import path from 'node:path'

import { application } from '@application'
import { isLinux, isMac, isWin } from '@main/core/platform'
import type { NotesRelocationValidationReason } from '@shared/types/notesRelocation'

function getSystemRoots(): string[] {
  return ['/', '/usr', '/etc', '/system', ...(isLinux ? ['/bin', '/sbin', '/var'] : [])]
}

export class NotesRelocationValidationError extends Error {
  constructor(
    readonly reason: NotesRelocationValidationReason,
    message: string
  ) {
    super(message)
    this.name = 'NotesRelocationValidationError'
  }
}

function invalid(reason: NotesRelocationValidationReason, message: string): never {
  throw new NotesRelocationValidationError(reason, message)
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value)
  return isWin || isMac ? resolved.toLowerCase() : resolved
}

function isPathInside(child: string, parent: string): boolean {
  const relative = path.relative(normalizeForCompare(parent), normalizeForCompare(child))
  if (relative === '' || relative === '..' || path.isAbsolute(relative)) {
    return false
  }
  return !relative.startsWith(`..${path.sep}`)
}

export function realPath(value: string): string {
  try {
    return fs.realpathSync.native?.(value) ?? fs.realpathSync(value)
  } catch {
    return path.resolve(value)
  }
}

function pathEntryExists(value: string): boolean {
  try {
    fs.lstatSync(value)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false
    }
    throw error
  }
}

/**
 * Resolve a path the way the filesystem will traverse it: symlinks resolve as
 * each component is entered, and `..` climbs the SYMLINK-RESOLVED parent.
 * Collapsing `..` lexically first (path.resolve/path.normalize) diverges from
 * kernel traversal whenever `..` follows a symlink - `outside/link/../note.md`
 * with link -> source/child writes source/note.md, not outside/note.md - so a
 * containment check over the lexical path guards the wrong tree.
 */
export function resolveExistingAncestor(value: string): { path: string; effectivePath: string } {
  const absolute = path.isAbsolute(value) ? value : process.cwd() + path.sep + value
  const { root } = path.parse(absolute)
  // Normalize only separators (win32 accepts '/' as well), never dot segments.
  const rest = absolute.slice(root.length)
  const body = path.sep === '\\' ? rest.split('/').join(path.sep) : rest
  let resolved = root
  for (const segment of body.split(path.sep)) {
    if (segment === '' || segment === '.') {
      continue
    }
    if (segment === '..') {
      // Parent of an already symlink-resolved directory; dirname of the root is the root.
      resolved = path.dirname(resolved)
      continue
    }
    const candidate = path.join(resolved, segment)
    resolved = pathEntryExists(candidate) ? realPath(candidate) : candidate
  }
  // The existing prefix of `resolved` is real by construction; climb it to
  // expose the deepest existing ancestor, as the previous contract did.
  let ancestor = resolved
  while (!pathEntryExists(ancestor)) {
    const parent = path.dirname(ancestor)
    if (parent === ancestor) {
      invalid('invalid_target', `no existing ancestor for target: ${value}`)
    }
    ancestor = parent
  }
  return { path: ancestor, effectivePath: resolved }
}

/**
 * The canonical default notes directory - the root an UNSET preference means.
 * Reset to Default persists this path explicitly, and custom-target
 * validation rejects it as protected, so callers need this identity check
 * before applying custom-target rules to an explicit value.
 */
export function isDefaultNotesDirectory(dirPath: string): boolean {
  const physical = normalizeForCompare(realPath(dirPath))
  const defaultNotesDir = normalizeForCompare(realPath(application.getPath('feature.notes.data')))
  return physical === defaultNotesDir
}

export function isAllowedNotesDirectory(dirPath: string): boolean {
  try {
    assertNotesTargetDirectory(dirPath)
    return true
  } catch {
    return false
  }
}

function assertNotesTargetDirectory(dirPath: string): void {
  if (!dirPath || typeof dirPath !== 'string') {
    invalid('invalid_target', 'target path is required')
  }

  const normalizedPath = path.resolve(dirPath)
  if (!fs.existsSync(normalizedPath)) {
    invalid('invalid_target', `target does not exist: ${dirPath}`)
  }

  const stats = fs.statSync(normalizedPath)
  if (!stats.isDirectory()) {
    invalid('invalid_target', `target is not a directory: ${dirPath}`)
  }

  assertUnprotectedDirectory(normalizeForCompare(resolveExistingAncestor(dirPath).effectivePath))

  try {
    fs.accessSync(normalizedPath, fs.constants.W_OK)
  } catch {
    invalid('target_not_writable', `target is not writable: ${dirPath}`)
  }
}

function assertUnprotectedDirectory(physicalPath: string, source = false): void {
  const appDataPath = normalizeForCompare(realPath(application.getPath('sys.appdata')))
  const filesDir = normalizeForCompare(realPath(application.getPath('feature.files.data')))
  const defaultNotesDir = normalizeForCompare(realPath(application.getPath('feature.notes.data')))

  const isDefaultSource = source && physicalPath === defaultNotesDir
  if (
    physicalPath === filesDir ||
    isPathInside(physicalPath, filesDir) ||
    physicalPath === appDataPath ||
    (!isDefaultSource && (physicalPath === defaultNotesDir || isPathInside(physicalPath, appDataPath))) ||
    (source && [appDataPath, filesDir, defaultNotesDir].some((root) => isPathInside(root, physicalPath)))
  ) {
    invalid('invalid_target', `protected directory: ${physicalPath}`)
  }

  const isSystemRoot = isWin
    ? /^[a-zA-Z]:[\\/]?$/.test(physicalPath)
    : getSystemRoots().some(
        (root) => physicalPath === root || (source && physicalPath === normalizeForCompare(realPath(root)))
      )

  if (isSystemRoot) {
    invalid('invalid_target', `system root directory: ${physicalPath}`)
  }
}

export function assertNotesRelocationPaths(sourcePath: string, targetPath: string): string {
  if (!fs.existsSync(sourcePath)) {
    invalid('source_missing', `source does not exist: ${sourcePath}`)
  }
  if (!fs.statSync(sourcePath).isDirectory()) {
    invalid('source_not_directory', `source is not a directory: ${sourcePath}`)
  }
  try {
    fs.accessSync(sourcePath, fs.constants.R_OK | fs.constants.X_OK)
  } catch {
    invalid('source_missing', `source is not readable: ${sourcePath}`)
  }

  const sourceRealPath = realPath(sourcePath)
  const sourceReal = normalizeForCompare(sourceRealPath)
  assertUnprotectedDirectory(sourceReal, true)

  const targetEffective = normalizeForCompare(resolveExistingAncestor(targetPath).effectivePath)
  if (sourceReal === targetEffective) {
    invalid('same_path', `source and target are the same path: ${targetPath}`)
  }
  if (isPathInside(targetEffective, sourceReal)) {
    invalid('target_inside_source', `target is inside source: ${targetPath}`)
  }
  if (isPathInside(sourceReal, targetEffective)) {
    invalid('target_contains_source', `target contains source: ${targetPath}`)
  }

  assertNotesTargetDirectory(targetPath)
  return sourceRealPath
}
