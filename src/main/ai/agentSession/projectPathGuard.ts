import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { and, eq } from 'drizzle-orm'

import { application } from '@application'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

export class UnsafeProjectPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeProjectPathError'
  }
}

const UNIX_FORBIDDEN_SYSTEM_TREES = [
  '/etc',
  '/private/etc',
  '/var',
  '/private/var',
  '/usr',
  '/bin',
  '/sbin',
  '/System',
  '/Library',
  '/Applications',
  '/opt',
  '/dev',
  '/proc',
  '/sys'
] as const

const WINDOWS_FORBIDDEN_SYSTEM_TREES = ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)'] as const

const HOME_FORBIDDEN_SUBPATHS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.cherrystudio',
  path.join('.config', 'gcloud'),
  path.join('Library', 'Keychains'),
  path.join('Library', 'Application Support')
] as const

function stripTrailingSeparators(value: string): string {
  const normalized = path.normalize(value)
  const root = path.parse(normalized).root
  let end = normalized.length
  while (end > root.length && /[\\/]/.test(normalized[end - 1])) end -= 1
  return normalized.slice(0, end)
}

function safeRealpath(candidate: string): string | null {
  try {
    return stripTrailingSeparators(fs.realpathSync(candidate))
  } catch {
    return null
  }
}

function normalizeCompare(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

function isSameOrSubpath(target: string, ancestor: string): boolean {
  const normTarget = normalizeCompare(stripTrailingSeparators(target))
  const normAncestor = normalizeCompare(stripTrailingSeparators(ancestor))
  if (normTarget === normAncestor) return true
  const rel = path.relative(normAncestor, normTarget)
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function isStrictSubpath(target: string, ancestor: string): boolean {
  const normTarget = normalizeCompare(stripTrailingSeparators(target))
  const normAncestor = normalizeCompare(stripTrailingSeparators(ancestor))
  if (normTarget === normAncestor) return false
  return isSameOrSubpath(normTarget, normAncestor)
}

function expandHomePrefix(rawPath: string): string {
  if (rawPath === '~') return os.homedir()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(os.homedir(), rawPath.slice(2))
  }
  return rawPath
}

function readCherryUserDataPath(): string | null {
  try {
    const raw = application.getPath('app.userdata')
    return raw ? (safeRealpath(raw) ?? stripTrailingSeparators(raw)) : null
  } catch {
    return null
  }
}

/**
 * Resolve a local folder path for PA project onboarding and block roots, OS system trees,
 * and sensitive credential/app-data directories after resolving symlinks.
 */
export function resolveSafeProjectDirectoryPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed || /[\p{Cc}\p{Cf}]/u.test(trimmed)) {
    throw new UnsafeProjectPathError('Project path must be a non-empty directory path without control characters.')
  }

  const expanded = expandHomePrefix(trimmed)
  if (!path.isAbsolute(expanded)) {
    throw new UnsafeProjectPathError('Project path must be an absolute directory path.')
  }

  let canonical: string
  try {
    canonical = stripTrailingSeparators(fs.realpathSync(expanded))
    if (!fs.statSync(canonical).isDirectory()) {
      throw new UnsafeProjectPathError(`Project path '${trimmed}' is not a directory.`)
    }
  } catch (error) {
    if (error instanceof UnsafeProjectPathError) throw error
    throw new UnsafeProjectPathError(`Project directory '${trimmed}' does not exist or cannot be accessed.`)
  }

  const root = stripTrailingSeparators(path.parse(canonical).root)
  if (normalizeCompare(canonical) === normalizeCompare(root)) {
    throw new UnsafeProjectPathError('Filesystem root cannot be enabled as a Personal Assistant project.')
  }

  const realHome = safeRealpath(os.homedir()) ?? stripTrailingSeparators(os.homedir())
  if (normalizeCompare(canonical) === normalizeCompare(realHome)) {
    throw new UnsafeProjectPathError('The home directory itself cannot be enabled as a Personal Assistant project.')
  }

  const realTmp = safeRealpath(os.tmpdir()) ?? stripTrailingSeparators(os.tmpdir())
  if (normalizeCompare(canonical) === normalizeCompare(realTmp)) {
    throw new UnsafeProjectPathError('The system temporary root cannot be enabled as a Personal Assistant project.')
  }

  for (const sub of HOME_FORBIDDEN_SUBPATHS) {
    const target = path.join(realHome, sub)
    const resolvedTarget = safeRealpath(target) ?? stripTrailingSeparators(target)
    if (isSameOrSubpath(canonical, resolvedTarget) || isSameOrSubpath(canonical, target)) {
      throw new UnsafeProjectPathError(
        `Directory '${trimmed}' is inside a protected credential or application-data folder and cannot be enabled as a project.`
      )
    }
  }

  const cherryUserData = readCherryUserDataPath()
  if (cherryUserData && isSameOrSubpath(canonical, cherryUserData)) {
    throw new UnsafeProjectPathError('Cherry Studio application data cannot be enabled as a project.')
  }

  // On macOS, os.tmpdir() lives under /private/var/folders; allow strict subdirectories of realTmp.
  const insideUserTempSubdir = isStrictSubpath(canonical, realTmp)
  if (!insideUserTempSubdir) {
    const forbiddenTrees = process.platform === 'win32' ? WINDOWS_FORBIDDEN_SYSTEM_TREES : UNIX_FORBIDDEN_SYSTEM_TREES
    for (const tree of forbiddenTrees) {
      if (isSameOrSubpath(canonical, tree)) {
        throw new UnsafeProjectPathError(
          `Directory '${trimmed}' is inside a protected system directory and cannot be enabled as a project.`
        )
      }
    }
  }

  return canonical
}

export function isRegisteredUserWorkspacePath(canonicalPath: string): boolean {
  const dbService = application.getExisting('DbService')
  if (!dbService) return false
  const normalized = stripTrailingSeparators(canonicalPath)
  const row = dbService
    .getDb()
    .select({ id: agentWorkspaceTable.id })
    .from(agentWorkspaceTable)
    .where(and(eq(agentWorkspaceTable.path, normalized), eq(agentWorkspaceTable.type, AGENT_WORKSPACE_TYPE.USER)))
    .limit(1)
    .get()
  return Boolean(row)
}
