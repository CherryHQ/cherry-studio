import { parsePosixPath, parseWindowsPath } from './pathSpec'

export type UnsafeWorkspaceRootReason = 'filesystem_root' | 'system_directory'

const POSIX_SYSTEM_ROOT_DIRS = new Set([
  'system',
  'library',
  'applications',
  'volumes',
  'private',
  'usr',
  'etc',
  'bin',
  'sbin',
  'var',
  'dev',
  'proc',
  'sys',
  'boot',
  'users'
])

const WINDOWS_SYSTEM_ROOT_DIRS = new Set(['windows', 'program files', 'program files (x86)', 'programdata', 'users'])

function resolveSegments(segments: readonly string[]): string[] {
  const stack: string[] = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      stack.pop()
      continue
    }
    stack.push(segment)
  }
  return stack
}

function isWindowsSyntaxPath(value: string): boolean {
  return /^[A-Za-z]:/.test(value) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(value)
}

/**
 * Classify absolute paths that are unsafe as a workspace or directory-tree root
 * (filesystem roots such as `/` or `C:\`, and top-level OS system directories).
 *
 * Only exact top-level system directories are blocked so legitimate temp and
 * user subpaths (e.g. `/var/folders/...`, `/Users/alice/repo`, `C:\Users\alice\repo`)
 * remain allowed.
 */
export function getUnsafeWorkspaceRootReason(rawPath: string): UnsafeWorkspaceRootReason | null {
  const trimmed = rawPath.trim()
  if (!trimmed) return null

  if (isWindowsSyntaxPath(trimmed)) {
    const parsed = parseWindowsPath(trimmed)
    if (!parsed.isAbsolute) return null
    const segments = resolveSegments(parsed.segments)
    if (segments.length === 0) return 'filesystem_root'
    if (segments.length === 1 && WINDOWS_SYSTEM_ROOT_DIRS.has(segments[0].toLowerCase())) {
      return 'system_directory'
    }
    return null
  }

  if (trimmed.startsWith('/')) {
    const parsed = parsePosixPath(trimmed)
    const segments = resolveSegments(parsed.segments)
    if (segments.length === 0) return 'filesystem_root'
    if (segments.length === 1 && POSIX_SYSTEM_ROOT_DIRS.has(segments[0].toLowerCase())) {
      return 'system_directory'
    }
  }

  return null
}

export function isUnsafeWorkspaceRootPath(rawPath: string): boolean {
  return getUnsafeWorkspaceRootReason(rawPath) !== null
}
