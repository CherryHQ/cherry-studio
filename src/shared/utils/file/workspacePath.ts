import { parsePosixPath, parseWindowsPath } from './pathSpec'

export type BroadWorkspaceRootReason = 'filesystem_root' | 'home_directory'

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

const FORWARD_SLASH_UNC_PATTERN = /^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/

function isWindowsSyntaxPath(value: string): boolean {
  return /^[A-Za-z]:/.test(value) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(value) || FORWARD_SLASH_UNC_PATTERN.test(value)
}

function canonicalComparablePath(rawPath: string): { kind: 'windows' | 'posix'; key: string; depth: number } | null {
  const trimmed = rawPath.trim()
  if (!trimmed) return null

  if (isWindowsSyntaxPath(trimmed)) {
    const normalizedForWindowsParse = FORWARD_SLASH_UNC_PATTERN.test(trimmed)
      ? trimmed.replace(/^\/\//, '\\\\')
      : trimmed
    const parsed = parseWindowsPath(normalizedForWindowsParse)
    if (!parsed.isAbsolute) return null
    const segments = resolveSegments(parsed.segments)
    const root = parsed.root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    const body = segments.map((s) => s.toLowerCase()).join('/')
    return { kind: 'windows', key: body ? `${root}/${body}` : `${root}/`, depth: segments.length }
  }

  if (trimmed.startsWith('/')) {
    const parsed = parsePosixPath(trimmed)
    const segments = resolveSegments(parsed.segments)
    return { kind: 'posix', key: segments.length ? `/${segments.join('/')}` : '/', depth: segments.length }
  }

  return null
}

/** True when `rawPath` resolves to a filesystem root (`/`, `C:\`, `\\server\share`). */
export function isFilesystemRootPath(rawPath: string): boolean {
  const parsed = canonicalComparablePath(rawPath)
  return parsed !== null && parsed.depth === 0
}

/**
 * Classify overly broad workspace roots (`/` / drive roots, or the user's `$HOME` directory)
 * used for non-blocking warnings and automatic watcher degradation.
 */
export function getBroadWorkspaceRootReason(rawPath: string, homeDir?: string): BroadWorkspaceRootReason | null {
  const target = canonicalComparablePath(rawPath)
  if (!target) return null
  if (target.depth === 0) return 'filesystem_root'

  if (homeDir) {
    const home = canonicalComparablePath(homeDir)
    if (home && home.kind === target.kind && home.depth > 0 && home.key === target.key) {
      return 'home_directory'
    }
  }

  return null
}

export function isBroadWorkspaceRootPath(rawPath: string, homeDir?: string): boolean {
  return getBroadWorkspaceRootReason(rawPath, homeDir) !== null
}
